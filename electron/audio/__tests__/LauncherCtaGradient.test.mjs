// Static source-text guards for the Launcher 'Start Meeting' CTA idle fill.
// Post-rebrand QA: the shared jelly gradient's #D66600 deep-amber tail read
// as brown/dark on the large launcher pill, so the CTA gets a dedicated
// light-gold band (#F0C020 -> #F0A000) with near-black text (>=7:1 on both
// stops). Source-text assertions per repo convention (AccentGoldCrimson).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('index.css defines the dedicated launcher CTA gradient tokens', () => {
  const css = read('src/index.css');
  assert.match(css, /--launcher-cta-grad-from:\s*#F0C020/i);
  assert.match(css, /--launcher-cta-grad-to:\s*#F0A000/i);
});

test('Launcher CTA idle layer uses the light-gold band, not the shared text-to tail', () => {
  const src = read('src/components/Launcher.tsx');
  const idleLine = src.split('\n').find((l) => l.includes('launcher-cta-grad-from'));
  assert.ok(idleLine, 'BUG: Launcher CTA idle gradient must use from-[var(--launcher-cta-grad-from)]');
  assert.ok(idleLine.includes('to-[var(--launcher-cta-grad-to)]'), 'BUG: idle gradient must end at --launcher-cta-grad-to');
  assert.ok(!idleLine.includes('via-'), 'BUG: idle gradient is a two-stop band (no via- mid stop)');
  assert.ok(!src.includes('to-[var(--accent-gradient-text-to)]'), 'BUG: the #D66600 tail must be gone from the Launcher entirely');
  assert.ok(!/#D66600/i.test(src), 'BUG: no #D66600 literal in Launcher.tsx');
});

test('Launcher CTA idle label stays near-black (gradient-text rule)', () => {
  const src = read('src/components/Launcher.tsx');
  assert.ok(src.includes("text-[#1A1A1A]"), 'BUG: idle label must stay #1A1A1A on the light-gold fill');
  const offenders = [];
  src.split('\n').forEach((line, i) => {
    if (line.includes('launcher-cta-grad-from') && line.includes('text-white')) {
      offenders.push(`src/components/Launcher.tsx:${i + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(offenders, [], `no text-white on the light-gold CTA fill:\n${offenders.join('\n')}`);
});
