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
// running says tool_use or nothing at all. Only the tail is ever read.
const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;

const cache = new Map();   // transcript path -> { size, mtime, ctime, dev, ino, state }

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
  try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
  return buf.toString('utf8');
}

function scan(text) {
  const lines = text.split('\n');
  let state = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; } // includes partial lines
    // Parse fields rather than matching JSON formatting. A subagent's
    // transcript is interleaved here; it is not the session's turn.
    if (o.isSidechain === true) continue;
    const isAssistant = o.type === 'assistant' && o.message && typeof o.message === 'object';
    const content = o.message && o.message.content;
    const marker = '[Request interrupted by user]';
    // An interrupted turn ends without an assistant record. Quoted markers
    // in bookkeeping, metadata or tool results are not user interruptions.
    const interrupted = o.type === 'user' && (content === marker ||
      (Array.isArray(content) && content.some(part => part && part.type === 'text' && part.text === marker)));
    if (!isAssistant && !interrupted) continue;
    const finishedAt = Date.parse(o.timestamp);
    // An undated latest event cannot be ordered against an older completion.
    // Report unknown; undated records before a dated event can be ignored.
    if (!Number.isFinite(finishedAt)) {
      if (!state) return null;
      continue;
    }
    // Late or duplicate records must not replace a newer turn. Scanning back
    // to front keeps append order as the tiebreaker for equal timestamps.
    if (state && state.finishedAt >= finishedAt) continue;
    if (!isAssistant) {
      state = { finishedAt, inFlight: false, interrupted: true };
      continue;
    }
    const reason = o.message.stop_reason;
    state = {
      finishedAt,
      inFlight: !DONE.has(reason),                   // null or tool_use: still going
      // ran out of room or refused: the turn ended, but not well
      interrupted: reason === 'max_tokens' || reason === 'refusal',
    };
  }
  return state;
}

// { finishedAt, inFlight } or null when it cannot be told. Costs one stat while
// nothing changes, and one 64KB read when it does.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { cache.delete(file); return null; }
  const hit = cache.get(file);
  // A replaced path or same-size rewrite can preserve mtime. Identity and
  // change time prevent it from inheriting the previous file's cached state.
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs &&
      hit.ctime === st.ctimeMs && hit.dev === st.dev && hit.ino === st.ino) return hit.state;
  let state = null;
  try { state = scan(readTail(file, st.size)); } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  if (state) state.writtenAt = st.mtimeMs;
  cache.set(file, { size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, dev: st.dev, ino: st.ino, state });
  return state;
}

module.exports = { turnState, transcriptPath };
