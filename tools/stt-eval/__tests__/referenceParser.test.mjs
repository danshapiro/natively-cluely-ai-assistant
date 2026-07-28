import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReference, windowReference } from '../lib/referenceParser.mjs';

const SAMPLE =
  'Dan (48s - 49s):\r\nHello there.\r\n\r\n' +
  'Alice (50s - 62s):\r\nLet\'s roll initiative.\r\nEveryone ready?\r\n\r\n' +
  'Bob (63s – 70s):\r\nNatural twenty.\r\n\r\n';

test('parses CRLF segments with speaker and offsets', () => {
  const segs = parseReference(SAMPLE);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { speaker: 'Dan', startS: 48, endS: 49, text: 'Hello there.' });
  assert.equal(segs[1].text, "Let's roll initiative. Everyone ready?");
});

test('accepts en-dash between offsets', () => {
  const segs = parseReference(SAMPLE);
  assert.deepEqual(segs[2], { speaker: 'Bob', startS: 63, endS: 70, text: 'Natural twenty.' });
});

test('accepts LF-only input', () => {
  const segs = parseReference('Dan (5s - 6s):\nhi\n\n');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].text, 'hi');
});

test('windowReference cuts by startS and strips speakers', () => {
  const segs = parseReference(SAMPLE);
  // window [50, 60): only Alice's segment starts inside it
  assert.equal(windowReference(segs, 50, 10), "Let's roll initiative. Everyone ready?");
  // window [0, 100): everything
  assert.equal(
    windowReference(segs, 0, 100),
    "Hello there. Let's roll initiative. Everyone ready? Natural twenty."
  );
  // empty window
  assert.equal(windowReference(segs, 200, 10), '');
});
