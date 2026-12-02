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
// running says tool_use or nothing at all. Unchanged polls only read the tail;
// changed transcripts reconstruct ordering in bounded chunks.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;
const CACHE_LIMIT = 128;

// Retain at most 8 MiB of tails. Evicted sessions reconstruct their high-water
// mark from the transcript instead of retaining per-session data indefinitely.
const cache = new Map();   // transcript path -> tail, file identity and turn high-water mark

// Claude Code names a project directory after the working directory with every
// character that is not a letter or digit replaced by a dash.
function transcriptPath(sessionId, cwd) {
  if (!sessionId || !cwd) return null;
  return path.join(PROJECTS, String(cwd).replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
}

function readTail(file, size) {
  const len = Math.min(size, TAIL);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, buf, 0, len, size - len) !== len) throw new Error('short transcript read');
  } finally { fs.closeSync(fd); }
  return buf;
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

// Replay from a known record boundary, retaining only the current record.
// The read size bounds I/O, not valid record size. Join each record's bytes
// once so large JSON and UTF-8 survive chunk boundaries without repeated copies.
function scanFrom(file, size, tail, start = 0, previous = null) {
  if (start === 0 && size === tail.length) return scan(tail.toString('utf8'), previous);
  let turn = previous;
  let pending = [];
  let pendingBytes = 0;
  const finishRecord = () => {
    turn = scan(Buffer.concat(pending, pendingBytes).toString('utf8'), turn);
    pending = [];
    pendingBytes = 0;
  };
  const consume = chunk => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      // History reads reuse their buffer, so pending pieces need their own bytes.
      pending.push(Buffer.from(part));
      pendingBytes += part.length;
      if (newline < 0) break;
      finishRecord();
      start = newline + 1;
    }
  };
  const prefix = size - tail.length;
  if (start < prefix) {
    const buf = Buffer.alloc(Math.min(prefix - start, TAIL));
    const fd = fs.openSync(file, 'r');
    try {
      for (let position = start; position < prefix;) {
        const len = Math.min(buf.length, prefix - position);
        if (fs.readSync(fd, buf, 0, len, position) !== len) throw new Error('short transcript read');
        consume(buf.subarray(0, len));
        position += len;
      }
    } finally { fs.closeSync(fd); }
  }
  consume(tail.subarray(Math.max(0, start - prefix)));
  finishRecord();
  return turn;
}

// { finishedAt, inFlight } or null when it cannot be told. Verified growth
// replays appended records; cold or rewritten files replay from the beginning.
// Each read is at most 64 KiB, including the tail and append verification.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { cache.delete(file); return null; }
  let tail;
  try { tail = readTail(file, st.size); } catch { cache.delete(file); return null; }
  const hit = cache.get(file);
  cache.delete(file); // reinsert successful polls as most recently used
  const sameFile = hit && hit.dev === st.dev && hit.ino === st.ino;
  const unchanged = sameFile && hit.size === st.size && hit.tail.equals(tail);
  // Either timestamp can reveal a prefix rewrite with the same size and tail.
  if (unchanged && hit.mtime === st.mtimeMs && hit.ctime === st.ctimeMs) {
    cache.set(file, hit);
    return hit.state;
  }
  let turn;
  try {
    // A matching suffix cannot prove that an out-of-tail prefix survived a
    // rewrite. Reuse state only when the cache covers the entire prior file.
    const appended = sameFile && st.size > hit.size && hit.size === hit.tail.length &&
      readTail(file, hit.size).equals(hit.tail);
    // Replay every appended byte, not just those still visible in the tail.
    // An unfinished last line may change as it grows; replay it cold
    // so a previously parsed final record cannot leave a stale high-water mark.
    turn = appended && hit.tail[hit.tail.length - 1] === 10
      ? scanFrom(file, st.size, tail, hit.size, hit.turn)
      : scanFrom(file, st.size, tail);
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = turn.state ? { ...turn.state, writtenAt: st.mtimeMs } : null;
  cache.set(file, { tail, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, ctime: st.ctimeMs, turn, state });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return state;
}

module.exports = { turnState, transcriptPath };
