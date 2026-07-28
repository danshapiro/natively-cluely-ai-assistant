// Source-text proof (precedent: IagoInterfaceEffectDeps.test.mjs) for the
// debug-recording indicator in the meeting overlay. Two renderer pitfalls
// this pins down: (1) IPC listeners registered inside the [isExpanded]
// effect drop events during cleanup -- the listener must be a standalone
// empty-deps effect; (2) the status-pill row is gated by hasStatusPill --
// without extending the gate, the pill would never render on a quiet screen.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  path.resolve(__dirname, '../../../src/components/IagoInterface.tsx'),
  'utf8',
);

describe('debug recording indicator', () => {
  test('registers a standalone empty-deps listener for recording status', () => {
    const effectAt = source.indexOf('onRecordingStatusChanged');
    assert.ok(effectAt !== -1, 'overlay must subscribe to recording status changes');
    const tail = source.slice(effectAt, effectAt + 800);
    assert.match(
      tail,
      /\}, \[\]\);/,
      'listener must live in its own useEffect with an EMPTY dependency array (same rule as the STT status listener) or events are dropped on re-subscribe',
    );
  });

  test('pulls the authoritative initial state on mount (push+pull, Launcher precedent)', () => {
    const subscribeAt = source.indexOf('onRecordingStatusChanged');
    const pullAt = source.indexOf('recordingGetStatus', subscribeAt);
    assert.ok(
      pullAt !== -1,
      'mount effect must pull recordingGetStatus once -- a one-shot push can fire before this overlay finished loading/mounting (boot race, calendar auto-start, window recreation), leaving the indicator wrong for the whole meeting',
    );
    assert.ok(
      pullAt - subscribeAt < 800,
      'the pull must live in the SAME mount effect as the subscription, AFTER it -- subscribe-then-pull is the race-safe order (the pulled snapshot is never staler than pushes before it; later pushes arrive after and win)',
    );
  });

  test('extends the status-pill row gate', () => {
    assert.match(
      source,
      /const hasStatusPill = [^;]*debugRecording/s,
      'hasStatusPill gates the whole pill row -- without adding debugRecording the note never renders when no other pill is visible',
    );
  });

  test('renders the exact spec copy with an [open] action', () => {
    assert.ok(
      source.includes('● DEBUG: recording audio to disk —'),
      'indicator copy is spec-mandated verbatim',
    );
    assert.ok(source.includes('[open]'), 'the [open] affordance is spec-mandated');
    assert.ok(
      source.includes('recordingOpenFolder'),
      '[open] must call the preload bridge that reveals the recording directory via shell.openPath',
    );
  });
});
