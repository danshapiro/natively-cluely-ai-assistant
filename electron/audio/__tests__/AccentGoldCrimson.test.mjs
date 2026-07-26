// Static source-text guards for the gold/crimson accent rebrand.
// These are TSX/TS/CSS renderer files with no vitest/jest harness in this repo
// (only `electron/**/*.test.mjs` via `node --test`), so per repo convention
// (see DynamicActionCardTextContrast.test.mjs) we do static source assertions
// rather than importing/executing the modules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

// Tailwind blue-family accent classes (incl. variant prefixes and alpha suffixes)
export const BLUE_CLASS_RE =
  /(?:^|[\s'"`:{])(?:(?:hover|focus|active|disabled|dark|group-hover|peer-[a-z]+)[:])*(?:bg|text|border|border-t|ring|from|to|via|fill|stroke|shadow|outline|decoration|divide|placeholder|caret|accent)-(?:blue|sky|indigo|cyan)-\d+(?:\/\[?[\d.]+\]?)?/;
// Blue hex + rgba accent literals (case-insensitive). The rgba alternation also
// covers the sky/indigo/cyan channel triples (14,165,233 / 99,102,241 / 6,182,212)
// — validation found live rgba literals from those families that the original
// regex missed (Launcher start-button glow, HelpSettings glow shadows, PIS washes).
export const BLUE_LITERAL_RE =
  /#(?:007AFF|0071E3|0062CC|3B82F6|2563EB|1D4ED8|60A5FA|93C5FD|5B8EF0|3B6FE8|2D5FD4|6B9CF5|4A7BEC|3568D8|8FB4F7)\b|rgba?\(\s*(?:37\s*,\s*99\s*,\s*235|59\s*,\s*130\s*,\s*246|0\s*,\s*122\s*,\s*255|30\s*,\s*(?:58|64)\s*,\s*(?:138|175)|96\s*,\s*165\s*,\s*250|14\s*,\s*165\s*,\s*233|99\s*,\s*102\s*,\s*241|6\s*,\s*182\s*,\s*212)/i;

export function assertNoBlueAccents(rel, allow = []) {
  const offenders = [];
  read(rel).split('\n').forEach((line, i) => {
    if (allow.some((a) => line.includes(a))) return;
    if (BLUE_CLASS_RE.test(line) || BLUE_LITERAL_RE.test(line)) {
      offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(offenders, [], `blue accent leftovers in ${rel}:\n${offenders.join('\n')}`);
}

export function* walkSources(relDir) {
  for (const entry of readdirSync(path.join(ROOT, relDir))) {
    const rel = path.join(relDir, entry);
    if (entry === '__tests__' || entry === 'node_modules') continue;
    if (statSync(path.join(ROOT, rel)).isDirectory()) yield* walkSources(rel);
    else if (/\.(ts|tsx|css)$/.test(entry)) yield rel;
  }
}

test('index.css: dark :root defines the gold/crimson accent tokens', () => {
  const css = read('src/index.css');
  assert.match(css, /--accent-primary:\s*#F0A000/i);
  assert.match(css, /--accent-hover:\s*#D98F00/i);
  assert.match(css, /--accent-secondary:\s*#B00000/i);
  assert.match(css, /--accent-on-accent:\s*#1A1A1A/i);
  assert.match(css, /--accent-rgb:\s*240 160 0/);
  assert.match(css, /--accent-gradient-from:\s*#F0B010/i);
  assert.match(css, /--accent-gradient-mid:\s*#E08000/i);
  assert.match(css, /--accent-gradient-to:\s*#B00000/i);
  assert.match(css, /--accent-gradient-text-to:\s*#D66600/i);
  assert.match(css, /--accent-gradient-hover-text-to:\s*#E06A10/i);
  assert.match(css, /--accent-glow-rgb:\s*224 128 0/);
});

test('index.css: light theme defines the deeper-amber accent tokens', () => {
  const css = read('src/index.css');
  assert.match(css, /--accent-primary:\s*#A55B00/i);
  assert.match(css, /--accent-hover:\s*#8F4E00/i);
  assert.match(css, /--accent-secondary:\s*#900000/i);
  assert.match(css, /--accent-on-accent:\s*#FFFFFF/i);
  assert.match(css, /--accent-rgb:\s*165 91 0/);
});

test('index.css: token blocks carry no blue accent values', () => {
  const css = read('src/index.css');
  assert.doesNotMatch(css, /--accent-primary:\s*#3b82f6/i);
  assert.doesNotMatch(css, /--accent-primary:\s*#2563EB/i);
  assert.doesNotMatch(css, /--btn-primary-bg:\s*#2563EB/i);
  assert.doesNotMatch(css, /--accent-muted:\s*rgba\(\s*(?:59|37),/);
  assert.doesNotMatch(css, /--overlay-action-primary(?:-hover)?-bg:\s*rgba\(\s*37,/);
  assert.doesNotMatch(css, /--bg-item-active:\s*rgba\(\s*37,/);
  assert.doesNotMatch(css, /--overlay-(?:border|border-soft|code-border|icon-border|divider):\s*rgba\(\s*(?:37|30),/);
  // Blue-tinted overlay whites (light theme) must be retinted warm — these
  // channel triples are too light for BLUE_LITERAL_RE, so guard them here.
  assert.doesNotMatch(css, /rgb\(214 228 247/);
  assert.doesNotMatch(css, /rgb\(221 234 250/);
  assert.doesNotMatch(css, /rgba\(219, 234, 254/);
});

test('tailwind.config.js: semantic accent classes are token-backed and alpha-capable', () => {
  const cfg = read('tailwind.config.js');
  assert.match(cfg, /primary:\s*'rgb\(var\(--accent-rgb\) \/ <alpha-value>\)'/);
  assert.match(cfg, /hover:\s*'rgb\(var\(--accent-hover-rgb\) \/ <alpha-value>\)'/);
  assert.match(cfg, /secondary:\s*'rgb\(var\(--accent-secondary-rgb\) \/ <alpha-value>\)'/);
  assert.match(cfg, /muted:\s*'var\(--accent-muted\)'/);
  assert.match(cfg, /'on-accent':\s*'var\(--accent-on-accent\)'/);
  assert.match(cfg, /'grad-from':\s*'var\(--accent-gradient-from\)'/);
  assert.match(cfg, /'grad-mid':\s*'var\(--accent-gradient-mid\)'/);
  assert.match(cfg, /'grad-to':\s*'var\(--accent-gradient-to\)'/);
});

test('modern skin: selector hooks match IagoInterface classes (lockstep)', () => {
  const css = read('src/index.css');
  const tsx = read('src/components/IagoInterface.tsx');
  assert.ok(!css.includes('bg-[#007AFF]'), 'stale iOS-blue selector hook in index.css');
  assert.ok(!/#007AFF|#0071E3/i.test(tsx), 'stale iOS-blue literal in IagoInterface.tsx');
  const hook = 'button[class~="bg-button-primary-bg"]';
  assert.ok(css.includes(hook), `index.css must select the send button via ${hook}`);
  assert.ok(tsx.includes('bg-button-primary-bg'), 'IagoInterface must carry the bg-button-primary-bg token');
  assert.ok(css.includes('[class*="bg-accent-primary/10"]'), 'bubble selector (light) not updated');
  assert.ok(css.includes('[class*="bg-accent-primary/20"]'), 'bubble selector (dark) not updated');
  assert.ok(tsx.includes('bg-accent-primary/10'), 'bubble class (light) missing in TSX');
  assert.ok(tsx.includes('bg-accent-primary/20'), 'bubble class (dark) missing in TSX');
  // Text-bearing bubble caps its gradient tail at the deep-amber text stop;
  // the send button keeps the full crimson tail (Validation amendment 2).
  assert.ok(css.includes('var(--accent-gradient-text-to)'), 'user bubble must end at --accent-gradient-text-to');
  // Exclusivity guard: the Settings-popup and ModelSelector window wrappers in
  // App.tsx DO carry data-interface-theme (App.tsx:446, :463 — "modern" when the
  // modern interface theme is active). The jelly rules stay off those windows
  // ONLY because their contents carry none of the hook classes. Assert it:
  for (const rel of [
    'src/components/SettingsPopup.tsx',
    'src/components/ModelSelectorWindow.tsx',
    'src/components/ui/toast.tsx', // ToastViewport
  ]) {
    const winSrc = read(rel);
    for (const hook of ['bg-button-primary-bg', 'bg-accent-primary/10', 'bg-accent-primary/20']) {
      assert.ok(!winSrc.includes(hook), `${rel} must not carry jelly hook class ${hook} (would receive the full jelly gradient)`);
    }
  }
});

test('index.css: no blue literals remain anywhere in the file', () => {
  assertNoBlueAccents('src/index.css');
});

test('IagoInterface.tsx: no blue accents remain', () => {
  assertNoBlueAccents('src/components/IagoInterface.tsx');
});

test('HelpSettings.tsx: no blue accents remain', () => {
  assertNoBlueAccents('src/components/settings/HelpSettings.tsx');
});

test('card color families live in ONE shared module, consumed by both settings files', () => {
  const shared = read('src/utils/cardColorFamilies.ts');
  assert.match(shared, /export const getBadgeStyle/);
  assert.match(shared, /export const getIconStyle/);
  assert.match(shared, /case 'gold':/);
  assert.match(shared, /case 'rose':/);
  assert.match(shared, /case 'stone':/);
  assert.ok(!/case 'blue':|case 'cyan':|case 'indigo':/.test(shared), 'shared module still has cool families');
  const help = read('src/components/settings/HelpSettings.tsx');
  const overlay = read('src/components/SettingsOverlay.tsx');
  assert.ok(help.includes("from '../../utils/cardColorFamilies'"), 'HelpSettings must import the shared module');
  assert.ok(overlay.includes("from '../utils/cardColorFamilies'"), 'SettingsOverlay must import the shared module');
  assert.ok(!/const getBadgeStyle|const getIconStyle/.test(help), 'HelpSettings still defines a local copy');
  assert.ok(!/const getBadgeStyle|const getIconStyle/.test(overlay), 'SettingsOverlay still defines a local copy');
});

test('settings surface: no blue accents remain', () => {
  assertNoBlueAccents('src/components/SettingsOverlay.tsx');
  assertNoBlueAccents('src/components/AboutSection.tsx');
  assertNoBlueAccents('src/components/settings/PhoneMirrorSettings.tsx');
});

test('Launcher + MeetingDetails: no blue accents remain', () => {
  assertNoBlueAccents('src/components/Launcher.tsx');
  assertNoBlueAccents('src/components/MeetingDetails.tsx');
});

// The Google "G" wordmark gradient is a third-party brand color, NOT the app
// accent — it is the single allowlisted blue in the codebase.
export const GOOGLE_G_ALLOW = 'from-blue-500 via-red-500 to-yellow-500';

test('small components: no blue accents remain (Google G wordmark allowlisted)', () => {
  assertNoBlueAccents('src/components/settings/Sidebar.tsx');
  assertNoBlueAccents('src/components/FollowUpEmailModal.tsx', [GOOGLE_G_ALLOW]);
  assertNoBlueAccents('src/components/dynamic-actions/DynamicActionCard.tsx');
  assertNoBlueAccents('src/components/Cropper.tsx');
  assertNoBlueAccents('src/components/ProfileIntelligenceSettings.tsx');
});

test('iOS-blue inline cluster: no blue accents remain', () => {
  assertNoBlueAccents('src/components/UpdateModal.tsx');
  assertNoBlueAccents('src/components/onboarding/PermissionsToaster.tsx');
  assertNoBlueAccents('src/components/onboarding/PermissionsOnboardingFull.tsx');
  assertNoBlueAccents('src/components/IagoInterfaceCard.tsx');
});

test('iago-browser popup: gold mini-theme, no blue accent', () => {
  const html = read('iago-browser/src/popup.html');
  assert.match(html, /--accent:\s*#F0A000/i);
  assert.match(html, /--accent-600:\s*#A55B00/i);
  assert.match(html, /--accent-hover:\s*#8F4E00/i);
  assert.ok(!/#3b82f6|#2563EB|rgba\(\s*59,\s*130,\s*246|rgba\(\s*30,\s*58,\s*138|rgba\(\s*96,\s*165,\s*250/i.test(html), 'blue accent left in popup.html');
});

test('ACCEPTANCE: zero blue accent literals/classes across src/ (Google G allowlisted)', () => {
  for (const rel of walkSources('src')) {
    assertNoBlueAccents(rel, rel.endsWith('FollowUpEmailModal.tsx') ? [GOOGLE_G_ALLOW] : []);
  }
  assertNoBlueAccents('tailwind.config.js');
  assertNoBlueAccents('iago-browser/src/popup.html');
});

test('ACCEPTANCE: no text-white on solid accent fills (dark theme needs near-black on gold)', () => {
  const SOLID_FILL_RE = /bg-(?:accent-primary|button-primary-bg)(?![\w/-])/;
  const offenders = [];
  for (const rel of walkSources('src')) {
    read(rel).split('\n').forEach((line, i) => {
      if (SOLID_FILL_RE.test(line) && line.includes('text-white')) {
        offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `use text-accent-on-accent on accent fills:\n${offenders.join('\n')}`);
});

test('ACCEPTANCE: no text-white on jelly-gradient fills (gradient-text rule)', () => {
  const offenders = [];
  for (const rel of walkSources('src')) {
    read(rel).split('\n').forEach((line, i) => {
      if (line.includes('from-accent-grad-from') && line.includes('text-white')) {
        offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `gradient-text rule violations:\n${offenders.join('\n')}`);
});
