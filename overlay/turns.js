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
// running says tool_use or nothing at all. Polls validate the current bytes;
// metadata and a matching tail cannot rule out a rewritten prefix.
const fs = require('fs');
const { createHash } = require('crypto');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const CHUNK = 64 * 1024;
const MAX_CACHE = 128;

const cache = new Map();   // transcript path -> digest, record checkpoint and turn state

// Claude Code names a project directory after the working directory with every
// character that is not a letter or digit replaced by a dash.
function transcriptPath(sessionId, cwd) {
  if (!sessionId || !cwd) return null;
  return path.join(PROJECTS, String(cwd).replace(/[^A-Za-z0-9]/g, '-'), sessionId + '.jsonl');
}

function scan(text, previous) {
  const lines = text.split('\n');
  let state = previous?.state;
  let datedState = previous?.datedState;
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
    // Keep the dated high-water mark across the current transcript's records.
    // Undated turns reset the dated run; equal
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
  return state ? { state, datedState } : undefined;
}

function readSnapshot(file, size, hit) {
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(Math.min(size, CHUNK));
  let hash = createHash('sha256');
  const read = (position, end) => {
    const length = Math.min(buffer.length, end - position);
    if (fs.readSync(fd, buffer, 0, length, position) !== length) throw new Error('short transcript read');
    return buffer.subarray(0, length);
  };
  try {
    // Validate every previously observed byte before seeding an append scan.
    // Hashing in bounded chunks avoids copying/splitting/parsing old history.
    let append = false;
    if (hit && hit.size <= size) {
      for (let position = 0; position < hit.size; position += buffer.length) {
        hash.update(read(position, hit.size));
      }
      append = hash.copy().digest('hex') === hit.digest;
      if (append && size === hit.size) return { ...hit, unchanged: true };
    }
    let turn = append ? hit.completeTurn : undefined;
    let completeTurn = turn;
    let completeSize = append ? hit.completeSize : 0;
    let pending = [];
    const consume = (chunk, position) => {
      const boundary = chunk.lastIndexOf(10);
      if (boundary >= 0) {
        const records = chunk.subarray(0, boundary + 1);
        const text = pending.length ? Buffer.concat([...pending, records]) : records;
        turn = scan(text.toString('utf8'), turn);
        completeTurn = turn;
        completeSize = position + boundary + 1;
        pending = [];
      }
      if (boundary + 1 < chunk.length) pending.push(Buffer.from(chunk.subarray(boundary + 1)));
    };
    if (!append && hit && hit.size === size && size <= CHUNK) {
      // A small replacement is still in the validation buffer.
      consume(buffer, 0);
    } else {
      if (!append) hash = createHash('sha256');
      for (let position = completeSize; position < size; position += buffer.length) {
        const chunk = read(position, size);
        // The validated prefix is already hashed. Re-read only an unfinished
        // last record, with its pre-record state, so partial/undated JSON works.
        const hashed = append ? Math.max(0, hit.size - position) : 0;
        if (hashed < chunk.length) hash.update(chunk.subarray(hashed));
        consume(chunk, position);
      }
    }
    if (pending.length) turn = scan(Buffer.concat(pending).toString('utf8'), turn);
    return { digest: hash.digest('hex'), completeSize, completeTurn, turn };
  } finally { fs.closeSync(fd); }
}

// { finishedAt, inFlight } or null when it cannot be told. Complete-prefix
// digests detect resets even when identity, timestamps, size and tail match.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  let st;
  try {
    st = fs.statSync(file, { bigint: true });
    st = { ...st, size: Number(st.size), mtimeMs: typeof st.mtimeNs === 'bigint'
      ? Number(st.mtimeNs / 1000000n) + Number(st.mtimeNs % 1000000n) / 1000000
      : Number(st.mtimeMs) };
  } catch { cache.delete(file); return null; }
  const hit = cache.get(file);
  const sameFile = hit && hit.dev === st.dev && hit.ino === st.ino;
  let snapshot;
  try {
    snapshot = readSnapshot(file, st.size, sameFile ? hit : null);
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = snapshot.unchanged && hit.mtime === st.mtimeMs ? hit.state
    : snapshot.turn ? { ...snapshot.turn.state, writtenAt: st.mtimeMs } : null;
  // Keep only digests, offsets and turn state; refresh recency on every poll.
  cache.delete(file);
  if (cache.size >= MAX_CACHE) cache.delete(cache.keys().next().value);
  const { digest, completeSize, completeTurn, turn } = snapshot;
  cache.set(file, { digest, completeSize, completeTurn, turn,
    size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, state });
  return state;
}

module.exports = { turnState, transcriptPath };
