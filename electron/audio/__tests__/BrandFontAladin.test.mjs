// Structural guards for the Aladin brand font (docs/plans/2026-07-26-aladin-brand-font.md).
// The 'Iago' brand word renders in a 4-glyph (I, a, g, o) woff2 subset of
// Aladin (Google Fonts, OFL). The CSS family name is 'Iago Brand' — NOT
// 'Aladin' — because the OFL reserves that name for the unmodified font.
// Self-hosted and bundled by Vite like the Atkinson woff2s (CSP: font-src 'self').
// Siblings: FontMigrationAtkinson.test.mjs (Atkinson faces/stacks/CSP) and
// FontUniversalAtkinson.test.mjs (font-brand exclusivity + inline-fontFamily sweeps).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const FONT_DIR = 'src/font/aladin';

test('the brand font is self-hosted: subset woff2 + OFL license + provenance README on disk', () => {
  assert.ok(existsSync(path.join(ROOT, FONT_DIR, 'aladin-iago-subset.woff2')),
    `missing ${FONT_DIR}/aladin-iago-subset.woff2`);
  assert.ok(existsSync(path.join(ROOT, FONT_DIR, 'OFL.txt')),
    "missing OFL license (Reserved Font Name 'Aladin')");
  assert.ok(existsSync(path.join(ROOT, FONT_DIR, 'README.md')),
    'missing provenance README');
});

test('the README documents provenance, the subset nature, and the regeneration command', () => {
  const readme = read(path.join(FONT_DIR, 'README.md'));
  assert.match(readme, /fontTools\.subset/, 'BUG: README must document the fontTools regeneration command');
  assert.match(readme, /--text="Iago"/, 'BUG: README must pin the exact 4-glyph subset text');
  assert.match(readme, /github\.com\/google\/fonts/, 'BUG: README must name the upstream source URL');
  assert.match(readme, /Iago Brand/, "BUG: README must state the CSS family name 'Iago Brand'");
});

test("index.css declares the 'Iago Brand' @font-face (woff2, weight 400, swap)", () => {
  const css = read('src/index.css');
  assert.match(css,
    /@font-face\s*\{[^}]*font-family:\s*'Iago Brand'[^}]*aladin-iago-subset\.woff2'\)\s*format\('woff2'\)[^}]*font-weight:\s*400[^}]*font-display:\s*swap[^}]*\}/,
    "BUG: 'Iago Brand' @font-face must load the aladin subset woff2 at weight 400 with font-display: swap");
  assert.ok(!css.includes("font-family: 'Aladin'"),
    "BUG: never declare the OFL Reserved Font Name 'Aladin' as a CSS family — the subset is a Modified Version");
});

test('Tailwind font-brand stack leads with Iago Brand and degrades to Atkinson', () => {
  assert.match(read('tailwind.config.js'), /brand:\s*\["Iago Brand",\s*"Atkinson Hyperlegible"/,
    'BUG: font-brand must be ["Iago Brand", "Atkinson Hyperlegible", ...] so missing glyphs and load failures degrade to the UI font');
});

test('vite config never inlines woff2 (a data: font would be blocked by CSP font-src self)', () => {
  assert.match(read('vite.config.mts'), /assetsInlineLimit[^,]*woff2/,
    "BUG: vite's default assetsInlineLimit (4096) would inline the ~1 kB subset as a data: URI, which CSP font-src 'self' blocks — vite.config.mts must exclude .woff2 from inlining");
});

test('CelebMF is fully deleted: css, tailwind config, and font binaries', () => {
  assert.ok(!/celeb|masterfont/i.test(read('src/index.css')),
    'BUG: CelebMF @font-face blocks (and any comment references) must be gone from index.css');
  assert.ok(!/celeb/i.test(read('tailwind.config.js')),
    'BUG: the celeb/celeb-light Tailwind utilities must be gone');
  assert.ok(!existsSync(path.join(ROOT, 'src/font/Masterfont - Celeb MF Medium.otf')),
    'BUG: the CelebMF Medium .otf must be deleted');
  assert.ok(!existsSync(path.join(ROOT, 'src/font/Masterfont - Celeb MF Light.otf')),
    'BUG: the CelebMF Light .otf must be deleted');
});
