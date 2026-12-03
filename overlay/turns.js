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
// changed transcripts reconstruct ordering in bounded batches across polls.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createHash } = require('crypto');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;
const CACHE_LIMIT = 128;
const REPLAY_BUDGET = 1024 * 1024;
const RECORD_LIMIT = 256 * 1024;

// Retain at most 8 MiB of tails and 32 MiB of incomplete records. Evicted
// sessions reconstruct their high-water mark from the transcript.
const cache = new Map();   // transcript path -> tail, file identity and turn state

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
    // Keep the dated high-water mark across chunks, even when its record has
    // left the tail. Undated turns reset the dated run; equal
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

// Yield after a bounded history batch. Appends may extend a pending replay;
// verify its consumed prefix before publishing. Keep records larger than the
// tail, but fail closed on an excessive record instead of allocating it or
// silently skipping a turn.
function scanFrom(file, size, tail, replay = {
  position: 0, turn: null, pending: [], pendingBytes: 0, hash: createHash('sha256'),
}, budget = REPLAY_BUDGET) {
  const consume = chunk => {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (replay.pendingBytes + end - start > RECORD_LIMIT) return false;
      // History reads reuse their buffer, so retain copies until the record ends.
      if (end > start) {
        replay.pending.push(Buffer.from(chunk.subarray(start, end)));
        replay.pendingBytes += end - start;
      }
      if (newline < 0) break;
      replay.turn = scan(Buffer.concat(replay.pending).toString('utf8'), replay.turn);
      replay.pending = [];
      replay.pendingBytes = 0;
      start = newline + 1;
    }
    return true;
  };
  const prefix = size - tail.length;
  if (replay.position < prefix) {
    const end = Math.min(prefix, replay.position + budget);
    const buf = Buffer.alloc(Math.min(end - replay.position, TAIL));
    const fd = fs.openSync(file, 'r');
    try {
      while (replay.position < end) {
        const len = Math.min(buf.length, end - replay.position);
        if (fs.readSync(fd, buf, 0, len, replay.position) !== len) throw new Error('short transcript read');
        if (!consume(buf.subarray(0, len))) return { complete: true, turn: null };
        replay.hash.update(buf.subarray(0, len));
        replay.position += len;
      }
    } finally { fs.closeSync(fd); }
  }
  if (replay.position < prefix) return { complete: false, replay };
  const suffix = tail.subarray(Math.max(0, replay.position - prefix));
  if (!consume(suffix)) return { complete: true, turn: null };
  replay.hash.update(suffix);
  replay.position = size;
  return { complete: true, turn: scan(Buffer.concat(replay.pending).toString('utf8'), replay.turn), checkpoint: replay };
}

// Check the entire consumed prefix, not just a matching old tail: a writer may
// rewrite an early turn and append bookkeeping in the same update. Pin the
// verification length so further appends cannot keep restarting this work.
function verifyFrom(file, size, verification) {
  const start = verification.position;
  const end = Math.min(size, start + REPLAY_BUDGET);
  const buf = Buffer.alloc(Math.min(end - start, TAIL));
  const fd = fs.openSync(file, 'r');
  try {
    while (verification.position < end) {
      const len = Math.min(buf.length, end - verification.position);
      if (fs.readSync(fd, buf, 0, len, verification.position) !== len) throw new Error('short transcript read');
      verification.hash.update(buf.subarray(0, len));
      verification.position += len;
    }
  } finally { fs.closeSync(fd); }
  return verification.position - start;
}

// { finishedAt, inFlight } or null when it cannot be told. Cold or changed files
// replay from the beginning: a matching old tail cannot prove an intact prefix.
// Each poll reads at most 1 MiB of history plus a 64 KiB tail. Until replay
// completes, or when a record exceeds 256 KiB, report unknown rather than stale
// state. Same-size metadata changes restart pending replay, including ctime-only
// rewrites. Growth can resume pending work, followed by bounded prefix verification.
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
  // Changed mtime or ctime can reveal a prefix rewrite with the same size and tail.
  const sameVersion = unchanged && hit.mtime === st.mtimeMs && hit.ctime === st.ctimeMs;
  if (sameVersion && !hit.replay) {
    cache.set(file, hit);
    return hit.state;
  }
  let result;
  const resumable = sameVersion || (sameFile && st.size > hit.size);
  let replay = resumable ? hit.replay : undefined;
  let verification = resumable ? hit.verification : undefined;
  if (replay && !sameVersion) replay.changed = true;
  try {
    let budget = REPLAY_BUDGET;
    if (verification) {
      budget -= verifyFrom(file, replay.position, verification);
      if (verification.position === replay.position) {
        if (verification.hash.digest('hex') !== replay.hash.copy().digest('hex')) return null;
        verification = undefined;
        replay.changed = false;
      }
    }
    result = verification ? { replay } : scanFrom(file, st.size, tail, replay, budget);
    if (result.checkpoint && result.checkpoint.changed) {
      verification = { position: 0, hash: createHash('sha256') };
      result = { replay: result.checkpoint };
    }
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = result.turn && result.turn.state ? { ...result.turn.state, writtenAt: st.mtimeMs } : null;
  cache.set(file, { tail, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, ctime: st.ctimeMs,
    state, replay: result.replay, verification });
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return state;
}

module.exports = { turnState, transcriptPath };
