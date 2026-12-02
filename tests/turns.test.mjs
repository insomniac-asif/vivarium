import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../overlay/turns.js', import.meta.url), 'utf8');
const epoch = Date.parse('2026-01-01T00:00:00Z');
const cwd = '/offline/project';

function assistant(seconds, reason, extra = {}) {
  return {
    type: 'assistant', timestamp: new Date(epoch + seconds * 1000).toISOString(),
    message: { stop_reason: reason }, ...extra,
  };
}

function interruption(seconds) {
  return {
    type: 'user', timestamp: new Date(epoch + seconds * 1000).toISOString(),
    message: { content: '[Request interrupted by user]' },
  };
}

// Execute the real module with only an in-memory transcript filesystem. Never
// consult the user's home, transcripts, hooks, Electron, or a live service.
function fixture({ pathModule = path, home = '/offline-home', fileIds = true, preciseTimes = false, statOverrides = {} } = {}) {
  const files = new Map();
  const reads = [];
  const hashes = [];
  const parses = [];
  const caches = [];
  let clock = epoch;
  let inode = 0;
  let failRead = 0;
  const fileAt = file => {
    if (!files.has(file)) throw new Error('missing offline transcript');
    return files.get(file);
  };
  const fs = {
    statSync(file, options) {
      const { bytes, mtimeMs, ctimeMs, ino } = fileAt(file);
      if (preciseTimes && options?.bigint) {
        return {
          size: BigInt(bytes.length), mtimeMs: BigInt(mtimeMs), ctimeMs: BigInt(ctimeMs),
          mtimeNs: BigInt(mtimeMs) * 1000000n, ctimeNs: BigInt(ctimeMs) * 1000000n + 100n,
          ino: fileIds ? BigInt(ino) : 0n, dev: fileIds ? 1n : 0n, ...statOverrides,
        };
      }
      return { size: bytes.length, mtimeMs, ctimeMs, ino: fileIds ? ino : 0, dev: fileIds ? 1 : 0, ...statOverrides };
    },
    openSync(file) { fileAt(file); return file; },
    readSync(file, buffer, offset, length, position) {
      reads.push({ file, length, position });
      if (failRead && --failRead === 0) throw new Error('offline read failure');
      return fileAt(file).bytes.copy(buffer, offset, position, position + length);
    },
    closeSync() {},
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, Buffer,
    Map: class extends Map {
      constructor(...args) { super(...args); caches.push(this); }
    },
    JSON: { parse(text) { parses.push(Buffer.byteLength(text)); return JSON.parse(text); } },
    require(name) {
      if (name === 'fs') return fs;
      if (name === 'crypto') return {
        createHash(...args) {
          const hash = createHash(...args);
          const update = hash.update.bind(hash);
          hash.update = data => { hashes.push(Buffer.byteLength(data)); return update(data); };
          return hash;
        },
      };
      if (name === 'path') return pathModule;
      if (name === 'os') return { homedir: () => home };
      throw new Error('unexpected dependency: ' + name);
    },
  }, { filename: 'overlay/turns.js' });
  const { turnState, transcriptPath } = module.exports;
  return {
    turnState, transcriptPath, reads, hashes, parses,
    cachedEntries() { return caches.reduce((total, entries) => total + entries.size, 0); },
    write(sessionId, records, project = cwd, mtimeMs = clock + 1, ctimeMs = ++clock) {
      const text = typeof records === 'string' ? records
        : records.map(record => JSON.stringify(record)).join('\n') + '\n';
      const file = transcriptPath(sessionId, project);
      files.set(file, {
        bytes: Buffer.from(text), mtimeMs, ctimeMs,
        ino: files.get(file)?.ino ?? ++inode,
      });
      return mtimeMs;
    },
    remove(sessionId, project = cwd) { files.delete(transcriptPath(sessionId, project)); },
    failNextRead(skip = 0) { failRead = skip + 1; },
  };
}

function expectState(actual, seconds, inFlight, interrupted = false) {
  assert.ok(actual);
  assert.deepEqual({ ...actual, writtenAt: undefined }, {
    // null seconds denotes the original finishedAt=0 fallback for undated turns.
    finishedAt: seconds === null ? 0 : epoch + seconds * 1000,
    inFlight, interrupted, writtenAt: undefined,
  });
}

test('normal turn progression and unchanged polls reuse parsed state after validating bytes', () => {
  const f = fixture();
  const records = [assistant(1, 'tool_use')];
  const writtenAt = f.write('normal', records);
  const working = f.turnState('normal', cwd);
  expectState(working, 1, true);
  assert.equal(working.writtenAt, writtenAt);
  assert.equal(f.turnState('normal', cwd), working);
  assert.equal(f.reads.length, 2);
  for (const [seconds, reason, inFlight] of [[2, 'end_turn', false], [3, null, true], [4, 'stop_sequence', false]]) {
    records.push(assistant(seconds, reason));
    f.write('normal', records);
    expectState(f.turnState('normal', cwd), seconds, inFlight);
  }
});

