'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { copyText } = require('../overlay/clip.js');

test('copyText writes the exact string once and reports its length', () => {
  const writes = [];

  const result = copyText('copy \u{1F50E}', {
    writeText: (text) => writes.push(text),
  });

  assert.deepEqual(writes, ['copy \u{1F50E}']);
  assert.deepEqual(result, { ok: true, length: 7 });
});

test('copyText reports failure when the write capability is absent', () => {
  for (const deps of [undefined, null, {}, { writeText: null }, { writeText: 'unavailable' }]) {
    assert.deepEqual(copyText('draft', deps), {
      ok: false,
      length: 5,
      error: 'no clipboard capability',
    });
  }
});

test('copyText reports a throwing write as failure with the attempted length', () => {
  const writes = [];

  const result = copyText('draft', {
    writeText(text) {
      writes.push(text);
      throw new Error('clipboard unavailable');
    },
  });

  assert.deepEqual(writes, ['draft']);
  assert.deepEqual(result, {
    ok: false,
    length: 5,
    error: 'clipboard unavailable',
  });
});

test('copyText stably coerces null, undefined, strings and other values', () => {
  const cases = [
    [null, '', 0],
    [undefined, '', 0],
    ['', '', 0],
    ['  draft\n', '  draft\n', 8],
    [42, '42', 2],
    [false, 'false', 5],
    [{ toString: () => 'draft' }, 'draft', 5],
  ];

  for (const [input, expectedText, expectedLength] of cases) {
    const writes = [];
    const result = copyText(input, { writeText: (text) => writes.push(text) });

    assert.deepEqual(writes, [expectedText]);
    assert.deepEqual(result, { ok: true, length: expectedLength });
  }
});
