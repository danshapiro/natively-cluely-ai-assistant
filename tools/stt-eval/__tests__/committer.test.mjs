// tools/stt-eval/__tests__/committer.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCommitter } from '../run-grw.mjs';

test('committer fires every 9s of audio and guards the 100ms floor on flush', () => {
  const c = makeCommitter();
  let commits = 0;
  for (let i = 0; i < 270; i++) if (c.onAppend(100) === 'commit') commits++; // 27s audio
  assert.equal(commits, 3); // at 9s, 18s, 27s
  assert.equal(c.flush(), null); // 0ms since last commit — below the 100ms guard
  c.onAppend(100);
  assert.equal(c.flush(), 'commit'); // 100ms appended — at the guard floor
  const d = makeCommitter();
  d.onAppend(90);
  assert.equal(d.flush(), null); // 90ms < 100ms guard — never commit
});
