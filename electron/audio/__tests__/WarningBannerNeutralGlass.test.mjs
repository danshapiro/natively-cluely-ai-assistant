// Static source-text guards for the overlay warning banners.
// Post-rebrand QA: three amber layers (container/badge/text) blended into
// the gold brand chrome. Containers/body/buttons go neutral; icon + title
// keep amber/orange warning semantics. The banners are DELIBERATELY
// opacity-independent (fixed alphas) so warnings stay legible at low
// overlay opacity. Source-text assertions per repo convention.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('index.css defines the opacity-independent warning banner surfaces', () => {
  const css = read('src/index.css');
  assert.ok(css.includes('.warning-banner-surface {'), 'missing .warning-banner-surface');
  assert.ok(css.includes("[data-theme='light'] .warning-banner-surface"), 'missing light variant');
  assert.ok(css.includes('[data-interface-theme="modern"] .warning-banner-surface'), 'missing modern-skin variant');
  assert.ok(css.includes('.warning-banner-button'), 'missing .warning-banner-button');
  const bannerBlock = css.slice(css.indexOf('.warning-banner-surface'));
  assert.ok(!/warning-banner[^}]*var\(--overlay-strength\)/.test(bannerBlock),
    'BUG: banner surfaces must be opacity-INDEPENDENT (fixed alphas, not --overlay-strength)');
});

test('banners use the neutral surface; amber/orange lives only on icon + title', () => {
  const tsx = read('src/components/IagoInterface.tsx');
  assert.ok(!tsx.includes('bg-yellow-500/10'), 'BUG: amber container/button fills must be gone');
  assert.ok(!tsx.includes('bg-yellow-500/15'), 'BUG: amber action-button fill must be gone');
  assert.ok(!tsx.includes('bg-orange-500/10'), 'BUG: orange container fill must be gone');
  assert.ok(!tsx.includes('bg-orange-500/15'), 'BUG: orange action-button fill must be gone');
  assert.equal(tsx.split('warning-banner-surface').length - 1, 3, 'all three banners use .warning-banner-surface');
  assert.equal(tsx.split('warning-banner-button').length - 1, 4, 'all four action buttons use .warning-banner-button');
  // Warning semantics retained on icon badge + title:
  assert.ok(tsx.includes('bg-yellow-500/20'), 'yellow icon badge stays');
  assert.ok(tsx.includes('bg-orange-500/20'), 'orange icon badge stays');
  assert.ok(tsx.includes('text-yellow-600 dark:text-yellow-400/90'), 'yellow title stays');
  assert.ok(tsx.includes('text-orange-600 dark:text-orange-400/90'), 'orange title stays');
  // Body text goes neutral:
  assert.ok(!tsx.includes('text-yellow-600/70'), 'BUG: yellow body text must be neutral');
  assert.ok(!tsx.includes('text-orange-600/70'), 'BUG: orange body text must be neutral');
});

test('the orange modern-skin substring override is gone; yellow keeps its other consumers', () => {
  // bg-orange-500/10 literals still exist elsewhere, but they all render in
  // the launcher window, which never carries [data-interface-theme="modern"];
  // of the four attr-bearing subtrees (overlay content, settings popup,
  // model selector, resize toggle) only the overlay contained the literal —
  // the STT banner migrated by this task. So the override had no live
  // consumer left and is deleted.
  const css = read('src/index.css');
  assert.ok(!css.includes('[class*="bg-orange-500/10"]'), 'BUG: delete the dead orange modern override');
  assert.ok(css.includes('[class*="bg-yellow-500/10"]'), 'yellow override stays (settings-window consumers)');
});
