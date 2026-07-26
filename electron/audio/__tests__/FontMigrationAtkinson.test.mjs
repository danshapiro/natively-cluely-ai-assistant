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

import { readdirSync, statSync } from 'node:fs';

function* walkSources(relDir) {
  for (const entry of readdirSync(path.join(ROOT, relDir))) {
    const rel = path.join(relDir, entry);
    if (entry === '__tests__' || entry === 'node_modules' || entry === 'font') continue;
    if (statSync(path.join(ROOT, rel)).isDirectory()) yield* walkSources(rel);
    else if (/\.(ts|tsx|css|html)$/.test(entry)) yield rel;
  }
}

test('no remote font loading remains (Google Fonts link gone, CSP tightened)', () => {
  const html = read('index.html');
  assert.ok(!html.includes('fonts.googleapis.com'), 'BUG: Google Fonts stylesheet link / CSP grant must be gone');
  assert.ok(!html.includes('fonts.gstatic.com'), 'BUG: gstatic font-src grant must be gone');
  assert.match(html, /font-src 'self';/, "font-src must be 'self' only (bundled fonts)");
});

test('no Inter references remain in app code', () => {
  assert.ok(!existsSync(path.join(ROOT, 'src/font/Inter-4.1')), 'BUG: the 60MB unused Inter vendor drop must be deleted');
  assert.ok(!read('tailwind.config.js').includes('"Inter"'), 'BUG: Inter still in the Tailwind sans stack');
  const offenders = [];
  for (const rel of walkSources('src')) {
    read(rel).split('\n').forEach((line, i) => {
      if (/fontFamily:.*['"]Inter\b/.test(line) || /font-family:[^;]*\bInter\b/.test(line)) {
        offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `Inter font references remain:\n${offenders.join('\n')}`);
});

test('the two non-brand Iago labels use the standard UI font at a real Atkinson weight (700)', () => {
  assert.ok(read('src/components/settings/HelpSettings.tsx').includes('text-text-primary text-sm font-bold">Iago</span>'),
    'BUG: HelpSettings Iago label must be font-bold (700) on the standard UI font');
  assert.ok(read('src/components/onboarding/PermissionsOnboardingFull.tsx').includes('fontWeight: 700, color: COLORS.charcoalInk'),
    'BUG: onboarding Iago label must be weight 700 (Atkinson has no 650 face)');
  // Brand wordmark renders in the brand face (pinned in detail by
  // FontUniversalAtkinson.test.mjs and BrandFontAladin.test.mjs):
  const launcher = read('src/components/Launcher.tsx');
  const wordmark = launcher.split('\n').find((l) => l.includes('>Iago</h1>'));
  assert.ok(wordmark && wordmark.includes('font-brand'),
    'BUG: the Launcher brand wordmark must render in Iago Brand (the Aladin subset)');
});
