'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { activate } = require('../overlay/route.js');

const sessionTarget = { kind: 'explicit', ccd: 'fictional-session', pid: null, app: false };

test('duplicate session callbacks deliver only the first outcome with its request ID', () => {
  const outcomes = [];
  let shown = { ccdSessionId: sessionTarget.ccd, title: 'Fictional session' };

  activate(sessionTarget, 41, {
    openSession(ccd, callback) {
      assert.equal(ccd, sessionTarget.ccd);
      callback('already showing');
      shown = { ccdSessionId: 'other-fictional-session', title: 'Other session' };
      callback('opened');
    },
    displayedSession: () => shown,
  }, outcome => outcomes.push(outcome));

  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0], {
    req: 41,
    ccd: sessionTarget.ccd,
    pid: null,
    outcome: 'already there',
    showing: 'Fictional session',
    detail: '',
  });
});

test('a normal session callback completes once', () => {
  const outcomes = [];

  activate(sessionTarget, 42, {
    openSession(ccd, callback) {
      assert.equal(ccd, sessionTarget.ccd);
      callback('opened');
    },
    displayedSession: () => ({ ccdSessionId: sessionTarget.ccd, title: 'Fictional session' }),
  }, outcome => outcomes.push(outcome));

  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].req, 42);
  assert.equal(outcomes[0].outcome, 'switched');
});

test('an unavailable target completes once synchronously without activation capabilities', () => {
  const outcomes = [];
  let returned = false;

  activate({ kind: 'none' }, 43, {}, outcome => {
    assert.equal(returned, false);
    outcomes.push(outcome);
  });
  returned = true;

  assert.equal(outcomes.length, 1);
  assert.deepEqual(outcomes[0], {
    req: 43,
    ccd: null,
    pid: null,
    outcome: 'unavailable',
    showing: null,
    detail: 'That session has no window this can reach.',
  });
});

test('duplicate app callbacks are ignored even when done reenters the callback', () => {
  const outcomes = [];
  let complete;

  activate({ kind: 'pet', app: true }, 44, {
    openSession(ccd, callback) {
      assert.equal(ccd, null);
      complete = callback;
    },
  }, outcome => {
    outcomes.push(outcome);
    if (outcomes.length === 1) complete();
  });
  complete();
  complete();

  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].req, 44);
  assert.equal(outcomes[0].outcome, 'requested');
});

test('overlapping activation requests each retain their own completion guard', () => {
  const callbacks = [];
  const outcomes = [];
  const deps = {
    openSession(ccd, callback) { callbacks.push(callback); },
    displayedSession: () => ({ ccdSessionId: sessionTarget.ccd }),
  };

  activate(sessionTarget, 45, deps, outcome => outcomes.push(outcome));
  activate(sessionTarget, 46, deps, outcome => outcomes.push(outcome));
  assert.equal(outcomes.length, 0);

  callbacks[1]('opened');
  callbacks[0]('already showing');
  callbacks[1]('already showing');
  callbacks[0]('opened');

  assert.deepEqual(outcomes.map(({ req, outcome }) => ({ req, outcome })), [
    { req: 46, outcome: 'switched' },
    { req: 45, outcome: 'already there' },
  ]);
});
