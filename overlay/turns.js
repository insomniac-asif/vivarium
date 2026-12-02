// Whether a session is mid-turn, and when it last finished one.
//
// The Stop hook answers this and is what main.js asks first. This is the
// tiebreaker for the one case the hook cannot express: a Stop that never
// arrived is indistinguishable from a turn still running, and a session stuck
// that way would sit on the pet claiming to work until its process exited.
//
// The transcript is written as the turn happens and is always there. The newest
// assistant record on the main chain carries a stop_reason: a finished turn
// says end_turn (or stop_sequence / max_tokens / refusal), while a turn still
// running says tool_use or nothing at all. Cached polls need only the tail;
// cold reads also recover earlier records to establish timestamp ordering.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;

const cache = new Map();   // transcript path -> tail, file identity and turn high-water mark

// Claude Code names a project directory after the working directory with every
// character that is not a letter or digit replaced by a dash.
function transcriptPath(sessionId, cwd) {
  if (!sessionId || !cwd) return null;
  return path.join(PROJECTS, String(cwd).replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
}

function readTail(file, size, from = size) {
  const len = Math.min(size, TAIL);
  const buf = Buffer.alloc(len);
  const chunks = [buf];
  let start = size - len;
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, buf, 0, len, start) !== len) throw new Error('short transcript read');
    // Recover complete records through `from` before decoding UTF-8. A cold
    // read starts at zero; an append must include every unobserved record.
    // Stopping at the first boundary can hide newer turns behind bookkeeping.
    while (start > 0) {
      const length = Math.min(start, TAIL);
      const prefix = Buffer.alloc(length);
      start -= length;
      if (fs.readSync(fd, prefix, 0, length, start) !== length) throw new Error('short transcript read');
      const boundary = from > start
        ? prefix.lastIndexOf(10, Math.min(length - 1, from - start - 1)) : -1;
      chunks.push(boundary < 0 ? prefix : prefix.subarray(boundary + 1));
      if (boundary >= 0) break;
    }
  } finally { fs.closeSync(fd); }
  return chunks.length === 1 ? buf : Buffer.concat(chunks.reverse());
}

function scan(text, previous = null) {
  const lines = text.split('\n');
  let state = previous && previous.state;
  let datedState = previous && previous.dated;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; } // includes partial lines
    // Parse fields rather than matching JSON formatting. A subagent's
    // transcript is interleaved here; it is not the session's turn.
    if (o.isSidechain === true) continue;
    const isAssistant = o.type === 'assistant' && o.message &&
      typeof o.message === 'object' && !Array.isArray(o.message);
    const content = o.message && o.message.content;
    const marker = '[Request interrupted by user]';
    // An interrupted turn ends without an assistant record. Quoted markers
    // in bookkeeping, metadata or tool results are not user interruptions.
    const interrupted = o.type === 'user' && (content === marker ||
      (Array.isArray(content) && content.some(part => part && part.type === 'text' && part.text === marker)));
    if (!isAssistant && !interrupted) continue;
    const timestamp = Date.parse(o.timestamp);
    const dated = Number.isFinite(timestamp);
    // Keep the dated high-water mark across verified appends, even when its
    // record has left the tail. Undated turns reset the dated run; equal
    // timestamps retain append order. Track datedness separately from zero.
    if (dated && datedState && state.finishedAt > timestamp) continue;
    const reason = isAssistant ? o.message.stop_reason : null;
    state = {
      finishedAt: dated ? timestamp : 0,
      inFlight: isAssistant && !DONE.has(reason),    // null or tool_use: still going
      // ran out of room or refused: the turn ended, but not well
      interrupted: interrupted || reason === 'max_tokens' || reason === 'refusal',
    };
    datedState = dated;
  }
  return { state, dated: datedState };
}

// { finishedAt, inFlight } or null when it cannot be told. Each poll reads a
// 64KB tail extended to its first record boundary, also verifying the previous
// tail on growth. Cold/replaced files scan all history; appends scan through
// the previous size so a polling gap cannot drop an unobserved newer turn.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { cache.delete(file); return null; }
  let tail;
  try { tail = readTail(file, st.size); } catch { cache.delete(file); return null; }
  const hit = cache.get(file);
  const sameFile = hit && hit.dev === st.dev && hit.ino === st.ino;
  const unchanged = sameFile && hit.size === st.size && hit.tail.equals(tail);
  // A changed mtime can signal a same-size rewrite before the matching tail.
  // Reuse the cached turn only while the tail and mtime still match.
  if (unchanged && hit.mtime === st.mtimeMs) return hit.state;
  let turn;
  try {
    // Growth alone can also be a rewrite. Compare the previous tail at its
    // original byte offset, even when the new tail no longer overlaps it.
    const appended = sameFile && st.size > hit.size && readTail(file, hit.size).equals(hit.tail);
    const from = appended ? hit.size : 0;
    const records = st.size - tail.length > from ? readTail(file, st.size, from) : tail;
    turn = scan(records.toString('utf8'), appended ? hit.turn : null);
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = turn.state ? { ...turn.state, writtenAt: st.mtimeMs } : null;
  cache.set(file, { tail, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, turn, state });
  return state;
}

module.exports = { turnState, transcriptPath };
