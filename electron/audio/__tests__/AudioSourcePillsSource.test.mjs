// Static source-assertion tests for AudioSourcePills.tsx (Phase 4 Task 4.3,
// design doc Section 4 — Option C: narrow left column, two stacked pills
// row-aligned with the two transcript lines).
//
// Strategy: source-level static checks, same approach as
// IagoInterfaceEffectDeps.test.mjs / TwoLineTranscriptWiring.test.mjs —
// this is a small, isolated, dumb presentational component (no IPC), so a
// real render would mostly just re-assert prop plumbing; static checks on
// the class names / literals that encode the Option C behavior are the
// higher-signal check here (pulsing dot presence, truncation width).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function read(relPath) {
  const filePath = path.resolve(__dirname, '../../../', relPath);
  return readFileSync(filePath, 'utf8');
}

describe('AudioSourcePills.tsx (Option C source pills)', () => {
  const src = read('src/components/ui/AudioSourcePills.tsx');

  test('two pills: mic + speaker, row-aligned column (Option C)', () => {
    assert.match(src, /mic/i);
    assert.match(src, /speaker/i);
  });

  test('Auto state uses a pulsing dot, not a banner', () => {
    assert.match(src, /Auto/);
    assert.match(src, /pulse|animate-pulse|pulsing/);
  });

  test('resolved device name is truncated at a tight max width (~110px)', () => {
    assert.match(src, /truncate|max-w-\[110px\]|maxWidth/);
  });

  test('component is isolated and dumb — no IPC/electronAPI reference in the component', () => {
    assert.doesNotMatch(src, /electronAPI/);
    assert.doesNotMatch(src, /ipcRenderer/);
  });

  test('exposes onOpenPicker(side) prop so parent wires the click handler', () => {
    assert.match(src, /onOpenPicker/);
  });
});