test('unchanged large transcripts validate once in bounded chunks without reparsing history', () => {
  const f = fixture({ preciseTimes: true });
  for (const [session, padding] of [
    ['many-records', (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(8000)],
    ['oversized-record', JSON.stringify({ type: 'progress', padding: 'x'.repeat(64 * 1024 * 1024) }) + '\n'],
  ]) {
    const text = JSON.stringify(assistant(20, 'tool_use')) + '\n' + padding
      + JSON.stringify(assistant(10, 'end_turn')) + '\n';
    f.write(session, text);
    const state = f.turnState(session, cwd);
    expectState(state, 20, true);
    for (let poll = 0; poll < 3; poll++) {
      const reads = f.reads.length;
      const hashes = f.hashes.length;
      const parses = f.parses.length;
      assert.equal(f.turnState(session, cwd), state);
      const bytes = f.reads.slice(reads).reduce((total, read) => total + read.length, 0);
      assert.equal(bytes, Buffer.byteLength(text));
      assert.ok(f.reads.slice(reads).every(read => read.length <= 64 * 1024));
      assert.equal(f.hashes.slice(hashes).reduce((total, length) => total + length, 0), bytes);
      assert.equal(f.parses.length, parses);
    }
  }
});

test('a precise change-time update invalidates an unchanged tail and preserved millisecond metadata', () => {
  const statOverrides = { ctimeNs: BigInt(epoch) * 1000000n + 100n };
  const f = fixture({ preciseTimes: true, statOverrides });
  const first = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  const replacement = JSON.stringify(assistant(5, 'tool_use')) + '\n';
  const suffix = (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
    + JSON.stringify(assistant(10, 'end_turn')) + '\n';
  assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
  f.write('precise-reset', first + suffix, cwd, epoch, epoch);
  const original = f.turnState('precise-reset', cwd);
  expectState(original, 20, true);
  assert.equal(f.turnState('precise-reset', cwd), original);
  f.write('precise-reset', replacement + suffix, cwd, epoch, epoch);
  statOverrides.ctimeNs += 100n;
  const rewritten = f.turnState('precise-reset', cwd);
  expectState(rewritten, 10, false);
  assert.equal(rewritten.writtenAt, original.writtenAt);
  // A metadata-only change still reuses parsed state after validating the bytes.
  statOverrides.ctimeNs += 100n;
  assert.equal(f.turnState('precise-reset', cwd), rewritten);
  const reads = f.reads.length;
  const hashes = f.hashes.length;
  assert.equal(f.turnState('precise-reset', cwd), rewritten);
  const bytes = Buffer.byteLength(replacement + suffix);
  assert.equal(f.reads.slice(reads).reduce((total, read) => total + read.length, 0), bytes);
  assert.equal(f.hashes.slice(hashes).reduce((total, length) => total + length, 0), bytes);
});

test('a matching precise change time cannot hide a same-size prefix reset', () => {
  for (const [newReason, oldReason, inFlight] of [
    ['tool_use', 'end_turn', true], ['end_turn', 'tool_use', false],
  ]) {
    const options = { preciseTimes: true };
    const f = fixture(options);
    const suffix = (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
      + JSON.stringify(assistant(10, oldReason)) + '\n';
    const first = JSON.stringify(assistant(20, newReason)) + '\n' + suffix;
    const replacement = JSON.stringify(assistant(5, newReason)) + '\n' + suffix;
    assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
    assert.equal(first.slice(-64 * 1024), replacement.slice(-64 * 1024));
    f.write('precise-prefix-reset', first, cwd, epoch, epoch);
    const original = f.turnState('precise-prefix-reset', cwd);
    expectState(original, 20, inFlight);
    assert.equal(f.turnState('precise-prefix-reset', cwd), original);
    // Even nanosecond metadata is only a hint: preserve all stat fields.
    f.write('precise-prefix-reset', replacement, cwd, epoch, epoch);
    const cold = fixture(options);
    cold.write('precise-prefix-reset', replacement, cwd, epoch, epoch);
    const authoritative = cold.turnState('precise-prefix-reset', cwd);
    expectState(authoritative, 10, !inFlight);
    const rewritten = f.turnState('precise-prefix-reset', cwd);
    assert.deepEqual({ ...rewritten }, { ...authoritative });
    expectState(original, 20, inFlight);
  }
});

test('small appends validate history without reparsing its records', t => {
  const f = fixture({ preciseTimes: true });
  const progress = JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n';
  let text = JSON.stringify(assistant(20, 'tool_use')) + '\n'
    + progress.repeat(Math.ceil(64 * 1024 * 1024 / Buffer.byteLength(progress)));
  f.write('active-large', text);
  expectState(f.turnState('active-large', cwd), 20, true);
  for (const [seconds, reason, expected, inFlight] of [
    [10, 'end_turn', 20, true], [30, 'end_turn', 30, false],
  ]) {
    const parses = f.parses.length;
    const reads = f.reads.length;
    const hashes = f.hashes.length;
    text += JSON.stringify(assistant(seconds, reason)) + '\n';
    f.write('active-large', text);
    const started = performance.now();
    expectState(f.turnState('active-large', cwd), expected, inFlight);
    const elapsed = performance.now() - started;
    const parsed = f.parses.length - parses;
    const readBytes = f.reads.slice(reads).reduce((bytes, read) => bytes + read.length, 0);
    const hashedBytes = f.hashes.slice(hashes).reduce((bytes, length) => bytes + length, 0);
    assert.ok(parsed <= 2, `append parsed ${parsed} records`);
    assert.ok(readBytes <= Buffer.byteLength(text) + 64 * 1024);
    assert.ok(hashedBytes <= Buffer.byteLength(text));
    t.diagnostic(`64 MiB in-memory append: ${parsed} parsed records; ${readBytes} read bytes; ${hashedBytes} hashed bytes; ${elapsed.toFixed(2)} ms`);
  }
});

test('the transcript cache evicts old sessions while retaining recently polled sessions', () => {
  const f = fixture({ preciseTimes: true });
  f.write('hot', [assistant(20, 'tool_use')]);
  const hot = f.turnState('hot', cwd);
  for (let session = 0; session < 512; session++) {
    f.write('ended-' + session, [assistant(10, 'end_turn')]);
    expectState(f.turnState('ended-' + session, cwd), 10, false);
    assert.equal(f.turnState('hot', cwd), hot);
  }
  assert.ok(f.cachedEntries() <= 128, `retained ${f.cachedEntries()} sessions`);
  const parses = f.parses.length;
  expectState(f.turnState('ended-0', cwd), 10, false);
  assert.ok(f.parses.length > parses, 'an evicted session must rebuild from its transcript');
  const cachedParses = f.parses.length;
  assert.equal(f.turnState('hot', cwd), hot);
  assert.equal(f.parses.length, cachedParses);
});

test('coarse change times or missing identity require full prefix validation', () => {
  for (const statOverrides of [
    { ctimeNs: undefined }, { ctimeNs: 0n }, { ctimeNs: BigInt(epoch) * 1000000n },
    { ino: 0n }, { ino: undefined }, { dev: undefined },
  ]) {
    const f = fixture({ preciseTimes: true, statOverrides });
    const suffix = (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
      + JSON.stringify(assistant(10, 'end_turn')) + '\n';
    f.write('fallback', JSON.stringify(assistant(20, 'tool_use')) + '\n' + suffix, cwd, epoch, epoch);
    expectState(f.turnState('fallback', cwd), 20, true);
    f.write('fallback', JSON.stringify(assistant(5, 'tool_use')) + '\n' + suffix, cwd, epoch, epoch);
    const reads = f.reads.length;
    expectState(f.turnState('fallback', cwd), 10, false);
    assert.ok(f.reads.slice(reads).some(read => read.position === 0));
  }
});

test('matching precise change times cannot hide changed tail content or a cached null', () => {
  const f = fixture({ preciseTimes: true });
  const valid = JSON.stringify(assistant(9, 'tool_use')) + '\n';
  f.write('precise-tail', valid, cwd, epoch, epoch);
  expectState(f.turnState('precise-tail', cwd), 9, true);
  f.write('precise-tail', valid.replace('tool_use', 'end_turn'), cwd, epoch, epoch);
  expectState(f.turnState('precise-tail', cwd), 9, false);
  f.write('precise-tail', valid.replace('{', '!'), cwd, epoch, epoch);
  assert.equal(f.turnState('precise-tail', cwd), null);
  assert.equal(f.turnState('precise-tail', cwd), null);
  f.write('precise-tail', valid, cwd, epoch, epoch);
  expectState(f.turnState('precise-tail', cwd), 9, true);
});

test('duplicate working and finished records leave turn state unchanged', () => {
  const f = fixture();
  const records = [];
  for (const [seconds, reason, inFlight] of [[1, 'tool_use', true], [2, 'end_turn', false]]) {
    const record = assistant(seconds, reason);
    records.push(record);
    f.write('duplicate', records);
    expectState(f.turnState('duplicate', cwd), seconds, inFlight);
    records.push(record);
    f.write('duplicate', records);
    expectState(f.turnState('duplicate', cwd), seconds, inFlight);
  }
});

for (const [name, oldReason, newReason, inFlight] of [
  ['late completion cannot finish a newer running turn', 'end_turn', 'tool_use', true],
  ['late activity cannot reopen a newer finished turn', 'tool_use', 'end_turn', false],
]) {
  test(name, () => {
    const f = fixture();
    const older = assistant(1, oldReason);
    const newer = assistant(2, newReason);
    f.write('reordered', [older, newer]);
    expectState(f.turnState('reordered', cwd), 2, inFlight);
    f.write('reordered', [older, newer, older]);
    expectState(f.turnState('reordered', cwd), 2, inFlight);
    // The same ordering must hold without a previous cached observation.
    f.write('cold', [newer, older]);
    expectState(f.turnState('cold', cwd), 2, inFlight);
  });
}

test('late events cannot regress an observed turn after it leaves the recent tail', () => {
  for (const [newReason, oldReason, inFlight, pollGap] of [
    ['tool_use', 'end_turn', true, false],
    ['end_turn', 'tool_use', false, false],
    ['tool_use', 'end_turn', true, true],
    ['end_turn', 'tool_use', false, true],
  ]) {
    const f = fixture();
    let text = JSON.stringify(assistant(20, newReason)) + '\n';
    f.write('long-session', text);
    expectState(f.turnState('long-session', cwd), 20, inFlight);
    text += JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
    if (pollGap) {
      f.write('long-session', text);
      expectState(f.turnState('long-session', cwd), 20, inFlight);
    }
    text += JSON.stringify(assistant(10, oldReason)) + '\n';
    const reads = f.reads.length;
    const writtenAt = f.write('long-session', text);
    const state = f.turnState('long-session', cwd);
    expectState(state, 20, inFlight);
    assert.equal(state.writtenAt, writtenAt);
    // Recovery and snapshot validation may exceed 128 KiB; each read stays
    // bounded and the total stays within twice the current transcript size.
    const pollReads = f.reads.slice(reads);
    assert.ok(pollReads.every(read => read.length <= 64 * 1024));
    assert.ok(pollReads.reduce((bytes, read) => bytes + read.length, 0) <= 2 * Buffer.byteLength(text));
    // A metadata-only refresh must retain the out-of-tail high-water mark.
    const refreshedAt = f.write('long-session', text);
    const refreshed = f.turnState('long-session', cwd);
    expectState(refreshed, 20, inFlight);
    assert.equal(refreshed.writtenAt, refreshedAt);
    assert.equal(state.writtenAt, writtenAt);
    text += JSON.stringify(assistant(30, oldReason)) + '\n';
    f.write('long-session', text);
    expectState(f.turnState('long-session', cwd), 30, !inFlight);
  }
});

test('retained turn high-water marks are isolated and reset on rewritten or truncated bytes', () => {
  const f = fixture({ fileIds: false });
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  const first = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  const second = JSON.stringify(assistant(10, 'end_turn')) + '\n';
  f.write('retained-a', first);
  f.write('retained-b', second, cwd, epoch, epoch);
  expectState(f.turnState('retained-a', cwd), 20, true);
  expectState(f.turnState('retained-b', cwd), 10, false);
  const late = JSON.stringify(assistant(1, 'tool_use')) + '\n';
  f.write('retained-a', first + padding + late);
  expectState(f.turnState('retained-a', cwd), 20, true);
  f.write('retained-b', second + padding + late, cwd, epoch, epoch);
  expectState(f.turnState('retained-b', cwd), 10, false);
  expectState(f.turnState('retained-a', cwd), 20, true);
  // A growing rewrite with changed bytes at the old tail offset is not an append,
  // even when file IDs are unavailable and mtime/ctime are reused.
  f.write('retained-b', second + padding.replaceAll('x', 'y') + late + late, cwd, epoch, epoch);
  expectState(f.turnState('retained-b', cwd), 10, false);
  // Rebuild from the replacement's history, rather than the cached high-water mark.
  const rewritten = JSON.stringify(assistant(0, 'end_turn')) + '\n';
  f.write('retained-b', rewritten + padding.replaceAll('x', 'z') + late + late + late, cwd, epoch, epoch);
  expectState(f.turnState('retained-b', cwd), 1, true);
  expectState(f.turnState('retained-a', cwd), 20, true);
  f.write('retained-a', late);
  expectState(f.turnState('retained-a', cwd), 1, true);
});

test('a new file identity rebuilds ordering from all replacement records', () => {
  const f = fixture();
  const first = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  f.write('retained-replacement', first, cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 20, true);
  f.write('retained-replacement', first + padding, cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 20, true);
  f.remove('retained-replacement');
  f.write('retained-replacement', first + padding + JSON.stringify(assistant(1, 'end_turn')) + '\n', cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 20, true);
  f.remove('retained-replacement');
  // The old turn is gone, while the previously cached bookkeeping tail matches.
  const replacement = JSON.stringify(assistant(0, 'tool_use')) + '\n';
  f.write('retained-replacement', replacement + padding + JSON.stringify(assistant(1, 'end_turn')) + '\n', cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 1, false);
});

test('an appended undated boundary resets a retained dated high-water mark', () => {
  const f = fixture();
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  let text = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  f.write('retained-boundary', text);
  expectState(f.turnState('retained-boundary', cwd), 20, true);
  text += padding + JSON.stringify({ ...interruption(1), timestamp: undefined }) + '\n';
  f.write('retained-boundary', text);
  expectState(f.turnState('retained-boundary', cwd), null, false, true);
  text += JSON.stringify(assistant(2, 'end_turn')) + '\n';
  f.write('retained-boundary', text);
  expectState(f.turnState('retained-boundary', cwd), 2, false);
  text += padding + JSON.stringify(assistant(1, 'tool_use')) + '\n';
  f.write('retained-boundary', text);
  expectState(f.turnState('retained-boundary', cwd), 2, false);
});

test('interruptions obey timestamp ordering in both directions', () => {
  const f = fixture();
  f.write('interrupted', [assistant(2, 'tool_use'), interruption(1)]);
  expectState(f.turnState('interrupted', cwd), 2, true);
  f.write('interrupted', [interruption(3), assistant(2, 'end_turn')]);
  expectState(f.turnState('interrupted', cwd), 3, false, true);
  f.write('interrupted', [interruption(3), assistant(4, 'tool_use'), interruption(3)]);
  expectState(f.turnState('interrupted', cwd), 4, true);
});

test('equal timestamps preserve append order within a turn', () => {
  const f = fixture();
  f.write('equal', [assistant(1, 'tool_use'), assistant(1, 'end_turn')]);
  expectState(f.turnState('equal', cwd), 1, false);
  f.write('equal', [assistant(1, 'end_turn'), assistant(1, 'tool_use')]);
  expectState(f.turnState('equal', cwd), 1, true);
});

test('undated latest turns preserve append-order state with a zero timestamp', () => {
  const f = fixture();
  for (const timestamp of [undefined, 'invalid-date', null, '']) {
    for (const [record, inFlight, interrupted] of [
      [assistant(2, 'tool_use'), true, false],
      [assistant(2, null), true, false],
      [assistant(2, 'end_turn'), false, false],
      [assistant(2, 'stop_sequence'), false, false],
      [assistant(2, 'max_tokens'), false, true],
      [assistant(2, 'refusal'), false, true],
      [interruption(2), false, true],
    ]) {
      const undated = { ...record, timestamp };
      f.write('undated', [undated, assistant(3, 'end_turn')]);
      expectState(f.turnState('undated', cwd), 3, false);
      f.write('undated', [assistant(3, 'end_turn'), undated]);
      const state = f.turnState('undated', cwd);
      expectState(state, null, inFlight, interrupted);
      const reads = f.reads.length;
      assert.equal(f.turnState('undated', cwd), state);
      assert.equal(f.reads.length, reads + 1);
      // A later dated turn moves past the undated event in append order.
      f.write('undated', [assistant(3, 'end_turn'), undated, assistant(4, 'tool_use')]);
      expectState(f.turnState('undated', cwd), 4, true);
      f.write('undated', [undated]);
      expectState(f.turnState('undated', cwd), null, inFlight, interrupted);
      f.write('undated', '');
      assert.equal(f.turnState('undated', cwd), null);
      f.write('undated', [assistant(1, 'end_turn')]);
      expectState(f.turnState('undated', cwd), 1, false);
    }
  }
});

test('undated turn boundaries prevent timestamp comparisons across unrelated dated runs', () => {
  const f = fixture();
  // These are synthetic transcript shapes, not copied user transcripts. UUIDs,
  // parent links, message content and bookkeeping must not change the policy:
  // append order at an undated turn; timestamp order only in the dated suffix.
  const undated = {
    type: 'assistant', uuid: 'offline-boundary', parentUuid: 'offline-parent',
    message: { role: 'assistant', content: [{ type: 'text', text: 'offline' }], stop_reason: null },
  };
  for (const [records, seconds, inFlight, interrupted = false] of [
    [[assistant(90, 'end_turn'), undated, assistant(4, 'tool_use'), interruption(3)], 4, true],
    [[interruption(90), undated, assistant(4, 'end_turn'), assistant(3, 'tool_use')], 4, false],
    [[assistant(90, 'tool_use'), undated, interruption(4), assistant(3, 'end_turn')], 4, false, true],
    [[assistant(4, 'tool_use'), undated, assistant(3, 'end_turn')], 3, false],
    [[interruption(90), { ...undated, isSidechain: true }, assistant(2, 'tool_use')], 90, false, true],
    [[assistant(90, 'tool_use'), { type: 'progress' }, interruption(2)], 90, true],
  ]) {
    f.write('mixed', records);
    expectState(f.turnState('mixed', cwd), seconds, inFlight, interrupted);
  }
  for (const record of [undated, { ...interruption(1), timestamp: 'invalid-date' }]) {
    f.write('mixed', [assistant(90, 'end_turn'), record, assistant(2, 'tool_use'), interruption(1)]);
    expectState(f.turnState('mixed', cwd), 2, true);
  }
});

test('every permutation of a dated suffix keeps its newest event despite duplicates and undated noise', () => {
  const f = fixture();
  const events = [assistant(1, 'tool_use'), interruption(2), assistant(3, 'end_turn'), assistant(4, 'tool_use')];
  function* permutations(records) {
    if (!records.length) { yield []; return; }
    for (let i = 0; i < records.length; i++) {
      for (const rest of permutations(records.filter((_, index) => index !== i))) {
        yield [records[i], ...rest];
      }
    }
  }
  let cases = 0;
  for (const order of permutations(events)) {
    for (const boundary of [
      { ...assistant(0, 'end_turn'), timestamp: undefined },
      { ...interruption(0), timestamp: 'invalid-date' },
    ]) {
      const noise = [
        { type: 'progress', data: { text: '[Request interrupted by user]' } },
        { type: 'user', message: { content: [{ type: 'tool_result', content: '[Request interrupted by user]' }] } },
        { ...assistant(99, 'end_turn'), timestamp: undefined, isSidechain: true },
      ];
      f.write('permuted', [assistant(99, 'end_turn'), boundary,
        ...order.flatMap(event => [event, ...noise]), events[0], events[0]]);
      expectState(f.turnState('permuted', cwd), 4, true);
      cases++;
    }
  }
  assert.equal(cases, 48);
});

test('undated non-turn records cannot hide an earlier dated completion', () => {
  const f = fixture();
  const marker = '[Request interrupted by user]';
  for (const timestamp of [undefined, 'invalid-date']) {
    for (const record of [
      { type: 'progress', data: marker },
      { type: 'user', message: { content: 'ordinary user text' } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: marker }] } },
      { type: 'assistant', message: null },
      { type: 'assistant', message: marker },
      assistant(3, 'tool_use', { isSidechain: true }),
      { ...interruption(3), isSidechain: true },
    ]) {
      f.write('non-turn', [assistant(2, 'end_turn'), { ...record, timestamp }]);
      const completed = f.turnState('non-turn', cwd);
      expectState(completed, 2, false);
      const reads = f.reads.length;
      assert.equal(f.turnState('non-turn', cwd), completed);
      assert.equal(f.reads.length, reads + 1);
    }
  }
});

test('JSON whitespace and CRLF do not alter assistant or sidechain filtering', () => {
  const f = fixture();
  const spaced = record => '  ' + JSON.stringify(record).replace(/":/g, '": ');
  f.write('spaced', spaced(assistant(1, 'tool_use')) + '\r\n');
  expectState(f.turnState('spaced', cwd), 1, true);
  f.write('spaced', [assistant(2, 'end_turn'),
    assistant(3, 'tool_use', { isSidechain: true }),
    { ...interruption(4), isSidechain: true }].map(spaced).join('\r\n'));
  expectState(f.turnState('spaced', cwd), 2, false);
});

test('only user text interruptions end a turn, including text block content', () => {
  const f = fixture();
  const marker = '[Request interrupted by user]';
  f.write('text-block', [assistant(1, 'tool_use'), {
    ...interruption(2), message: { content: [{ type: 'text', text: marker }] },
  }]);
  expectState(f.turnState('text-block', cwd), 2, false, true);
  for (const unrelated of [
    { type: 'progress', timestamp: new Date(epoch + 3000).toISOString(), data: marker },
    { ...interruption(3), message: { content: [{ type: 'tool_result', content: marker }] } },
    { ...interruption(3), message: { content: 'ordinary user text' }, metadata: marker },
  ]) {
    f.write('unrelated', [assistant(2, 'tool_use'), unrelated]);
    expectState(f.turnState('unrelated', cwd), 2, true);
  }
});

test('sidechain, bookkeeping and malformed records do not change the main turn', () => {
  const f = fixture();
  const records = [assistant(2, 'end_turn'), assistant(3, 'tool_use', { isSidechain: true }),
    { type: 'progress', timestamp: new Date(epoch + 4000).toISOString() }];
  f.write('main-chain', records.map(record => JSON.stringify(record)).join('\n') + '\n{"type":"assistant"');
  expectState(f.turnState('main-chain', cwd), 2, false);
});

test('malformed message shapes and nested field names do not identify turn events', () => {
  const f = fixture();
  const marker = '[Request interrupted by user]';
  for (const record of [
    {},
    { type: 'assistant' },
    { type: 'assistant', message: null },
    { type: 'assistant', message: 1 },
    { type: 'assistant', message: marker },
    { type: 'assistant', message: [] },
    { type: 'user', message: null },
    { type: 'system', message: { content: marker } },
    { type: 'progress', data: { type: 'assistant' }, message: { content: marker } },
    { type: 'user', message: { content: { type: 'text', text: marker } } },
    { type: 'user', message: { content: [null, 1, {},
      { type: 'text', text: marker + ' quoted' }, { type: 'tool_result', content: marker }] } },
  ]) {
    f.write('malformed', [assistant(1, 'tool_use'), {
      ...record, timestamp: new Date(epoch + 2000).toISOString(),
    }]);
    expectState(f.turnState('malformed', cwd), 1, true);
  }
  // Only the top-level sidechain flag can exclude a main-chain assistant.
  f.write('nested', [assistant(1, 'tool_use'), assistant(2, 'end_turn', {
    metadata: { isSidechain: true }, message: { stop_reason: 'end_turn', content: marker },
  })]);
  expectState(f.turnState('nested', cwd), 2, false);
  f.write('text-block', [assistant(1, 'tool_use'), {
    ...interruption(2), message: { content: [null, 1, {}, { type: 'text', text: marker }] },
  }]);
  expectState(f.turnState('text-block', cwd), 2, false, true);
});

test('max_tokens and refusal mark the turn interrupted', () => {
  const f = fixture();
  for (const reason of ['max_tokens', 'refusal']) {
    f.write(reason, [assistant(1, reason)]);
    expectState(f.turnState(reason, cwd), 1, false, true);
  }
});

test('simultaneous sessions remain isolated under interleaved updates and reset', () => {
  const f = fixture();
  f.write('session-a', [assistant(1, 'tool_use')]);
  f.write('session-b', [assistant(1, 'end_turn')]);
  expectState(f.turnState('session-a', cwd), 1, true);
  expectState(f.turnState('session-b', cwd), 1, false);
  f.write('session-a', [assistant(2, 'end_turn')]);
  expectState(f.turnState('session-a', cwd), 2, false);
  expectState(f.turnState('session-b', cwd), 1, false);
  f.write('session-b', '');
  assert.equal(f.turnState('session-b', cwd), null);
  expectState(f.turnState('session-a', cwd), 2, false);
  f.write('session-b', [assistant(3, 'tool_use'), assistant(1, 'end_turn')]);
  expectState(f.turnState('session-b', cwd), 3, true);
  expectState(f.turnState('session-a', cwd), 2, false);
});

test('the same session id in different projects cannot share a cache entry', () => {
  const f = fixture({ fileIds: false });
  // With unavailable file IDs, equal-size records and identical timestamps
  // collide under a session-id-only cache. The paths must still isolate them.
  const other = '/offline/other-project';
  f.write('shared-id', [assistant(1, 'tool_use')], cwd, epoch, epoch);
  f.write('shared-id', [assistant(2, 'end_turn')], other, epoch, epoch);
  expectState(f.turnState('shared-id', cwd), 1, true);
  expectState(f.turnState('shared-id', other), 2, false);
  expectState(f.turnState('shared-id', cwd), 1, true);
  assert.equal(f.reads.length, 3);
  f.write('shared-id', '', other);
  assert.equal(f.turnState('shared-id', other), null);
  expectState(f.turnState('shared-id', cwd), 1, true);
});

for (const [name, pathModule, home, project, expected] of [
  ['Windows drive', path.win32, 'C:\\Offline Home', 'C:\\work\\demo.app',
    'C:\\Offline Home\\.claude\\projects\\C--work-demo-app\\shared-id.jsonl'],
  ['Windows UNC', path.win32, '\\\\server\\homes\\offline', '\\\\server\\share\\demo app',
    '\\\\server\\homes\\offline\\.claude\\projects\\--server-share-demo-app\\shared-id.jsonl'],
  ['POSIX', path.posix, '/offline home', '/work/caf\u00e9/demo.app',
    '/offline home/.claude/projects/-work-caf--demo-app/shared-id.jsonl'],
]) {
  test(name + ' transcript paths match the documented directory encoding', () => {
    const f = fixture({ pathModule, home });
    // Literal expectations avoid having the fixture validate its own path derivation.
    assert.equal(f.transcriptPath('shared-id', project), expected);
    f.write('shared-id', [assistant(1, 'end_turn')], project);
    expectState(f.turnState('shared-id', project), 1, false);
    assert.equal(f.reads[0].file, expected);
  });
}

test('truncation and replacement reset ordering for a reused transcript', () => {
  const f = fixture();
  f.write('reset', [assistant(100, 'end_turn'), assistant(101, 'end_turn')]);
  expectState(f.turnState('reset', cwd), 101, false);
  f.write('reset', '');
  assert.equal(f.turnState('reset', cwd), null);
  f.write('reset', [assistant(1, 'tool_use')]);
  expectState(f.turnState('reset', cwd), 1, true);
  // Replacement may grow the file, so size growth alone is not proof of an append.
  f.write('reset', [assistant(0, 'end_turn'), assistant(0, 'tool_use')]);
  expectState(f.turnState('reset', cwd), 0, true);
});

test('a missing transcript clears cached state before same-metadata recreation', () => {
  const f = fixture();
  f.write('recreated', [assistant(9, 'end_turn')], cwd, epoch);
  expectState(f.turnState('recreated', cwd), 9, false);
  f.remove('recreated');
  assert.equal(f.turnState('recreated', cwd), null);
  f.write('recreated', [assistant(1, 'tool_use')], cwd, epoch);
  expectState(f.turnState('recreated', cwd), 1, true);
});

test('unobserved path recreation invalidates cached state even with reused timestamps', () => {
  const f = fixture();
  f.write('replaced', [assistant(9, 'end_turn')], cwd, epoch, epoch);
  expectState(f.turnState('replaced', cwd), 9, false);
  // No poll observes the missing path. All metadata can collide at filesystem
  // resolution; changed tail content must still distinguish the replacement.
  f.remove('replaced');
  f.write('replaced', [assistant(1, 'tool_use')], cwd, epoch, epoch);
  expectState(f.turnState('replaced', cwd), 1, true);
  assert.equal(f.reads.length, 2);
});

test('same-size rewrites with preserved mtime invalidate cached state and cached null', () => {
  const f = fixture();
  f.write('rewrite', [assistant(9, 'end_turn')], cwd, epoch);
  expectState(f.turnState('rewrite', cwd), 9, false);
  f.write('rewrite', [assistant(1, 'tool_use')], cwd, epoch);
  expectState(f.turnState('rewrite', cwd), 1, true);
  const valid = JSON.stringify(assistant(2, 'end_turn')) + '\n';
  f.write('rewrite', valid.replace('{', '!'), cwd, epoch);
  assert.equal(f.turnState('rewrite', cwd), null);
  f.write('rewrite', valid, cwd, epoch);
  expectState(f.turnState('rewrite', cwd), 2, false);
  assert.equal(f.reads.length, 4);
});

for (const [newReason, oldReason, inFlight] of [
  ['tool_use', 'end_turn', true],
  ['end_turn', 'tool_use', false],
]) {
  test('a growing prefix rewrite clears an out-of-tail ' + newReason + ' high-water mark', () => {
    const first = JSON.stringify(assistant(20, newReason)) + '\n';
    const replacement = JSON.stringify(assistant(5, newReason)) + '\n';
    assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
    for (const padding of [
      JSON.stringify({ type: 'progress', padding: 'x'.repeat(200 * 1024) }) + '\n',
      (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(1600),
    ]) {
      const suffix = padding + JSON.stringify(assistant(10, oldReason)) + '\n';
      assert.ok(Buffer.byteLength(suffix) > 64 * 1024);
      for (const fileIds of [true, false]) {
        const f = fixture({ fileIds });
        // Retain identity and timestamps; the prefix edit also preserves offsets.
        f.write('growing-prefix', first + suffix, cwd, epoch, epoch);
        const original = f.turnState('growing-prefix', cwd);
        expectState(original, 20, inFlight);
        assert.equal(f.turnState('growing-prefix', cwd), original);
        const late = JSON.stringify(assistant(7, newReason)) + '\n';
        const rewritten = replacement + suffix + late;
        const cold = fixture({ fileIds });
        cold.write('growing-prefix', rewritten, cwd, epoch, epoch);
        expectState(cold.turnState('growing-prefix', cwd), 10, !inFlight);
        f.write('growing-prefix', rewritten, cwd, epoch, epoch);
        const state = f.turnState('growing-prefix', cwd);
        expectState(state, 10, !inFlight);
        assert.equal(state.writtenAt, epoch);
        assert.equal(f.turnState('growing-prefix', cwd), state);
        // A real append must retain the replacement's ordering, then advance.
        f.write('growing-prefix', rewritten + late, cwd, epoch, epoch);
        expectState(f.turnState('growing-prefix', cwd), 10, !inFlight);
        f.write('growing-prefix', rewritten + late
          + JSON.stringify(assistant(15, newReason)) + '\n', cwd, epoch, epoch);
        expectState(f.turnState('growing-prefix', cwd), 15, inFlight);
      }
    }
  });

  test('a same-size prefix rewrite clears an out-of-tail ' + newReason + ' high-water mark', () => {
    const f = fixture();
    const first = JSON.stringify(assistant(20, newReason)) + '\n';
    const replacement = JSON.stringify(assistant(5, newReason)) + '\n';
    const suffix = (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
      + JSON.stringify(assistant(10, oldReason)) + '\n';
    assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
    assert.ok(Buffer.byteLength(suffix) > 64 * 1024);
    f.write('prefix-rewrite', first + suffix);
    const original = f.turnState('prefix-rewrite', cwd);
    expectState(original, 20, inFlight);
    assert.equal(f.turnState('prefix-rewrite', cwd), original);
    const reads = f.reads.length;
    // The prefix and mtime change; file identity, size and tail match.
    const writtenAt = f.write('prefix-rewrite', replacement + suffix);
    const rewritten = f.turnState('prefix-rewrite', cwd);
    expectState(rewritten, 10, !inFlight);
    assert.equal(rewritten.writtenAt, writtenAt);
    assert.notEqual(writtenAt, original.writtenAt);
    assert.ok(f.reads.slice(reads).some(read => read.position === 0));
    assert.equal(f.turnState('prefix-rewrite', cwd), rewritten);
    // Subsequent late appends must compare against the replacement history.
    const late = replacement + suffix + JSON.stringify(assistant(7, newReason)) + '\n';
    f.write('prefix-rewrite', late);
    expectState(f.turnState('prefix-rewrite', cwd), 10, !inFlight);
    f.write('prefix-rewrite', late + JSON.stringify(assistant(15, newReason)) + '\n');
    expectState(f.turnState('prefix-rewrite', cwd), 15, inFlight);
  });

  test('a same-size prefix rewrite with preserved metadata clears a cached ' + newReason + ' turn', () => {
    const first = JSON.stringify(assistant(20, newReason)) + '\n';
    const replacement = JSON.stringify(assistant(5, newReason)) + '\n';
    assert.equal(Buffer.byteLength(first), Buffer.byteLength(replacement));
    for (const padding of [
      JSON.stringify({ type: 'progress', padding: 'x'.repeat(200 * 1024) }) + '\n',
      (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800),
    ]) {
      const suffix = padding + JSON.stringify(assistant(10, oldReason)) + '\n';
      assert.ok(Buffer.byteLength(suffix) > 64 * 1024);
      for (const fileIds of [true, false]) {
        const f = fixture({ fileIds });
        f.write('preserved-prefix', first + suffix, cwd, epoch, epoch);
        const original = f.turnState('preserved-prefix', cwd);
        expectState(original, 20, inFlight);
        assert.equal(f.turnState('preserved-prefix', cwd), original);

        const cold = fixture({ fileIds });
        cold.write('preserved-prefix', replacement + suffix, cwd, epoch, epoch);
        const authoritative = cold.turnState('preserved-prefix', cwd);
        expectState(authoritative, 10, !inFlight);
        // Preserve identity, byte length, mtime, ctime and the entire old tail.
        f.write('preserved-prefix', replacement + suffix, cwd, epoch, epoch);
        const reads = f.reads.length;
        const rewritten = f.turnState('preserved-prefix', cwd);
        expectState(rewritten, 10, !inFlight);
        assert.deepEqual({ ...rewritten }, { ...authoritative });
        assert.ok(f.reads.slice(reads).some(read => read.position === 0));
        assert.equal(f.turnState('preserved-prefix', cwd), rewritten);
        expectState(original, 20, inFlight);
      }
    }
  });
}

test('identical or unavailable file identity metadata cannot hide changed tail content', () => {
  for (const statOverrides of [
    { dev: 0, ino: 0, ctimeMs: epoch },
    { dev: undefined, ino: undefined, ctimeMs: undefined },
    { dev: 1, ino: 1, ctimeMs: epoch },
  ]) {
    const f = fixture({ statOverrides });
    f.write('metadata', [assistant(9, 'end_turn')], cwd, epoch, epoch);
    expectState(f.turnState('metadata', cwd), 9, false);
    // Size and every metadata field are identical, even across replacement.
    f.write('metadata', [assistant(1, 'tool_use')], cwd, epoch, epoch);
    expectState(f.turnState('metadata', cwd), 1, true);
    f.remove('metadata');
    f.write('metadata', [assistant(2, 'end_turn')], cwd, epoch, epoch);
    expectState(f.turnState('metadata', cwd), 2, false);
    const valid = JSON.stringify(assistant(3, 'tool_use')) + '\n';
    f.write('metadata', valid.replace('{', '!'), cwd, epoch, epoch);
    assert.equal(f.turnState('metadata', cwd), null);
    f.write('metadata', valid, cwd, epoch, epoch);
    expectState(f.turnState('metadata', cwd), 3, true);
    assert.equal(f.reads.length, 5);
  }
});

test('an unreadable unchanged tail cannot return a previously cached turn', () => {
  for (const preciseTimes of [false, true]) {
    const f = fixture({ preciseTimes });
    f.write('cached-read-error', [assistant(1, 'end_turn')]);
    expectState(f.turnState('cached-read-error', cwd), 1, false);
    f.failNextRead();
    assert.equal(f.turnState('cached-read-error', cwd), null);
    expectState(f.turnState('cached-read-error', cwd), 1, false);
    assert.equal(f.reads.length, 3);
  }
});

test('transient read failures return unknown and retry without a metadata change', () => {
  const f = fixture();
  f.write('retry', [assistant(1, 'end_turn')]);
  f.failNextRead();
  assert.equal(f.turnState('retry', cwd), null);
  expectState(f.turnState('retry', cwd), 1, false);
  assert.equal(f.reads.length, 2);
});

test('a partial last line is ignored until complete, including interruption records', () => {
  const f = fixture();
  for (const record of [assistant(2, 'tool_use'), interruption(2)]) {
    const prefix = JSON.stringify(assistant(1, 'end_turn')) + '\n';
    const line = JSON.stringify(record);
    f.write('partial', prefix + line.slice(0, -1));
    expectState(f.turnState('partial', cwd), 1, false);
    // A valid final JSON record does not require a trailing newline.
    f.write('partial', prefix + line);
    expectState(f.turnState('partial', cwd), 2, record.type === 'assistant', record.type === 'user');
  }
});

test('append scans restore the state before a formerly valid unterminated record', () => {
  const f = fixture();
  for (const record of [
    { ...assistant(1, 'tool_use'), timestamp: undefined },
    { ...interruption(1), timestamp: undefined },
  ]) {
    const text = JSON.stringify(assistant(90, 'end_turn')) + '\n' + JSON.stringify(record);
    f.write('unterminated', text);
    expectState(f.turnState('unterminated', cwd), null, record.type === 'assistant', record.type === 'user');
    // Appending to a valid JSON value can make that entire record invalid.
    f.write('unterminated', text + '!\n' + JSON.stringify(assistant(10, 'tool_use')) + '\n');
    expectState(f.turnState('unterminated', cwd), 90, false);
    // Completing its line instead must preserve the undated ordering boundary.
    f.write('unterminated', text);
    f.turnState('unterminated', cwd);
    f.write('unterminated', text + '\n' + JSON.stringify(assistant(10, 'tool_use')) + '\n');
    expectState(f.turnState('unterminated', cwd), 10, true);
  }
});

for (const [newReason, oldReason, inFlight] of [
  ['tool_use', 'end_turn', true],
  ['end_turn', 'tool_use', false],
]) {
  test('non-turn gaps cannot hide a newer ' + newReason + ' event on a cold read or append', () => {
    const progress = padding => JSON.stringify({ type: 'progress', padding }) + '\n';
    for (const gap of [
      progress('x'.repeat(200 * 1024)),
      progress('x'.repeat(100)).repeat(800),
    ]) {
      assert.ok(Buffer.byteLength(gap) > 64 * 1024);
      for (const cached of [false, true]) {
        const f = fixture();
        let text = (cached ? progress('p'.repeat(100)).repeat(1600) : '')
          + JSON.stringify(assistant(5, oldReason)) + '\n';
        if (cached) {
          f.write('gap', text);
          expectState(f.turnState('gap', cwd), 5, !inFlight);
        }
        // The newer event has never been observed, even in the cached case.
        text += JSON.stringify(assistant(20, newReason)) + '\n' + gap
          + JSON.stringify(assistant(10, oldReason)) + '\n';
        const reads = f.reads.length;
        const writtenAt = f.write('gap', text);
        const state = f.turnState('gap', cwd);
        expectState(state, 20, inFlight);
        assert.equal(state.writtenAt, writtenAt);
        assert.ok(f.reads.every(read => read.length <= 64 * 1024));
        // Growth must rebuild from the current prefix, which may have changed.
        assert.ok(f.reads.slice(reads).some(read => read.position === 0));
        assert.equal(f.turnState('gap', cwd), state);
        text += JSON.stringify(assistant(30, oldReason)) + '\n';
        f.write('gap', text);
        expectState(f.turnState('gap', cwd), 30, !inFlight);
      }
    }
  });

  test('an oversized boundary record keeps its newer ' + newReason + ' state on a cold read', () => {
    for (const padding of ['x'.repeat(70 * 1024), '\u00e9'.repeat(100 * 1024)]) {
      // Include earlier bookkeeping so a cold read must recover history beyond
      // the oversized boundary record as well as preserve its UTF-8 bytes.
      for (const prefix of ['', JSON.stringify({ type: 'progress', padding: 'p'.repeat(70 * 1024) }) + '\r\n']) {
        const f = fixture();
        const text = prefix + '  ' + JSON.stringify(assistant(20, newReason, { padding }))
          + '\r\n' + JSON.stringify(assistant(10, oldReason)) + '\r\n';
        f.write('tail', text);
        const state = f.turnState('tail', cwd);
        expectState(state, 20, inFlight);
        assert.equal(f.reads[0].length, 64 * 1024);
        assert.equal(f.reads[0].position, 0);
        assert.ok(f.reads.every(read => read.length <= 64 * 1024));
        assert.ok(f.reads.some(read => read.position === 0));
        assert.equal(f.turnState('tail', cwd), state);
      }
    }
  });

  test('an oversized ' + newReason + ' record appended between polls defeats a later older event', () => {
    const f = fixture();
    let text = JSON.stringify(assistant(5, oldReason)) + '\n';
    f.write('tail-append', text);
    expectState(f.turnState('tail-append', cwd), 5, !inFlight);
    text += JSON.stringify(assistant(20, newReason, { padding: 'x'.repeat(200 * 1024) }))
      + '\n' + JSON.stringify(assistant(10, oldReason)) + '\n';
    const writtenAt = f.write('tail-append', text);
    const state = f.turnState('tail-append', cwd);
    expectState(state, 20, inFlight);
    assert.equal(state.writtenAt, writtenAt);
    text += JSON.stringify(assistant(30, oldReason)) + '\n';
    f.write('tail-append', text);
    expectState(f.turnState('tail-append', cwd), 30, !inFlight);
  });
}

test('an unobserved undated boundary beyond the tail resets cached timestamp ordering', () => {
  for (const cached of [false, true]) {
    const f = fixture();
    let text = JSON.stringify(assistant(90, 'end_turn')) + '\n';
    if (cached) {
      f.write('gap-boundary', text);
      expectState(f.turnState('gap-boundary', cwd), 90, false);
    }
    text += JSON.stringify({ ...interruption(1), timestamp: undefined }) + '\n'
      + JSON.stringify(assistant(20, 'tool_use')) + '\n'
      + (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
      + JSON.stringify(assistant(10, 'end_turn')) + '\n';
    f.write('gap-boundary', text);
    expectState(f.turnState('gap-boundary', cwd), 20, true);
  }
});

test('failed history recovery returns unknown and retries cold without retaining an older turn', () => {
  for (const cached of [false, true]) {
    const f = fixture();
    let text = JSON.stringify(assistant(5, 'end_turn')) + '\n';
    if (cached) {
      f.write('history-read-error', text);
      expectState(f.turnState('history-read-error', cwd), 5, false);
    }
    text += JSON.stringify(assistant(20, 'tool_use')) + '\n'
      + (JSON.stringify({ type: 'progress', padding: 'x'.repeat(100) }) + '\n').repeat(800)
      + JSON.stringify(assistant(10, 'end_turn')) + '\n';
    f.write('history-read-error', text);
    // The first chunk succeeds; reading the remaining history fails.
    f.failNextRead(1);
    assert.equal(f.turnState('history-read-error', cwd), null);
    expectState(f.turnState('history-read-error', cwd), 20, true);
  }
});

test('a failed history validation clears cached state and retries unchanged bytes', () => {
  const f = fixture();
  const text = JSON.stringify(assistant(20, 'tool_use', { padding: 'x'.repeat(200 * 1024) }))
    + '\n' + JSON.stringify(assistant(10, 'end_turn')) + '\n';
  f.write('boundary-read-error', text);
  expectState(f.turnState('boundary-read-error', cwd), 20, true);
  f.failNextRead(1); // the first history chunk succeeds; the next chunk fails
  assert.equal(f.turnState('boundary-read-error', cwd), null);
  expectState(f.turnState('boundary-read-error', cwd), 20, true);
});

test('missing identity, missing files and non-turn records return unknown', () => {
  const f = fixture();
  assert.equal(f.transcriptPath('', cwd), null);
  assert.equal(f.transcriptPath('missing', ''), null);
  assert.equal(f.turnState('', cwd), null);
  assert.equal(f.turnState('missing', ''), null);
  assert.equal(f.turnState('missing', cwd), null);
  f.write('unknown', [{ type: 'progress' }, assistant(1, 'end_turn', { isSidechain: true })]);
  assert.equal(f.turnState('unknown', cwd), null);
});
