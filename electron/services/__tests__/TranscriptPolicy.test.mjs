import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const modulePath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/TranscriptPolicy.js');
const mod = await import(pathToFileURL(modulePath).href);

describe('TranscriptPolicy', () => {
  test('normalizes separate fast-gate, advice, and retrieval windows', () => {
    const policy = mod.normalizeTranscriptPolicy({
      fastGateWindowSeconds: 3,
      answerContextWindowSeconds: 420,
      retrievalQueryWindowSeconds: 99999,
    });
    assert.equal(policy.fastGateWindowSeconds, 15);
    assert.equal(policy.answerContextWindowSeconds, 420);
    assert.equal(policy.retrievalQueryWindowSeconds, 900);
  });

  test('uses path-specific windows and names intentionally retained legacy windows', () => {
    const policy = mod.normalizeTranscriptPolicy({
      fastGateWindowSeconds: 45,
      answerContextWindowSeconds: 420,
      retrievalQueryWindowSeconds: 240,
    });
    assert.equal(mod.windowForTranscriptPath(policy, 'fast-gate'), 45);
    assert.equal(mod.windowForTranscriptPath(policy, 'answer-context'), 420);
    assert.equal(mod.windowForTranscriptPath(policy, 'retrieval-query'), 240);
    assert.deepEqual(mod.LEGACY_TRANSCRIPT_WINDOWS.assistMode, { seconds: 60, reason: 'separate assist-mode hot context' });
  });
});
