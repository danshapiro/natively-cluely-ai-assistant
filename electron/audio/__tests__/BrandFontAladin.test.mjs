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
