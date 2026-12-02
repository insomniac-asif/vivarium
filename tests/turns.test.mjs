import assert from 'node:assert/strict';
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
function fixture({ pathModule = path, home = '/offline-home', fileIds = true, statOverrides = {}, mapClass = Map } = {}) {
  const files = new Map();
  const reads = [];
  let clock = epoch;
  let inode = 0;
  let failRead = null;
  const fileAt = file => {
    if (!files.has(file)) throw new Error('missing offline transcript');
    return files.get(file);
  };
  const fs = {
    statSync(file) {
      const { bytes, mtimeMs, ctimeMs, ino } = fileAt(file);
      return { size: bytes.length, mtimeMs, ctimeMs, ino: fileIds ? ino : 0, dev: fileIds ? 1 : 0, ...statOverrides };
    },
    openSync(file) { fileAt(file); return file; },
    readSync(file, buffer, offset, length, position) {
      reads.push({ file, length, position });
      if (failRead !== null && failRead-- === 0) {
        failRead = null;
        throw new Error('offline read failure');
      }
      return fileAt(file).bytes.copy(buffer, offset, position, position + length);
    },
    closeSync() {},
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, Buffer, Map: mapClass,
    require(name) {
      if (name === 'fs') return fs;
      if (name === 'path') return pathModule;
      if (name === 'os') return { homedir: () => home };
      throw new Error('unexpected dependency: ' + name);
    },
  }, { filename: 'overlay/turns.js' });
  const { turnState, transcriptPath } = module.exports;
  return {
    turnState, transcriptPath, reads,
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
    failNextRead(after = 0) { failRead = after; },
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

test('normal turn progression and unchanged polls reuse parsed state after reading the tail', () => {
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

test('inactive transcript churn retains at most 128 sessions and 8 MiB of tail buffers', t => {
  let cache;
  class ObservedMap extends Map {
    constructor() { super(); cache = this; }
  }
  const f = fixture({ mapClass: ObservedMap });
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(64 * 1024) }) + '\n';
  let peakEntries = 0;
  for (let i = 0; i < 1000; i++) {
    const sessionId = 'inactive-' + i;
    // Unknown turns consume the same cache budget as recognized turns.
    f.write(sessionId, padding + (i % 2 ? JSON.stringify(assistant(1, 'end_turn')) + '\n' : ''));
    const state = f.turnState(sessionId, cwd);
    if (i % 2) expectState(state, 1, false);
    else assert.equal(state, null);
    // The transcript disappears without another poll, as for inactive sessions.
    f.remove(sessionId);
    peakEntries = Math.max(peakEntries, cache.size);
  }
  const retainedBytes = [...cache.values()].reduce((bytes, entry) => bytes + entry.tail.byteLength, 0);
  t.diagnostic(`1000 sessions: peak ${peakEntries} cached entries; ${retainedBytes} retained tail bytes`);
  assert.ok(peakEntries <= 128, `retained ${peakEntries} entries; limit is 128`);
  assert.ok(retainedBytes <= 8 * 1024 * 1024, `retained ${retainedBytes} tail bytes; limit is 8 MiB`);
  assert.equal(cache.has(f.transcriptPath('inactive-0', cwd)), false);
  assert.equal(cache.has(f.transcriptPath('inactive-999', cwd)), true);
});

test('unchanged active polls retain ordering while evicted sessions are read cold and remain isolated', () => {
  const f = fixture();
  f.write('inactive', [assistant(1, 'end_turn')]);
  const inactive = f.turnState('inactive', cwd);
  expectState(inactive, 1, false);
  let text = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  f.write('active', text);
  expectState(f.turnState('active', cwd), 20, true);
  text += JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n'
    + JSON.stringify(assistant(10, 'end_turn')) + '\n';
  f.write('active', text);
  const active = f.turnState('active', cwd);
  expectState(active, 20, true);
  for (let i = 0; i < 256; i++) {
    const sessionId = 'churn-' + i;
    f.write(sessionId, [assistant(1, 'end_turn')]);
    expectState(f.turnState(sessionId, cwd), 1, false);
    // An unchanged poll must refresh recency and preserve the out-of-tail turn.
    assert.equal(f.turnState('active', cwd), active);
  }
  const reads = f.reads.length;
  const resumed = f.turnState('inactive', cwd);
  expectState(resumed, 1, false);
  assert.notEqual(resumed, inactive);
  assert.equal(f.reads.length, reads + 1);
  f.write('inactive', [assistant(2, 'tool_use')]);
  expectState(f.turnState('inactive', cwd), 2, true);
  assert.equal(f.turnState('active', cwd), active);
});

for (const [reason, lateReason, inFlight] of [
  ['tool_use', 'end_turn', true],
  ['end_turn', 'tool_use', false],
]) {
  for (const appended of [false, true]) {
    test(`evicted ${reason} ordering survives ${appended ? 'appended' : 'unchanged'} transcript resumption`, () => {
      let cache;
      class ObservedMap extends Map {
        constructor() { super(); cache = this; }
      }
      const f = fixture({ mapClass: ObservedMap });
      let text = JSON.stringify(assistant(20, reason)) + '\n';
      f.write('victim', text);
      expectState(f.turnState('victim', cwd), 20, inFlight);
      text += JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n'
        + JSON.stringify(assistant(10, lateReason)) + '\n';
      f.write('victim', text);
      expectState(f.turnState('victim', cwd), 20, inFlight);
      for (let i = 0; i < 128; i++) {
        const session = 'eviction-' + i;
        f.write(session, [assistant(1, 'end_turn')]);
        expectState(f.turnState(session, cwd), 1, false);
      }
      assert.equal(cache.has(f.transcriptPath('victim', cwd)), false);
      if (appended) {
        text += JSON.stringify(assistant(11, lateReason)) + '\n';
        f.write('victim', text);
      }
      const reads = f.reads.length;
      expectState(f.turnState('victim', cwd), 20, inFlight);
      assert.ok(f.reads.slice(reads).every(read => read.length <= 64 * 1024));
      assert.equal(cache.size, 128);
      f.write('victim', text + JSON.stringify(assistant(30, lateReason)) + '\n');
      expectState(f.turnState('victim', cwd), 30, !inFlight);
    });
  }
}

test('cold replay carries JSON and UTF-8 bytes across chunks and ignores large non-turn records', () => {
  const f = fixture();
  const empty = JSON.stringify({ type: 'progress', padding: '' }) + '\n';
  const prefix = JSON.stringify({ type: 'progress',
    padding: 'x'.repeat(64 * 1024 - 1 - Buffer.byteLength(empty)) }) + '\n';
  assert.equal(Buffer.byteLength(prefix), 64 * 1024 - 1);
  // The UTF-8 BOM straddles the first read boundary. Decoding chunks separately
  // would corrupt it, preventing trim() from recognizing the assistant JSON.
  const text = prefix + '\ufeff' + JSON.stringify(assistant(20, 'tool_use')) + '\r\n'
    + JSON.stringify({ type: 'progress', padding: 'x'.repeat(140 * 1024) }) + '\n'
    + JSON.stringify(assistant(10, 'end_turn'));
  f.write('chunked', text);
  const state = f.turnState('chunked', cwd);
  expectState(state, 20, true);
  assert.ok(f.reads.length >= 4);
  assert.ok(f.reads.every(read => read.length <= 64 * 1024));
  assert.equal(f.reads.reduce((bytes, read) => bytes + read.length, 0), Buffer.byteLength(text));
  assert.equal(f.turnState('chunked', cwd), state);
});

test('cold replay honors undated boundaries and equal timestamps across chunks', () => {
  const f = fixture();
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  const text = JSON.stringify(assistant(90, 'tool_use')) + '\n' + padding
    + JSON.stringify({ ...interruption(1), timestamp: undefined }) + '\n'
    + JSON.stringify(assistant(4, 'tool_use')) + '\n' + padding
    + JSON.stringify(assistant(4, 'end_turn')) + '\n'
    + JSON.stringify(assistant(3, 'tool_use')) + '\n';
  f.write('cold-boundary', text);
  expectState(f.turnState('cold-boundary', cwd), 4, false);
  f.write('cold-boundary', text + JSON.stringify(assistant(4, 'tool_use')) + '\n');
  expectState(f.turnState('cold-boundary', cwd), 4, true);
});

for (const [reason, previousReason, inFlight] of [
  ['tool_use', 'end_turn', true],
  ['end_turn', 'tool_use', false],
]) {
  test(`a large verified append replays an out-of-tail ${reason} turn`, () => {
    const f = fixture();
    let text = JSON.stringify(assistant(1, previousReason)) + '\n';
    f.write('append-gap', text);
    expectState(f.turnState('append-gap', cwd), 1, !inFlight);
    text += JSON.stringify(assistant(2, reason)) + '\n'
      + JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
    const reads = f.reads.length;
    const writtenAt = f.write('append-gap', text);
    const warm = f.turnState('append-gap', cwd);
    const cold = fixture();
    cold.write('append-gap', text, cwd, writtenAt);
    expectState(cold.turnState('append-gap', cwd), 2, inFlight);
    expectState(warm, 2, inFlight);
    assert.deepEqual({ ...warm }, { ...cold.turnState('append-gap', cwd) });
    assert.ok(f.reads.slice(reads).every(read => read.length <= 64 * 1024));
    assert.equal(f.turnState('append-gap', cwd), warm);
  });

  test(`replacement replays an out-of-tail ${reason} turn with reused timestamps`, () => {
    const f = fixture();
    f.write('replacement-gap', [assistant(99, previousReason)], cwd, epoch, epoch);
    expectState(f.turnState('replacement-gap', cwd), 99, !inFlight);
    f.remove('replacement-gap');
    const text = JSON.stringify(assistant(1, reason)) + '\n'
      + JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
    f.write('replacement-gap', text, cwd, epoch, epoch);
    const reads = f.reads.length;
    const warm = f.turnState('replacement-gap', cwd);
    const cold = fixture();
    cold.write('replacement-gap', text, cwd, epoch, epoch);
    expectState(cold.turnState('replacement-gap', cwd), 1, inFlight);
    expectState(warm, 1, inFlight);
    assert.deepEqual({ ...warm }, { ...cold.turnState('replacement-gap', cwd) });
    assert.ok(f.reads.slice(reads).every(read => read.length <= 64 * 1024));
  });
}

test('a small append completes a turn that begins before the final tail', () => {
  const f = fixture();
  const first = JSON.stringify(assistant(1, 'end_turn')) + '\n';
  const line = JSON.stringify(assistant(2, 'tool_use', { padding: 'x'.repeat(60 * 1024) }));
  const partial = first + line.slice(0, -1);
  f.write('partial-gap', partial);
  expectState(f.turnState('partial-gap', cwd), 1, false);
  const text = first + line + '\n'
    + JSON.stringify({ type: 'progress', padding: 'x'.repeat(10 * 1024) }) + '\n';
  assert.ok(Buffer.byteLength(text) - Buffer.byteLength(partial) < 64 * 1024);
  f.write('partial-gap', text);
  expectState(f.turnState('partial-gap', cwd), 2, true);
  assert.ok(f.reads.every(read => read.length <= 64 * 1024));
});

test('a failed append history read clears the cache and retries cold', () => {
  let cache;
  class ObservedMap extends Map {
    constructor() { super(); cache = this; }
  }
  const f = fixture({ mapClass: ObservedMap });
  const first = JSON.stringify(assistant(1, 'end_turn')) + '\n';
  f.write('append-failure', first);
  expectState(f.turnState('append-failure', cwd), 1, false);
  const text = first + JSON.stringify(assistant(2, 'tool_use')) + '\n'
    + JSON.stringify({ type: 'progress', padding: 'x'.repeat(140 * 1024) }) + '\n';
  f.write('append-failure', text);
  f.failNextRead(2); // final tail and append verification succeed; history fails
  assert.equal(f.turnState('append-failure', cwd), null);
  assert.equal(cache.size, 0);
  expectState(f.turnState('append-failure', cwd), 2, true);
  assert.equal(cache.size, 1);
});

test('a failed cold history read returns unknown and retries without retaining a partial turn', () => {
  let cache;
  class ObservedMap extends Map {
    constructor() { super(); cache = this; }
  }
  const f = fixture({ mapClass: ObservedMap });
  const text = JSON.stringify(assistant(20, 'tool_use')) + '\n'
    + JSON.stringify({ type: 'progress', padding: 'x'.repeat(140 * 1024) }) + '\n'
    + JSON.stringify(assistant(10, 'end_turn')) + '\n';
  f.write('cold-failure', text);
  f.failNextRead(2); // tail and first history chunk succeed; second chunk fails
  assert.equal(f.turnState('cold-failure', cwd), null);
  assert.equal(cache.size, 0);
  expectState(f.turnState('cold-failure', cwd), 20, true);
  assert.equal(cache.size, 1);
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

test('late events cannot regress an observed turn after it leaves the bounded tail', () => {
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
    assert.ok(f.reads.slice(reads).reduce((bytes, read) => bytes + read.length, 0) <= 128 * 1024);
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
  f.write('retained-b', late + padding.replaceAll('x', 'y') + late + late, cwd, epoch, epoch);
  expectState(f.turnState('retained-b', cwd), 1, true);
  expectState(f.turnState('retained-a', cwd), 20, true);
  f.write('retained-a', late);
  expectState(f.turnState('retained-a', cwd), 1, true);
});

test('a new file identity reconstructs matching history before a late event', () => {
  const f = fixture();
  const first = JSON.stringify(assistant(20, 'tool_use')) + '\n';
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  f.write('retained-replacement', first, cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 20, true);
  f.write('retained-replacement', first + padding, cwd, epoch, epoch);
  expectState(f.turnState('retained-replacement', cwd), 20, true);
  f.remove('retained-replacement');
  f.write('retained-replacement', first + padding + JSON.stringify(assistant(1, 'end_turn')) + '\n', cwd, epoch, epoch);
  // The replacement's own history, like a cold poll, still orders 20 after 1.
  expectState(f.turnState('retained-replacement', cwd), 20, true);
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

for (const [previousReason, reason, inFlight] of [
  ['tool_use', 'end_turn', false],
  ['end_turn', 'tool_use', true],
]) {
  test(`growing prefix rewrites reset an out-of-tail ${previousReason} turn despite a matching old tail`, t => {
    const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
    const original = JSON.stringify(assistant(20, previousReason)) + '\n' + padding;
    const appended = JSON.stringify(assistant(2, reason)) + '\n';
    const rewritten = JSON.stringify(assistant(1, reason)) + '\n' + padding + appended;
    const originalBytes = Buffer.byteLength(original);
    assert.equal(originalBytes, 71810);
    assert.equal(Buffer.byteLength(rewritten), 71907);
    // Truncate-and-regrow preserves the entire cached suffix at its old offset.
    assert.deepEqual(Buffer.from(rewritten).subarray(originalBytes - 64 * 1024, originalBytes),
      Buffer.from(original).subarray(-64 * 1024));
    for (const fileIds of [true, false]) {
      const f = fixture({ fileIds });
      for (const session of ['append-control', 'growing-rewrite']) {
        f.write(session, original, cwd, epoch, epoch);
        expectState(f.turnState(session, cwd), 20, !inFlight);
      }
      // A real append must still ignore a late event, with or without file IDs.
      f.write('append-control', original + appended, cwd, epoch + 1, epoch + 1);
      expectState(f.turnState('append-control', cwd), 20, !inFlight);
      // write() preserves the inode while replacing bytes before the old tail.
      const writtenAt = f.write('growing-rewrite', rewritten, cwd, epoch + 1, epoch + 1);
      const reads = f.reads.length;
      const warm = f.turnState('growing-rewrite', cwd);
      const cold = fixture({ fileIds });
      cold.write('growing-rewrite', rewritten, cwd, writtenAt, epoch + 1);
      const expected = cold.turnState('growing-rewrite', cwd);
      expectState(expected, 2, inFlight);
      expectState(warm, 2, inFlight);
      assert.deepEqual({ ...warm }, { ...expected });
      assert.equal(warm.writtenAt, writtenAt);
      assert.ok(f.reads.slice(reads).every(read => read.length <= 64 * 1024));
      assert.equal(f.turnState('growing-rewrite', cwd), warm);
      expectState(f.turnState('append-control', cwd), 20, !inFlight);
    }
    t.diagnostic('71810 -> 71907 bytes; warm/cold parity and append controls with and without file IDs');
  });

  test(`same-size prefix rewrites replay an out-of-tail ${reason} turn when mtime changes`, () => {
    const f = fixture();
    const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
    const original = JSON.stringify(assistant(20, previousReason)) + '\n' + padding;
    const rewritten = JSON.stringify(assistant(1, reason)) + '\n' + padding;
    assert.equal(Buffer.byteLength(original), Buffer.byteLength(rewritten));
    assert.deepEqual(Buffer.from(original).subarray(-64 * 1024), Buffer.from(rewritten).subarray(-64 * 1024));
    f.write('prefix-rewrite', original, cwd, epoch, epoch);
    expectState(f.turnState('prefix-rewrite', cwd), 20, !inFlight);
    // write() preserves the inode; only an out-of-tail record and mtime change.
    const writtenAt = f.write('prefix-rewrite', rewritten, cwd, epoch + 1, epoch + 1);
    const reads = f.reads.length;
    const warm = f.turnState('prefix-rewrite', cwd);
    const cold = fixture();
    cold.write('prefix-rewrite', rewritten, cwd, writtenAt, epoch + 1);
    const expected = cold.turnState('prefix-rewrite', cwd);
    expectState(expected, 1, inFlight);
    expectState(warm, 1, inFlight);
    assert.deepEqual({ ...warm }, { ...expected });
    assert.equal(warm.writtenAt, writtenAt);
    const replayReads = f.reads.slice(reads);
    assert.ok(replayReads.every(read => read.length <= 64 * 1024));
    assert.equal(replayReads.reduce((bytes, read) => bytes + read.length, 0), Buffer.byteLength(rewritten));
    assert.equal(f.turnState('prefix-rewrite', cwd), warm);
    assert.equal(f.reads.length, reads + replayReads.length + 1);
  });
}

test('same-size prefix rewrites invalidate cached null and turn state when mtime changes', () => {
  const f = fixture();
  const valid = JSON.stringify(assistant(1, 'end_turn')) + '\n'
    + JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  const invalid = valid.replace('{', '!');
  assert.equal(Buffer.byteLength(valid), Buffer.byteLength(invalid));
  assert.deepEqual(Buffer.from(valid).subarray(-64 * 1024), Buffer.from(invalid).subarray(-64 * 1024));
  f.write('null-prefix-rewrite', invalid, cwd, epoch, epoch);
  assert.equal(f.turnState('null-prefix-rewrite', cwd), null);
  f.write('null-prefix-rewrite', valid, cwd, epoch + 1, epoch + 1);
  const state = f.turnState('null-prefix-rewrite', cwd);
  expectState(state, 1, false);
  assert.equal(state.writtenAt, epoch + 1);
  f.write('null-prefix-rewrite', invalid, cwd, epoch + 2, epoch + 2);
  assert.equal(f.turnState('null-prefix-rewrite', cwd), null);
});

test('ctime-only prefix rewrites invalidate cached turns and cached null despite unchanged mtime and tail', t => {
  const padding = JSON.stringify({ type: 'progress', padding: 'x'.repeat(70 * 1024) }) + '\n';
  let cases = 0;
  for (const fileIds of [true, false]) {
    for (const [before, after, seconds, inFlight] of [
      [assistant(20, 'tool_use'), assistant(1, 'end_turn'), 1, false],
      [assistant(20, 'end_turn'), assistant(1, 'tool_use'), 1, true],
      [assistant(20, 'end_turn'), null, null, null],
      [null, assistant(1, 'end_turn'), 1, false],
    ]) {
      const f = fixture({ fileIds });
      const record = JSON.stringify(before || after) + '\n';
      const invalid = record.replace('{', '!');
      const original = (before ? JSON.stringify(before) + '\n' : invalid) + padding;
      const rewritten = (after ? JSON.stringify(after) + '\n' : invalid) + padding;
      assert.equal(Buffer.byteLength(original), Buffer.byteLength(rewritten));
      assert.deepEqual(Buffer.from(original).subarray(-64 * 1024), Buffer.from(rewritten).subarray(-64 * 1024));
      f.write('ctime-rewrite', original, cwd, epoch, epoch);
      const previous = f.turnState('ctime-rewrite', cwd);
      if (before) expectState(previous, 20, before.message.stop_reason === 'tool_use');
      else assert.equal(previous, null);
      assert.equal(f.turnState('ctime-rewrite', cwd), previous);

      const reads = f.reads.length;
      f.write('ctime-rewrite', rewritten, cwd, epoch, epoch + 1);
      const warm = f.turnState('ctime-rewrite', cwd);
      const cold = fixture({ fileIds });
      cold.write('ctime-rewrite', rewritten, cwd, epoch, epoch + 1);
      const expected = cold.turnState('ctime-rewrite', cwd);
      if (after) {
        expectState(warm, seconds, inFlight);
        assert.equal(warm.writtenAt, epoch);
        assert.deepEqual({ ...warm }, { ...expected });
      } else {
        assert.equal(warm, null);
        assert.equal(expected, null);
      }
      const replayReads = f.reads.slice(reads);
      assert.ok(replayReads.every(read => read.length <= 64 * 1024));
      assert.equal(replayReads.reduce((bytes, read) => bytes + read.length, 0), Buffer.byteLength(rewritten));
      assert.equal(f.turnState('ctime-rewrite', cwd), warm);
      assert.equal(f.reads.length, reads + replayReads.length + 1);
      cases++;
    }
  }
  t.diagnostic(`${cases} ctime-only rewrites: warm/cold parity, unchanged polls, cached null, and absent file IDs`);
});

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
  const f = fixture();
  f.write('cached-read-error', [assistant(1, 'end_turn')]);
  expectState(f.turnState('cached-read-error', cwd), 1, false);
  f.failNextRead();
  assert.equal(f.turnState('cached-read-error', cwd), null);
  expectState(f.turnState('cached-read-error', cwd), 1, false);
  assert.equal(f.reads.length, 3);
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
  for (const record of [assistant(2, 'tool_use'), interruption(2),
    assistant(2, 'end_turn', { message: { content: 'x'.repeat(140 * 1024), stop_reason: 'end_turn' } }),
    { ...interruption(2), padding: 'x'.repeat(140 * 1024) },
  ]) {
    const prefix = JSON.stringify(assistant(1, 'end_turn')) + '\n';
    const line = JSON.stringify(record);
    f.write('partial', prefix + line.slice(0, -1));
    expectState(f.turnState('partial', cwd), 1, false);
    // A valid final JSON record does not require a trailing newline.
    f.write('partial', prefix + line);
    expectState(f.turnState('partial', cwd), 2,
      record.type === 'assistant' && record.message.stop_reason === 'tool_use', record.type === 'user');
  }
});

test('a complete 71815-byte latest assistant ends the turn on cold scans and verified appends', t => {
  const latest = assistant(2, 'end_turn', { message: { content: '', stop_reason: 'end_turn' } });
  latest.message.content = 'x'.repeat(71815 - Buffer.byteLength(JSON.stringify(latest)));
  const line = JSON.stringify(latest);
  assert.equal(Buffer.byteLength(line), 71815);
  let cases = 0;
  for (const appended of [false, true]) {
    for (const ending of ['\n', '']) {
      const f = fixture();
      const first = JSON.stringify(assistant(1, 'tool_use')) + '\n';
      if (appended) {
        f.write('reported-large-turn', first);
        expectState(f.turnState('reported-large-turn', cwd), 1, true);
      }
      f.write('reported-large-turn', first + line + ending);
      const state = f.turnState('reported-large-turn', cwd);
      expectState(state, 2, false);
      assert.ok(f.reads.every(read => read.length <= 64 * 1024));
      assert.equal(f.turnState('reported-large-turn', cwd), state);
      cases++;
    }
  }
  t.diagnostic(`${cases} cases: 71815-byte completion supersedes the older in-flight state`);
});

for (const appended of [false, true]) {
  test(`${appended ? 'verified appends' : 'cold scans'} retain large latest turn events with bounded reads`, t => {
    const f = fixture();
    const first = JSON.stringify(assistant(1, 'tool_use')) + '\n';
    let cases = 0;
    let largestRecord = 0;
    for (const [reason, inFlight, interrupted] of [
      ['end_turn', false, false], ['stop_sequence', false, false],
      ['max_tokens', false, true], ['refusal', false, true],
      ['tool_use', true, false], [null, true, false],
    ]) {
      for (const ending of ['\n', '']) {
        // Multiple reused read chunks, UTF-8, escaped syntax and fields after
        // the content must all survive reconstruction of the same JSON record.
        const line = JSON.stringify(assistant(2, reason, {
          message: { content: [{ type: 'text', text: 'x\u{1f30d}"\\\n{}'.repeat(20 * 1024) }], stop_reason: reason },
        }));
        largestRecord = Math.max(largestRecord, Buffer.byteLength(line));
        assert.ok(Buffer.byteLength(line) > 3 * 64 * 1024);
        const sessionId = 'large-' + cases++;
        if (appended) {
          f.write(sessionId, first);
          expectState(f.turnState(sessionId, cwd), 1, true);
        }
        const text = first + line + ending;
        const reads = f.reads.length;
        const writtenAt = f.write(sessionId, text);
        const state = f.turnState(sessionId, cwd);
        expectState(state, 2, inFlight, interrupted);
        assert.equal(state.writtenAt, writtenAt);
        const replayReads = f.reads.slice(reads);
        assert.ok(replayReads.every(read => read.length <= 64 * 1024));
        assert.equal(replayReads.reduce((bytes, read) => bytes + read.length, 0), Buffer.byteLength(text));
        assert.equal(f.turnState(sessionId, cwd), state);
        assert.equal(f.reads.length, reads + replayReads.length + 1);
      }
    }
    t.diagnostic(`${cases} large turn cases; largest record ${largestRecord} bytes; reads <= 65536 bytes`);
  });
}

test('large sidechain, non-turn and malformed records cannot replace the main turn', () => {
  const f = fixture();
  const padding = 'x'.repeat(140 * 1024);
  const first = JSON.stringify(assistant(2, 'tool_use')) + '\n';
  for (const line of [
    JSON.stringify(assistant(99, 'end_turn', { padding, isSidechain: true })),
    JSON.stringify({ type: 'progress', padding, message: { stop_reason: 'end_turn' } }),
    JSON.stringify({ ...interruption(99), message: { content: [{ type: 'tool_result', content: padding }] } }),
    JSON.stringify(assistant(99, 'end_turn', { padding })).slice(0, -1),
  ]) {
    f.write('large-filtered', first + line + '\n');
    expectState(f.turnState('large-filtered', cwd), 2, true);
  }
  f.write('large-filtered', first + JSON.stringify(assistant(3, 'end_turn', { padding })) + '\n');
  expectState(f.turnState('large-filtered', cwd), 3, false);
});

test('cold transcript scans use bounded reads and retain ordering from large records', () => {
  const f = fixture();
  const text = JSON.stringify(assistant(99, 'tool_use', { padding: 'x'.repeat(70 * 1024) }))
    + '\n' + JSON.stringify(assistant(1, 'end_turn')) + '\n';
  f.write('tail', text);
  expectState(f.turnState('tail', cwd), 99, true);
  assert.equal(f.reads.length, 2);
  assert.equal(f.reads[0].length, 64 * 1024);
  assert.equal(f.reads[0].position, Buffer.byteLength(text) - 64 * 1024);
  assert.ok(f.reads.every(read => read.length <= 64 * 1024));
  assert.equal(f.reads.reduce((bytes, read) => bytes + read.length, 0), Buffer.byteLength(text));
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
