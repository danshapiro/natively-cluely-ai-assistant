// Structural guards for the Inter -> Atkinson Hyperlegible migration.
// Atkinson is self-hosted (OFL) and bundled by Vite exactly like the
// CelebMF .otf files; the UI font must load with no remote origin.
// Task 11 extends this file with the removal-side guards (no Google
// Fonts link, no Inter references, CSP tightened).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const FONT_DIR = 'src/font/atkinson-hyperlegible';
const FACES = [
  'atkinson-hyperlegible-regular.woff2',
  'atkinson-hyperlegible-bold.woff2',
  'atkinson-hyperlegible-italic.woff2',
  'atkinson-hyperlegible-bolditalic.woff2',
];

test('Atkinson Hyperlegible is self-hosted: 4 woff2 faces + OFL license on disk', () => {
  for (const f of FACES) {
    assert.ok(existsSync(path.join(ROOT, FONT_DIR, f)), `missing ${FONT_DIR}/${f}`);
  }
  assert.ok(existsSync(path.join(ROOT, FONT_DIR, 'OFL.txt')), 'missing OFL license');
});

test('index.css declares the four Atkinson @font-face blocks (woff2)', () => {
  const css = read('src/index.css');
  const decls = css.match(/font-family:\s*'Atkinson Hyperlegible'/g) || [];
  assert.equal(decls.length, 4, 'regular / bold / italic / bold-italic');
  assert.match(css, /atkinson-hyperlegible-regular\.woff2'\)\s*format\('woff2'\)/);
});

test('both font stacks lead with Atkinson Hyperlegible', () => {
  assert.match(read('tailwind.config.js'), /sans:\s*\["Atkinson Hyperlegible"/,
    'BUG: Tailwind font-sans must lead with Atkinson');
  assert.match(read('src/index.css'), /--font-system:\s*"Atkinson Hyperlegible"/,
    'BUG: --font-system (the #root font) must lead with Atkinson — Tailwind alone misses unclassed text');
});
