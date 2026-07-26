// Structural guards: AI-message card bubbles must use the overlay token
// system (--overlay-card-bg/border via .overlay-card-surface) so they
// track the user's opacity slider — the hardcoded bg-slate-100/70 /
// bg-zinc-800/60 fills ignored it. The user chat bubble and warning
// banners stay opacity-INDEPENDENT deliberately (brand identity /
// warning legibility) and are documented as such in the JSX.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('index.css defines the reactive card tokens in all three theme blocks', () => {
  const css = read('src/index.css');
  const defs = css.match(/--overlay-card-bg:/g) || [];
  assert.equal(defs.length, 3, 'dark :root, light, and modern blocks each define --overlay-card-bg');
  assert.ok(css.includes('.overlay-card-surface {'), 'missing .overlay-card-surface');
  assert.match(css, /--overlay-card-bg:[^;]*var\(--overlay-strength\)/, 'dark/light card bg must track the slider');
});

test('AI message cards use the token class; user bubble stays deliberate', () => {
  const tsx = read('src/components/IagoInterface.tsx');
  assert.ok(!tsx.includes('bg-slate-100/70'), 'BUG: hardcoded light card fill must be gone');
  assert.ok(!tsx.includes('bg-zinc-800/60'), 'BUG: hardcoded dark card fill must be gone');
  assert.ok(tsx.includes('overlay-card-surface'), 'cards use .overlay-card-surface');
  assert.match(tsx, /DELIBERATELY[\s\S]{0,40}opacity-independent[\s\S]{0,800}bg-accent-primary\/10/,
    'BUG: user-bubble opacity-independence intent comment missing');
});
