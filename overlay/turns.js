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
// running says tool_use or nothing at all. Polls check a precise filesystem
// change time and tail bytes, or validate the full snapshot without that metadata.
const fs = require('fs');
const { createHash } = require('crypto');
const path = require('path');
const os = require('os');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const DONE = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
const TAIL = 64 * 1024;

const cache = new Map();   // transcript path -> digest, file identity and turn state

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
    // Recover complete records through `from` before decoding UTF-8. Scanning
    // from zero includes all history, even across long bookkeeping gaps.
    // Stopping at the first boundary can hide newer turns behind bookkeeping.
    // `null` requests only raw tail bytes for an unchanged snapshot check.
    while (start > 0 && from !== null) {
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

function scan(text) {
  const lines = text.split('\n');
  let state;
  let datedState;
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
  return state;
}

// { finishedAt, inFlight } or null when it cannot be told. Changed snapshots
// need complete history; unchanged polls can read just 64 KiB when precise
// change metadata is available. Size, mtime and a matching tail alone cannot
// distinguish a prefix rewrite, so coarse or missing metadata needs a full read.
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
  // A fractional change time retains distinctions lost by millisecond stats.
  // Missing identity or whole-millisecond times take the conservative path.
  const ctimeNs = typeof st.dev === 'bigint' && typeof st.ino === 'bigint' && st.ino > 0n &&
    typeof st.ctimeNs === 'bigint' && st.ctimeNs % 1000000n > 0n ? st.ctimeNs : null;
  let records;
  try {
    if (sameFile && hit.size === st.size && hit.mtime === st.mtimeMs &&
        ctimeNs !== null && hit.ctimeNs === ctimeNs) {
      if (readTail(file, st.size, null).equals(hit.tail)) return hit.state;
    }
    const tail = readTail(file, st.size);
    records = tail.length < st.size ? readTail(file, st.size, 0) : tail;
  } catch { cache.delete(file); return null; }
  const digest = createHash('sha256').update(records).digest('hex');
  const unchanged = sameFile && hit.size === st.size && hit.digest === digest;
  if (unchanged && hit.mtime === st.mtimeMs) {
    hit.ctimeNs = ctimeNs;
    return hit.state;
  }
  let turn;
  try {
    // Never seed from cached history: a growing rewrite can preserve the
    // entire old tail while removing the event that supplied its turn state.
    turn = scan(records.toString('utf8'));
  } catch { cache.delete(file); return null; }
  // when the file last grew: a session that has written since it asked for
  // something has moved on from asking
  const state = turn ? { ...turn, writtenAt: st.mtimeMs } : null;
  // Copy only the tail so the cache does not retain the entire history buffer.
  const tail = Buffer.from(records.subarray(Math.max(0, records.length - TAIL)));
  cache.set(file, { digest, tail, ctimeNs, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, state });
  return state;
}

module.exports = { turnState, transcriptPath };
