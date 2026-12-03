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
const { createHash } = require('crypto');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;
const CACHE_LIMIT = 128;
const REPLAY_IDLE_MS = 60 * 1000;
const REPLAY_BUDGET = 1024 * 1024;
const PENDING_LIMIT = 64 * 1024 * 1024;

// Retain at most 128 transcripts, 8 MiB of tails and 64 MiB of pending records.
// Recently polled unfinished replays keep their slots while within that budget.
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

function readFrom(file, start, end, consume) {
  if (start === end) return end;
  const buf = Buffer.alloc(Math.min(end - start, TAIL));
  const fd = fs.openSync(file, 'r');
  try {
    while (start < end) {
      const len = Math.min(buf.length, end - start);
      if (fs.readSync(fd, buf, 0, len, start) !== len) throw new Error('short transcript read');
      consume(buf.subarray(0, len));
      start += len;
    }
  } finally { fs.closeSync(fd); }
  return end;
}

// Yield after a bounded history batch. Join each record's bytes only when it
// ends, preserving JSON and split UTF-8 bytes. Hash consumed bytes so growing
// replays can verify a fixed prefix before publishing any reconstructed state.
function scanFrom(file, size, tail, replay = {
  position: 0, turn: null, pending: [], pendingBytes: 0, hash: createHash('sha256'),
}, budget = REPLAY_BUDGET) {
  const consume = chunk => {
    replay.hash.update(chunk);
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      // History reads reuse their buffer, so retain copies until the record ends.
      if (end > start) {
        replay.pending.push(Buffer.from(chunk.subarray(start, end)));
        replay.pendingBytes += end - start;
      }
      if (newline < 0) break;
      replay.turn = scan(Buffer.concat(replay.pending, replay.pendingBytes).toString('utf8'), replay.turn);
      replay.pending = [];
      replay.pendingBytes = 0;
      start = newline + 1;
    }
  };
  const prefix = size - tail.length;
  if (replay.position < prefix) {
    replay.position = readFrom(file, replay.position, Math.min(prefix, replay.position + budget), consume);
  }
  if (replay.position < prefix) return { complete: false, replay };
  consume(tail.subarray(replay.position - prefix));
  replay.position = size;
  return { complete: true, replay,
    turn: scan(Buffer.concat(replay.pending, replay.pendingBytes).toString('utf8'), replay.turn) };
}

// { finishedAt, inFlight } or null when it cannot be told. Cold or changed files
// replay from the beginning: a matching old tail cannot prove an intact prefix.
// Each poll reads at most 1 MiB of history plus a 64 KiB tail. Until replay
// completes, report unknown rather than stale state. Growth verifies a fixed
// snapshot across polls before catching up; other metadata changes restart replay.
function turnState(sessionId, cwd) {
  const file = transcriptPath(sessionId, cwd);
  if (!file) return null;
  const polledAt = Date.now();
  for (const [candidate, entry] of cache) {
    if (entry.replay && polledAt - entry.polledAt >= REPLAY_IDLE_MS) cache.delete(candidate);
  }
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
  const growing = sameFile && st.size > hit.size;
  const replay = sameVersion || growing ? hit && hit.replay : undefined;
  if (growing && replay && !replay.snapshot) {
    replay.snapshot = { size: hit.size, position: 0, hash: createHash('sha256') };
  }
  let result;
  try {
    let budget = REPLAY_BUDGET;
    const snapshot = replay && replay.snapshot;
    if (snapshot) {
      if (!snapshot.expected) {
        const start = replay.position;
        // Read to the frozen endpoint without retaining another tail buffer.
        result = scanFrom(file, snapshot.size, Buffer.alloc(0), replay, budget);
        budget -= replay.position - start;
        if (result.complete) snapshot.expected = replay.hash.copy().digest('hex');
      }
      if (snapshot.expected) {
        const start = snapshot.position;
        snapshot.position = readFrom(file, start, Math.min(snapshot.size, start + budget),
          chunk => snapshot.hash.update(chunk));
        budget -= snapshot.position - start;
        if (snapshot.position === snapshot.size) {
          // Matching an old tail alone cannot rule out a rewritten prefix.
          if (snapshot.hash.digest('hex') !== snapshot.expected) return null;
          delete replay.snapshot;
          result = scanFrom(file, st.size, tail, replay, budget);
        } else result = { complete: false, replay };
      }
    } else result = scanFrom(file, st.size, tail, replay, budget);
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = result.turn && result.turn.state ? { ...result.turn.state, writtenAt: st.mtimeMs } : null;
  cache.set(file, { tail, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, ctime: st.ctimeMs,
    state, replay: result.complete ? undefined : result.replay, polledAt });
  let pendingBytes = 0;
  for (const entry of cache.values()) pendingBytes += entry.replay ? entry.replay.pendingBytes : 0;
  // Defer this replay when its retained record would exceed the shared budget.
  // Replays exceeding the budget remain unknown and restart instead of growing
  // process memory without limit. Other active replays can still finish.
  if (pendingBytes > PENDING_LIMIT) cache.delete(file);
  if (cache.size > CACHE_LIMIT) {
    // Evict the oldest completed or idle entry. If every slot has a recently
    // polled unfinished replay, defer this newcomer instead of erasing progress.
    let victim = file;
    for (const [candidate, entry] of cache) {
      if (!entry.replay || polledAt - entry.polledAt >= REPLAY_IDLE_MS) { victim = candidate; break; }
    }
    cache.delete(victim);
  }
  return state;
}

module.exports = { turnState, transcriptPath };
