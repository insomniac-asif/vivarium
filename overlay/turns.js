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

const cache = new Map();   // transcript path -> { text, mtime, state }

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
    // Compare timestamps only within the newest uninterrupted run of dated
    // turn events. An undated turn is an append-order boundary: older records
    // cannot outrank events after it, and an undated latest turn keeps the
    // original usable state with finishedAt=0 rather than becoming unknown.
    if (!dated && state) break;
    // Reverse iteration selects the maximum dated timestamp, with the last
    // appended event winning ties. Lower timestamps cannot replace that choice.
    if (dated && state && state.finishedAt >= timestamp) continue;
    const reason = isAssistant ? o.message.stop_reason : null;
    state = {
      finishedAt: dated ? timestamp : 0,
      inFlight: isAssistant && !DONE.has(reason),    // null or tool_use: still going
      // ran out of room or refused: the turn ended, but not well
      interrupted: interrupted || reason === 'max_tokens' || reason === 'refusal',
    };
    if (!dated) break;
  }
  return state;
}

// { finishedAt, inFlight } or null when it cannot be told. Each poll stats and
// reads at most 64KB; unchanged tail content reuses the parsed state.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch { cache.delete(file); return null; }
  let text;
  try { text = readTail(file, st.size); } catch { cache.delete(file); return null; }
  const hit = cache.get(file);
  // Metadata alone cannot prove the bytes are unchanged on every filesystem.
  // Compare the bounded tail itself; dev/ino/ctime are not required. mtime is
  // retained only to refresh the writtenAt value exposed to the caller.
  if (hit && hit.text === text && hit.mtime === st.mtimeMs) return hit.state;
  let state = null;
  try { state = scan(text); } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  if (state) state.writtenAt = st.mtimeMs;
  cache.set(file, { text, mtime: st.mtimeMs, state });
  return state;
}

module.exports = { turnState, transcriptPath };
