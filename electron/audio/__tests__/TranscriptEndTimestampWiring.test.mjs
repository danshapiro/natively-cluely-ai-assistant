// Structural guards for segment end-timestamp stamping: TranscriptSegment
// carries endTimestamp and main.ts stamps it from the provider's endedAtMs
// with a receipt-time fallback (= wall-clock at finalization for providers
// without timing). Source-regex assertions -- precedent:
// DeepgramUtteranceWiring.test.mjs. 2026-08-09.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(path.resolve(__dirname, rel), 'utf8');
const stSource = read('../../../electron/SessionTracker.ts');
const mainSource = read('../../../electron/main.ts');

test('TranscriptSegment declares an optional endTimestamp', () => {
  assert.ok(
    /endTimestamp\?: number;/.test(stSource),
    'BUG: TranscriptSegment must carry endTimestamp?: number so end times survive to persistence.',
  );
});

test('the stt transcript listener type accepts endedAtMs', () => {
  assert.ok(
    /startedAtMs\?: number, endedAtMs\?: number/.test(mainSource),
    'BUG: the stt.on(\'transcript\') listener type must include endedAtMs?: number.',
  );
});

test('main.ts stamps endTimestamp from endedAtMs with a receipt-time fallback', () => {
  assert.ok(
    /endTimestamp:\s*segment\.endedAtMs \?\? Date\.now\(\)/.test(mainSource),
    'BUG: the durable segment must be stamped endTimestamp: segment.endedAtMs ?? Date.now() (receipt time = wall-clock at finalization is the sanctioned fallback for providers without timing).',
  );
});
