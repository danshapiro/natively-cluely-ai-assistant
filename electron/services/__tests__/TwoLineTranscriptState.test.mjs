import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const compiledPath = path.resolve(
  __dirname,
  '../../../dist-electron/electron/utils/rollingTranscriptState.js',
);

if (!fs.existsSync(compiledPath)) {
  throw new Error(
    `Compiled file not found: ${compiledPath}\n` +
      `Run 'npm run build:electron' before this test suite.`,
  );
}

const {
  mergeRollingTranscriptPartial,
  mergeRollingTranscriptFinal,
} = await import(pathToFileURL(compiledPath).href);

// ── Two-line transcript (Phase 4, Task 4.1) ─────────────────────────────
//
// The two-line transcript UI (design doc Section 4) instantiates the
// existing rollingTranscriptState helpers TWICE — once for the user buffer,
// once for the speaker buffer — rather than introducing new merge logic.
// These tests lock in that the helpers are pure functions of their own
// `prev` argument only, so two independently-held buffers never leak state
// into each other, BEFORE the component change wires them up separately.

test('two independent transcript buffers do not cross-contaminate', () => {
  let user = '';
  let speaker = '';
  user = mergeRollingTranscriptPartial(user, 'I think we should');
  speaker = mergeRollingTranscriptPartial(speaker, 'can you share the doc');
  user = mergeRollingTranscriptFinal(user, 'I think we should start');
  assert.equal(user, 'I think we should start');
  assert.equal(speaker, 'can you share the doc'); // unaffected by user-line finalization
});

test('finalizing speaker line leaves user line intact', () => {
  let user = mergeRollingTranscriptFinal('', 'my line');
  let speaker = mergeRollingTranscriptFinal('', 'their line');
  speaker = mergeRollingTranscriptPartial(speaker, 'their line continues');
  assert.equal(user, 'my line');
  assert.match(speaker, /their line continues/);
});
