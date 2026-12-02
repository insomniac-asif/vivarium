'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chooseTarget, activate } = require('../overlay/route');

const none = { kind: 'none', ccd: null, pid: null, app: false };
const pet = { focusPid: 123, focusCcd: 'pet-session', focusApp: true };

test('an invalid explicit PID cannot fall back to another session', () => {
  assert.deepEqual(chooseTarget({ pid: 'invalid' }, { focusPid: 123 }), none);
});

test('explicit PIDs must be finite positive integers', () => {
  const invalid = [
    0, -1, 1.5, NaN, Infinity, -Infinity,
    'invalid', '0', '-1', '1.5', 'Infinity', '', ' ',
    true, false, [], [123], {}, Symbol('pid'), 123n, null, undefined,
  ];
  for (const pid of invalid) {
    assert.deepEqual(chooseTarget({ pid }, pet), none, `PID ${String(pid)}`);
  }
});

test('explicit CCD IDs must be nonempty strings', () => {
  for (const ccd of [0, 123, true, false, [], {}, Symbol('ccd'), 123n, '', ' \t\n', null, undefined]) {
    assert.deepEqual(chooseTarget({ ccd }, pet), none, `CCD ${String(ccd)}`);
  }
});

test('an unusable explicit row stays unavailable for every pet target', () => {
  for (const explicit of [{}, [], false, true, 0, 123, 'invalid']) {
    for (const fallback of [{ focusPid: 123 }, { focusCcd: 'pet-session' }, { focusApp: true }]) {
      assert.deepEqual(chooseTarget(explicit, fallback), none);
    }
  }
});

test('valid explicit PIDs take priority over all pet globals', () => {
  for (const pid of [1, 456, '456']) {
    assert.deepEqual(chooseTarget({ pid }, pet), {
      kind: 'explicit', ccd: null, pid: Number(pid), app: false,
    });
  }
});

test('a valid explicit CCD keeps priority and only retains a valid PID', () => {
  for (const [pid, expected] of [[456, 456], ['456', 456], ['invalid', null], [-1, null], [Infinity, null], [true, null], [Symbol('pid'), null], [undefined, null]]) {
    assert.deepEqual(chooseTarget({ ccd: 'clicked-session', pid }, pet), {
      kind: 'explicit', ccd: 'clicked-session', pid: expected, app: false,
    });
  }
});

test('a valid explicit PID remains usable without a valid CCD', () => {
  for (const ccd of [null, '', ' ', true, {}]) {
    assert.deepEqual(chooseTarget({ pid: 456, ccd }, pet), {
      kind: 'explicit', ccd: null, pid: 456, app: false,
    });
  }
});

test('only an absent explicit row may use the pet target', () => {
  const fallbacks = [
    [pet, { kind: 'pet', ccd: 'pet-session', pid: 123, app: false }],
    [{ focusPid: 123, focusApp: true }, { kind: 'pet', ccd: null, pid: 123, app: true }],
    [{ focusPid: '123' }, { kind: 'pet', ccd: null, pid: 123, app: false }],
    [{}, none],
    [undefined, none],
  ];
  for (const explicit of [null, undefined]) {
    for (const [fallback, expected] of fallbacks) {
      assert.deepEqual(chooseTarget(explicit, fallback), expected);
    }
  }
});

test('activating an invalid explicit row reports unavailable without touching another session', () => {
  const calls = [];
  const outcomes = [];
  const deps = {
    openSession(ccd, done) { calls.push(['openSession', ccd]); done('requested'); },
    displayedSession() { calls.push(['displayedSession']); return null; },
    pidAlive(pid) { calls.push(['pidAlive', pid]); return true; },
    activatePid(pid) { calls.push(['activatePid', pid]); return { ok: true }; },
  };
  for (const fallback of [{ focusPid: 123 }, { focusCcd: 'pet-session' }, { focusApp: true }]) {
    activate(chooseTarget({ pid: 'invalid' }, fallback), 7, deps, result => outcomes.push(result));
  }
  assert.deepEqual(calls, []);
  assert.equal(outcomes.length, 3);
  for (const result of outcomes) {
    assert.equal(result.req, 7);
    assert.equal(result.outcome, 'unavailable');
    assert.equal(result.pid, null);
    assert.equal(result.ccd, null);
  }
});

test('activation preserves explicit CCD priority and explicit PID routing', () => {
  const calls = [];
  const outcomes = [];
  const deps = {
    openSession(ccd, done) { calls.push(['openSession', ccd]); done('opened'); },
    displayedSession() { return { ccdSessionId: 'clicked-session' }; },
    activatePid(pid) { calls.push(['activatePid', pid]); return { ok: true }; },
  };
  for (const explicit of [{ ccd: 'clicked-session', pid: 456 }, { pid: '456' }]) {
    activate(chooseTarget(explicit, pet), 8, deps, result => outcomes.push(result.outcome));
  }
  assert.deepEqual(calls, [['openSession', 'clicked-session'], ['activatePid', 456]]);
  assert.deepEqual(outcomes, ['switched', 'requested']);
});
