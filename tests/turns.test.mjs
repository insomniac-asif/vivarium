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
function fixture() {
  const files = new Map();
  const reads = [];
  let clock = epoch;
  const fileAt = file => {
    if (!files.has(file)) throw new Error('missing offline transcript');
    return files.get(file);
  };
  const fs = {
    statSync(file) {
      const { bytes, mtimeMs } = fileAt(file);
      return { size: bytes.length, mtimeMs };
    },
    openSync(file) { fileAt(file); return file; },
    readSync(file, buffer, offset, length, position) {
      reads.push({ file, length, position });
      return fileAt(file).bytes.copy(buffer, offset, position, position + length);
    },
    closeSync() {},
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, Buffer,
    require(name) {
      if (name === 'fs') return fs;
      if (name === 'path') return path;
      if (name === 'os') return { homedir: () => '/offline-home' };
      throw new Error('unexpected dependency: ' + name);
    },
  }, { filename: 'overlay/turns.js' });
  const { turnState, transcriptPath } = module.exports;
  return {
    turnState, transcriptPath, reads,
    write(sessionId, records, project = cwd, mtimeMs = ++clock) {
      const text = typeof records === 'string' ? records
        : records.map(record => JSON.stringify(record)).join('\n') + '\n';
      files.set(transcriptPath(sessionId, project), { bytes: Buffer.from(text), mtimeMs });
      return mtimeMs;
    },
    remove(sessionId, project = cwd) { files.delete(transcriptPath(sessionId, project)); },
  };
}

function expectState(actual, seconds, inFlight, interrupted = false) {
  assert.ok(actual);
  assert.deepEqual({ ...actual, writtenAt: undefined }, {
    finishedAt: epoch + seconds * 1000, inFlight, interrupted, writtenAt: undefined,
  });
}

test('normal turn progression and unchanged polls use the transcript cache', () => {
  const f = fixture();
  const records = [assistant(1, 'tool_use')];
  const writtenAt = f.write('normal', records);
  const working = f.turnState('normal', cwd);
  expectState(working, 1, true);
  assert.equal(working.writtenAt, writtenAt);
  assert.equal(f.turnState('normal', cwd), working);
  assert.equal(f.reads.length, 1);
  for (const [seconds, reason, inFlight] of [[2, 'end_turn', false], [3, null, true], [4, 'stop_sequence', false]]) {
    records.push(assistant(seconds, reason));
    f.write('normal', records);
    expectState(f.turnState('normal', cwd), seconds, inFlight);
  }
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

test('sidechain, bookkeeping and malformed records do not change the main turn', () => {
  const f = fixture();
  const records = [assistant(2, 'end_turn'), assistant(3, 'tool_use', { isSidechain: true }),
    { type: 'progress', timestamp: new Date(epoch + 4000).toISOString() }];
  f.write('main-chain', records.map(record => JSON.stringify(record)).join('\n') + '\n{"type":"assistant"');
  expectState(f.turnState('main-chain', cwd), 2, false);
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
  const f = fixture();
  // Equal-size records and identical mtimes deliberately collide under a
  // session-id-only cache, even though these are distinct transcript files.
  const other = '/offline/other-project';
  f.write('shared-id', [assistant(1, 'tool_use')], cwd, epoch);
  f.write('shared-id', [assistant(2, 'end_turn')], other, epoch);
  expectState(f.turnState('shared-id', cwd), 1, true);
  expectState(f.turnState('shared-id', other), 2, false);
  expectState(f.turnState('shared-id', cwd), 1, true);
});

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

test('tail reads stay bounded and skip a partial first record', () => {
  const f = fixture();
  const text = JSON.stringify(assistant(99, 'tool_use', { padding: 'x'.repeat(70 * 1024) }))
    + '\n' + JSON.stringify(assistant(1, 'end_turn')) + '\n';
  f.write('tail', text);
  expectState(f.turnState('tail', cwd), 1, false);
  assert.equal(f.reads.length, 1);
  assert.equal(f.reads[0].length, 64 * 1024);
  assert.equal(f.reads[0].position, Buffer.byteLength(text) - 64 * 1024);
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
