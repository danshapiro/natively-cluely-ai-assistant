# Gold/Crimson Accent Rebrand (Token-Driven) Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Rebrand Iago's accent color scheme from blue to the icon-derived gold/crimson palette, with ALL accent colors flowing through the design-token system (zero hardcoded accent colors in components).

**Architecture:** Extend the existing CSS-variables (`src/index.css`) + `tailwind.config.js` token pattern with the missing semantic tokens (crimson secondary, on-accent text, hover, gradient stops, RGB channel triples for alpha-capable Tailwind classes), then migrate every hardcoded blue accent (Tailwind classes, hex literals, rgba literals, the "Modern Jelly" skin, inline-style token objects) to those tokens. The duplicated info-card "color family" switches collapse into one shared TS module. No new theming framework — this is a value swap plus tokenization of existing mechanisms.

**Tech Stack:** React/TSX + Tailwind CSS 3 (CSS-var-backed colors with `<alpha-value>`), plain CSS custom properties, `node --test` static source-text guard tests (repo convention — there is NO renderer test harness).

## Global Constraints

- Work in the worktree `/home/dan/code/iago/.worktrees/accent-gold-crimson`, branch `accent-gold-crimson`. Every command below assumes this CWD.
- WSL editing checkout. ALLOWED: `npm install`, `npm run build:electron`, `node --test` (targeted files + the SUITE REGRESSION PROTOCOL), `npx tsc --noEmit`, `npm run typecheck:electron`, `npm run build` (tsc + vite build). FORBIDDEN: `npm run dist`, `npm start`, `npm test` (plain — it NEVER terminates in WSL), `npm run test:ci` (transitively runs `npm test`), launching the app. Visual QA happens on Windows afterward via the manual checklist (Task 10).
- ERROR/STOP semantics untouched: all `red-*`/`rose-*` ERROR usages, `.stt-pulse-red`, validation errors, recording-stop button. Brand crimson `#B00000`/`#900000` is a distinct token from error red `#ef4444` — never merge or reuse one for the other. (Note: `rose-*` IS used as a *category* color by the approved warm rotation — that is allowed; only rose/red *error semantics* are untouchable.)
- WARNING amber semantics untouched: `bg-amber-500/10` callouts, `.stt-pulse-amber`, yellow permission warnings. Brand gold is for interactive elements; warnings remain iconed callouts.
- Do NOT touch: `electron/` main process, `electron/ThemeManager.ts`, `.worktrees/` (stale copies), `premium/` (verified empty), `native-module/` (verified zero color surface), `electron/services/phoneMirrorClient.ts` (separate teal mini-theme — recorded as out of scope in Task 10 recap).
- No functional/behavioral changes — purely visual + refactor. Preserve each element's alpha/opacity/lightness structure (e.g. `blue-500/10` → gold equivalent at `/10`).
- Commit style: conventional commits, each with the trailer used by this repo (see "Commit trailer" below). One focused commit per task. Do not commit scratch files (`/tmp` artifacts, `.tap` files). This workflow explicitly mandates per-task commits on this branch (overrides the AGENTS.md "do not commit unless asked" default — the user asked via this workflow).
- All file:line anchors below were re-verified 2026-07-25 on `accent-gold-crimson` @ `306f25b`. **Re-anchor by content before each edit**: grep for the verbatim OLD string; if a line number drifted, the string is the anchor. If an OLD string cannot be found at all, STOP and report rather than guessing.
- Tests importing `dist-electron` require `npm run build:electron` first. The guard-test file created by this plan is a pure source-text test (no build needed to run it alone).

### Commit trailer (every commit)

```
🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
```

### SUITE REGRESSION PROTOCOL (referenced by name in tasks)

Baseline is captured once in Task 1 Step 0 — as the **UNION of TWO sweep runs'** failure-name lists (validation ran the sweep 3x on the clean tree: one flaky name failed in only 1 of 3 runs, so a single-run baseline can false-red). To run the protocol:

```bash
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
grep '^not ok' /tmp/sweep.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
# If comm -13 is NON-empty: re-run the sweep once (same command) into /tmp/sweep2.tap,
# extract /tmp/sweep2-failures.txt the same way, and comm -13 against the baseline again.
# Only names present in BOTH post-change runs count as NEW failures.
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
```

Rules (all load-bearing, VALIDATION-VERIFIED 2026-07-25, 3x on the clean tree):
1. `npm test` is forbidden — it never terminates in WSL.
2. Exclude `IntelligenceEngineScreenContext.test.mjs` from the sweep; run it alone with `--test-force-exit`.
3. NEVER apply `--test-force-exit` to the full sweep (it silently drops whole files' TAP output — false green).
4. PASS = the `comm -13` output is empty (or, after the mandated single re-run, no name appears in BOTH post-change runs) AND the excluded file passes. Main carries ~120 pre-existing top-level `not ok`; only NEW failing names count. Note: "~120" counts top-level `^not ok` lines, NOT the TAP `# fail` subtest counter (which reads ~222). Reference run (validation measurement): `1..1482`, 4309 tests, ~25s, baseline 120-121 names.
5. Known flaky name (failed in 1 of 3 validation runs; absorbed by the union baseline + re-run rule — never treat it alone as a regression): `LocalWhisperSTT.waitForDrain (fixture-smoke tail-segment-loss fix)`.

---

## The Palette (FINAL, user-approved)

| Token role | Dark theme (`:root` default) | Light theme (`[data-theme='light']`) |
|---|---|---|
| Primary accent | Gold `#F0A000` | Deeper amber `#A55B00` |
| Text on filled accent surfaces | Near-black `#1A1A1A` (white-on-gold fails WCAG) | White `#FFFFFF` (on `#A55B00`) |
| Secondary accent / gradient partner | Crimson `#B00000` | Crimson `#900000` |
| Accent hover | `#D98F00` | `#8F4E00` |
| Accent muted/alpha variants | gold at the same alphas blue used | same rule |
| 'Modern Jelly' gradient stops (see amendment 2 for text-bearing surfaces) | `#F0B010` → `#E08000` → `#B00000` | same (theme-invariant) |

**Validation amendments (2026-07-25)** — two contrast-forced deviations from the originally-approved values (measured, not stylistic; recorded here so the deviation from the approved palette is transparent):
1. **Light accent pair deepened** `#C87000`/`#B36400` -> **`#A55B00`/`#8F4E00`** (rgb triples `200 112 0` -> `165 91 0`, `179 100 0` -> `143 78 0`): white on the originally-approved `#C87000` measured **3.64:1** and on hover `#B36400` **4.43:1** — both fail the 4.5:1 AA bar this plan itself claims to meet; light links at `#C87000` measured 2.79-3.48 vs the old blue's 4.75-4.95. Verified replacements: white on `#A55B00` = **5.13**, on `#8F4E00` = **6.45**; `#A55B00` links on light cards = **4.73-4.91** (restores old-blue parity), marginal **3.93** only on the darkest modern-light card stop (eyeball it in QA). NOT deepened: light `--accent-secondary` `#900000`/`144 0 0`, light on-accent `#FFFFFF`, the theme-invariant gradient/glow vars, and the light overlay wash tints (`rgba(200,112,0,a)`/`rgba(150,84,0,a)` borders + warm-tinted whites — low-alpha lightness-derived washes, not text-bearing fills; they deliberately keep the original channels).
2. **Jelly text-tail split**: `#1A1A1A` on the crimson bottom stop `#B00000` measured **2.36:1**, and multiline user-bubble text spans the full 160deg gradient. Text-bearing jelly surfaces (the user bubble) now cap the gradient tail at deep amber via new theme-invariant tokens `--accent-gradient-text-to: #D66600` / `--accent-gradient-hover-text-to: #E06A10` (`#1A1A1A` stays >= **4.77:1** / **5.17:1**); the icon-only send button keeps the full crimson tail (its 30-70% band clears the 3:1 non-text bar).

Derived values chosen by this plan (anchor hues above are fixed; derivations are adjustable only for contrast):
- Jelly hover gradient: `#F5C030` → `#F09010` → `#C81010` (lightened, mirrors the old cobalt hover lift).
- Glow color (box-shadow halos, old `rgba(37,99,235,α)`): `rgb(224 128 0 / α)` (`#E08000` channels), theme-invariant like the old blue glow.
- Modern-skin focus ring: `#F0B010` (~3.5:1 against the lightest slate stop `rgba(90,90,108,0.88)` — replaces `#8FB4F7`, which existed only to clear WCAG 2.2 SC 2.4.11's 3:1).
- Button tokens (dark): bg `#E08000`, hover `#F0A000` (preserves the current dark "hover lightens" direction). Light: bg `#A55B00`, hover `#8F4E00` (preserves "hover darkens"; white text measures 5.13 / 6.45 — see Validation amendments).
- Text-bearing jelly tail cap (Validation amendment 2): `--accent-gradient-text-to: #D66600` (default) / `--accent-gradient-hover-text-to: #E06A10` (hover) — the user bubble's gradient ends here so `#1A1A1A` stays >= 4.77:1 / 5.17:1 to the bubble's bottom edge; the icon-only send button keeps the full crimson tail (`--accent-gradient-to`/`--accent-gradient-hover-to`).
- Disabled button derivations (dark, same alphas as the blue originals): bg/shadow `rgba(120, 53, 15, 0.3)` (amber-900/30), border `rgba(146, 64, 14, 0.3)` (amber-800/30), text `rgba(240, 176, 16, 0.4)`.
- Light-theme blue-tinted overlay whites become warm-tinted equivalents by swapping the R and B channels (preserves lightness exactly); `rgba(30,64,175,α)` (blue-800 tint) becomes `rgba(150,84,0,α)`; `rgba(37,99,235,α)` becomes `rgba(200,112,0,α)`.

## Canonical warm-rotation mapping (info-card categories, user-approved decision 3)

| Old family | New family | Class treatment |
|---|---|---|
| blue | **gold** | accent tokens: `bg-accent-primary/10 text-accent-primary border-accent-primary/20` (etc.) |
| cyan | **orange** | `orange-*` Tailwind classes at same alphas |
| indigo | **rose** | `rose-*` Tailwind classes at same alphas |
| sky | **stone** | `stone-*` Tailwind classes at same alphas |

Two documented exceptions (distinctness/UX, decided by this plan):
1. **Toggle ON-states never use stone** — a gray ON-state reads as OFF. The sky-family *mouse-passthrough feature* in `SettingsOverlay.tsx` (toggle + its callout) maps sky → **orange** instead (Task 5).
2. **When the target family already exists in the same lookup**, fall back to the next free warm family. In HelpSettings' 9-member `t` object, `rose` and `amber` already exist, so there: blue → gold, indigo → **orange**, sky → **stone** (Task 4).

## Token reference (produced by Task 1, consumed by every later task)

| CSS variable | Dark value | Light value | Tailwind class stem |
|---|---|---|---|
| `--accent-primary` | `#F0A000` | `#A55B00` | (hex var — direct CSS/inline-style consumers) |
| `--accent-rgb` | `240 160 0` | `165 91 0` | `accent-primary` → `bg/text/border/ring/shadow/from/to-accent-primary[/α]` |
| `--accent-hover` / `--accent-hover-rgb` | `#D98F00` / `217 143 0` | `#8F4E00` / `143 78 0` | `accent-hover` |
| `--accent-secondary` / `--accent-secondary-rgb` | `#B00000` / `176 0 0` | `#900000` / `144 0 0` | `accent-secondary` (**re-pointed** — was the muted wash) |
| `--accent-muted` | `rgba(240, 160, 0, 0.15)` | `rgba(165, 91, 0, 0.10)` | `accent-muted` (new class name for the wash) |
| `--accent-on-accent` | `#1A1A1A` | `#FFFFFF` | `accent-on-accent` (text on filled accent) |
| `--accent-gradient-from/mid/to` | `#F0B010`/`#E08000`/`#B00000` | inherited (same) | `accent-grad-from/mid/to` (gradient stops) |
| `--accent-gradient-hover-from/mid/to` | `#F5C030`/`#F09010`/`#C81010` | inherited | (CSS-only, Modern skin) |
| `--accent-gradient-text-to` | `#D66600` | inherited | (CSS-only — text-bearing jelly surfaces cap the tail here; see Validation amendment 2) |
| `--accent-gradient-hover-text-to` | `#E06A10` | inherited | (CSS-only — hover twin of the text-tail cap) |
| `--accent-glow-rgb` | `224 128 0` | inherited | (used via arbitrary values: `shadow-[..._rgb(var(--accent-glow-rgb)/0.35)]`) |

Inline styles use `var(--accent-primary)` / `rgb(var(--accent-rgb) / 0.15)` — CSS vars work in React inline styles and SVG fills.

**Guard-test file (grown incrementally by every task):** `electron/audio/__tests__/AccentGoldCrimson.test.mjs` — pure source-text assertions, modeled on `electron/audio/__tests__/DynamicActionCardTextContrast.test.mjs` (the repo's established pattern; renderer TSX has no vitest/jest harness). It lives in `electron/audio/__tests__/` so the covered-suite globs pick it up. Run it alone with `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs` (no build needed).

## File structure

| File | Responsibility |
|---|---|
| `src/index.css` | THE token home: `:root` (dark), `[data-theme='light']`, Modern Jelly skin, `.ai-response-card` links, overlay utility classes |
| `tailwind.config.js` | Maps semantic class names → CSS vars (alpha-capable via `<alpha-value>`) |
| `src/utils/cardColorFamilies.ts` | **NEW** — the ONE home for the info-card color-family lookup (`getBadgeStyle`, `getIconStyle`) |
| `electron/audio/__tests__/AccentGoldCrimson.test.mjs` | **NEW** — static source guards: token values, lockstep CSS-selector↔TSX coupling, no-blue-literal sweeps |
| `docs/plans/verification/2026-07-25-accent-gold-crimson-manual-checklist.md` | **NEW** (Task 10) — Windows visual QA checklist (contrast can't be asserted by source-text tests) |
| 17 component files under `src/` + `iago-browser/src/popup.html` | Migrated consumers (each listed in its task) |

---

### Task 1: Core token layer — gold/crimson tokens in `src/index.css` + `tailwind.config.js`

**Files:**
- Create: `electron/audio/__tests__/AccentGoldCrimson.test.mjs`
- Modify: `src/index.css:57-58, 99-100, 109-115, 128, 148, 160-162, 166-187, 197-199`
- Modify: `tailwind.config.js:23-26`
- Modify: every `src/**/*.tsx` line using the Tailwind class `accent-secondary` (grep in Step 5 stays authoritative; validation found 8 occurrences across 5 consumer files): `src/components/SettingsOverlay.tsx`, `src/components/Launcher.tsx`, `src/components/settings/IntelligenceSettings.tsx`, `src/components/settings/AIProvidersSettings.tsx`, `src/components/settings/ModesSettings.tsx`
- Modify (Step 5 text-white sweep, FIX-NOW subset only): `src/components/MeetingChatOverlay.tsx:180`, `src/components/settings/IntelligenceSettings.tsx:541, 698`, `src/components/settings/AIProvidersSettings.tsx:895, 1272`

**Interfaces:**
- Consumes: nothing (first task).
- Produces: every CSS variable and Tailwind class stem in the "Token reference" table above. Later tasks write classes like `bg-accent-primary/10`, `text-accent-on-accent`, `hover:bg-accent-hover`, `from-accent-grad-from`, and inline `var(--accent-primary)` / `rgb(var(--accent-rgb) / α)` — all defined here. The `*-rgb` channel triples MUST stay in sync with their hex twins (dark AND light) or Tailwind classes and CSS consumers will disagree.

- [ ] **Step 0: One-time environment setup + regression baseline (clean tree, BEFORE any edit)**

```bash
cd /home/dan/code/iago/.worktrees/accent-gold-crimson
git branch --show-current   # must print: accent-gold-crimson
git status --porcelain      # must be empty (baseline needs a clean tree)
ls node_modules >/dev/null 2>&1 || npm install
npm run build:electron      # populate/refresh dist-electron for compiled-import tests

# Capture the pre-existing failure baseline for the Suite Regression Protocol.
# Validation ran this sweep 3x on the clean tree: one flaky name failed in only
# 1 of 3 runs (see protocol rule 5), so a single-run baseline can false-red.
# Capture the baseline as the UNION of TWO runs' failure-name lists.
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline-a.tap 2>&1 || true
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline-b.tap 2>&1 || true
grep -h '^not ok' /tmp/test-baseline-a.tap /tmp/test-baseline-b.tap | sed 's/^not ok [0-9]* - //' | sort -u > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # expect ~120-121
```

Expected: baseline file exists with ~120-121 lines (validation reference: `1..1482`, 4309 tests, ~25s per run, 120-121 failure names). Note: "~120" counts top-level `^not ok` lines, NOT the TAP `# fail` subtest counter (which reads ~222). `/tmp` artifacts are never committed.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/AccentGoldCrimson.test.mjs` with exactly:

```mjs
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: FAIL — 4 failing tests (tokens not yet defined; blue values still present).

- [ ] **Step 3: Rewrite the dark `:root` accent tokens in `src/index.css`**

Replace lines 57-58 (anchor: `--accent-primary: #3b82f6;`):

```css
  --accent-primary: #3b82f6;
  --accent-muted: rgba(59, 130, 246, 0.15);
```

with:

```css
  /* ── Accent (icon-derived gold/crimson) ──
     Hex vars feed direct CSS/inline-style consumers; the *-rgb channel
     triples MUST stay in sync with them (dark AND light) — they back
     Tailwind's <alpha-value> classes (see tailwind.config.js). */
  --accent-primary: #F0A000;
  --accent-hover: #D98F00;
  --accent-secondary: #B00000; /* brand crimson — distinct from error red #ef4444 */
  --accent-muted: rgba(240, 160, 0, 0.15);
  --accent-on-accent: #1A1A1A; /* text on filled gold surfaces — white fails WCAG on gold */
  --accent-rgb: 240 160 0;
  --accent-hover-rgb: 217 143 0;
  --accent-secondary-rgb: 176 0 0;
  /* 'Modern Jelly' gradient + glow — theme-invariant (same stops in light) */
  --accent-gradient-from: #F0B010;
  --accent-gradient-mid: #E08000;
  --accent-gradient-to: #B00000;
  --accent-gradient-hover-from: #F5C030;
  --accent-gradient-hover-mid: #F09010;
  --accent-gradient-hover-to: #C81010;
  /* Text-bearing surfaces cap the tail at deep amber — #1A1A1A stays
     >=4.77:1 (default) / 5.17:1 (hover); the icon-only send button keeps
     the full crimson tail (3:1 non-text bar). */
  --accent-gradient-text-to: #D66600;
  --accent-gradient-hover-text-to: #E06A10;
  --accent-glow-rgb: 224 128 0;
```

Replace lines 99-100 (anchor: `--overlay-action-primary-bg: rgba(37, 99, 235,`):

```css
  --overlay-action-primary-bg: rgba(224, 128, 0, calc(0.06 + (var(--overlay-strength) * 0.10)));
  --overlay-action-primary-hover-bg: rgba(224, 128, 0, calc(0.10 + (var(--overlay-strength) * 0.14)));
```

Replace lines 110-115 (anchor: `--btn-primary-bg: #2563EB;`):

```css
  --btn-primary-bg: #E08000; /* deep gold (was blue-600) */
  --btn-primary-hover: #F0A000; /* gold (was blue-500) */
  --btn-primary-disabled-bg: rgba(120, 53, 15, 0.3); /* amber-900/30 */
  --btn-primary-disabled-border: rgba(146, 64, 14, 0.3); /* amber-800/30 */
  --btn-primary-disabled-text: rgba(240, 176, 16, 0.4); /* gold highlight /40 */
  --btn-primary-shadow-color: rgba(120, 53, 15, 0.3); /* amber-900/30 */
```

- [ ] **Step 4: Rewrite the `[data-theme='light']` block tokens**

Line 128 doc comment (anchor: `6. Accent: blue-600 (#2563EB)`), replace with:

```css
       6. Accent: deep amber (#A55B00) — warm, accessible, not electric
```

Line 148 (anchor: `--bg-item-active:    rgba(37, 99, 235, 0.09);`):

```css
  --bg-item-active:    rgba(165, 91, 0, 0.09); /* Warm-tinted selection (Linear/Notion style) */
```

Lines 160-162 (anchor: `--accent-primary:    #2563EB;`), replace the two accent lines with:

```css
  /* ── Accent ── */
  --accent-primary:    #A55B00;   /* deep amber — accessible, warm            */
  --accent-hover:      #8F4E00;
  --accent-secondary:  #900000;   /* brand crimson (light) */
  --accent-muted:      rgba(165, 91, 0, 0.10);
  --accent-on-accent:  #FFFFFF;   /* white passes on #A55B00 fills (5.13:1; hover #8F4E00: 6.45:1) */
  --accent-rgb: 165 91 0;
  --accent-hover-rgb: 143 78 0;
  --accent-secondary-rgb: 144 0 0;
```

(Gradient + glow vars inherit from `:root` — do NOT redeclare them here.)

Lines 168-187 — retint the light overlay system from cool to warm at IDENTICAL alphas. Replace ONLY these value lines (174, 176, 179, 185 and the neutral 168 stay untouched):

```css
  --overlay-border:          rgba(200, 112, 0, calc(0.08 + (var(--overlay-strength) * 0.08)));
  --overlay-border-soft:     rgba(150, 84, 0, calc(0.06 + (var(--overlay-strength) * 0.07)));
  --overlay-panel-bg:        rgb(247 228 214 / calc(0.085 + (var(--overlay-strength) * 0.915)));
  --overlay-pill-bg:         rgb(250 234 221 / calc(0.075 + (var(--overlay-strength) * 0.905)));
  --overlay-chip-bg:         rgb(255 251 248 / calc(0.055 + (var(--overlay-strength) * 0.845)));
  --overlay-input-bg:        rgb(255 251 248 / calc(0.065 + (var(--overlay-strength) * 0.875)));
  --overlay-input-focus-bg:  rgba(255, 246, 239, 0.46);
  --overlay-control-bg:      rgb(255 251 248 / calc(0.06 + (var(--overlay-strength) * 0.86)));
  --overlay-code-bg:         rgb(255 249 245 / calc(0.06 + (var(--overlay-strength) * 0.88)));
  --overlay-code-border:     rgba(150, 84, 0, calc(0.07 + (var(--overlay-strength) * 0.08)));
  --overlay-code-header-bg:  rgb(255 244 236 / calc(0.08 + (var(--overlay-strength) * 0.88)));
  --overlay-inline-code-bg:  rgba(254, 234, 219, 0.42);
  --overlay-icon-bg:         rgb(255 251 248 / calc(0.055 + (var(--overlay-strength) * 0.825)));
  --overlay-icon-border:     rgba(150, 84, 0, calc(0.07 + (var(--overlay-strength) * 0.08)));
  --overlay-divider:         rgba(150, 84, 0, calc(0.08 + (var(--overlay-strength) * 0.08)));
```

(Derivation rule, for reviewers: blue-tinted whites got their R and B channels swapped — `rgb(214 228 247)` → `rgb(247 228 214)` — preserving lightness exactly; `rgba(37,99,235,α)` → `rgba(200,112,0,α)`; `rgba(30,64,175,α)` → `rgba(150,84,0,α)`. Also update the comment on line 167 from "Frosted white glass" context if it mentions blue — it does not, leave it. These wash tints deliberately keep the original 200/112/0-family channels after the 2026-07-25 light-accent deepening — they are low-alpha lightness-derived washes, not text-bearing accent fills; see Validation amendments.)

Lines 198-199 (anchor: `--btn-primary-bg: #2563EB; /* blue-600 */`):

```css
  --btn-primary-bg: #A55B00;
  --btn-primary-hover: #8F4E00;
```

- [ ] **Step 5: Update `tailwind.config.js` accent mapping**

Caution: `tailwind.config.js` line 1 carries a stray ESM `export const content = [...]` (jiti-tolerated) that includes `public/index.html` and drifts from `module.exports.content` — leave it alone; this task edits only `theme.extend.colors`.

Replace lines 23-26 (anchor: `accent: {`):

```js
        accent: {
          primary: 'rgb(var(--accent-rgb) / <alpha-value>)',
          hover: 'rgb(var(--accent-hover-rgb) / <alpha-value>)',
          secondary: 'rgb(var(--accent-secondary-rgb) / <alpha-value>)',
          muted: 'var(--accent-muted)',
          'on-accent': 'var(--accent-on-accent)',
          'grad-from': 'var(--accent-gradient-from)',
          'grad-mid': 'var(--accent-gradient-mid)',
          'grad-to': 'var(--accent-gradient-to)',
        },
```

**IMPORTANT — `accent-secondary` re-point:** the old mapping aliased `accent-secondary` → `--accent-muted` (a wash). It now means crimson. Fix every existing consumer in the same commit:

```bash
grep -rn "accent-secondary" src/ --include='*.tsx' --include='*.ts'
```

These sites used `accent-secondary` in its OLD meaning (the muted wash); under the re-point they must move to wash/hover/ring-appropriate tokens, NOT inherit crimson. Validation grep found 8 occurrences (the grep stays authoritative — apply the table, and if it surfaces new hits, map them by the same intent rule and note them in the commit body):

| File:line | Old | New |
|---|---|---|
| `src/components/SettingsOverlay.tsx:2059` | `hover:bg-accent-secondary` | `hover:bg-accent-hover` (solid accent button — same intent as AIProvidersSettings:1272; this matches the verbatim OLD string Task 5 Step 3 expects for this line, whose rest is finished there) |
| `src/components/Launcher.tsx:374` | `selection:bg-accent-secondary/30` | `selection:bg-accent-primary/30` |
| `src/components/settings/IntelligenceSettings.tsx:466, 487, 608` | `hover:text-accent-secondary` | `hover:text-accent-hover` |
| `src/components/settings/AIProvidersSettings.tsx:1272` | `hover:bg-accent-secondary` | `hover:bg-accent-hover` |
| `src/components/settings/ModesSettings.tsx:668, 688` | `focus:ring-accent-secondary` | `focus:ring-accent-primary` |

Also sweep existing solid accent fills that pair `text-white` (dark theme now needs near-black on gold):

```bash
grep -rn "bg-accent-primary" src/ --include='*.tsx' | grep "text-white"
grep -rn "button-primary-bg" src/ --include='*.tsx' | grep "text-white"
```

For each hit where `bg-accent-primary` / `bg-button-primary-bg` is a SOLID fill (no `/alpha` suffix) on the same element as `text-white`: change `text-white` → `text-accent-on-accent`. Validation ran the first grep on the clean tree: it returns exactly **13 hits across 6 files** (the second grep returns none — `bg-button-primary-bg` does not exist until Task 2 introduces it, already paired with `text-accent-on-accent`). Their disposition (the grep stays authoritative — any hit beyond these 13 is fixed now and listed in the commit body):

**DEFER — do NOT touch these lines in this task; later tasks rewrite them and their verbatim OLD anchors still contain `text-white` (editing them here would break those anchors under the STOP rule):**

| Hit | Rewritten by |
|---|---|
| `src/components/SettingsOverlay.tsx:279` and `src/components/settings/HelpSettings.tsx:582` | Task 3 (the duplicated `getBadgeStyle` selected-item branch — both local copies are deleted and replaced by the shared module, which uses `text-accent-on-accent`) |
| `src/components/SettingsOverlay.tsx:2059, 2202` | Task 5 Step 3 |
| `src/components/settings/HelpSettings.tsx:257, 303, 1980` | Task 4 Step 4 (rows listed there) |
| `src/components/MeetingDetails.tsx:1365` | Task 6 Step 4 (row listed there) |

**FIX NOW — edit in this task and stage in Step 8:**

| Hit | Edit |
|---|---|
| `src/components/settings/IntelligenceSettings.tsx:541, 698` | `text-white` → `text-accent-on-accent` |
| `src/components/settings/AIProvidersSettings.tsx:895, 1272` | `text-white` → `text-accent-on-accent` |
| `src/components/MeetingChatOverlay.tsx:180` | `text-white` → `text-accent-on-accent` (user chat bubble; this file appears in NO other task — it is handled entirely here) |

- [ ] **Step 6: Run the guard test to verify it passes**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: PASS (4 tests).

- [ ] **Step 7: Typecheck + SUITE REGRESSION PROTOCOL**

```bash
npx tsc --noEmit
```
Expected: exit 0 (or only pre-existing errors — if any appear, verify they exist on a clean `git stash` tree before proceeding).

Run the SUITE REGRESSION PROTOCOL (see Global Constraints). Expected: `comm -13` output empty; excluded file passes.

- [ ] **Step 8: Commit**

```bash
git add src/index.css tailwind.config.js electron/audio/__tests__/AccentGoldCrimson.test.mjs src/components/SettingsOverlay.tsx src/components/Launcher.tsx src/components/MeetingChatOverlay.tsx src/components/settings/IntelligenceSettings.tsx src/components/settings/AIProvidersSettings.tsx src/components/settings/ModesSettings.tsx
git commit -m "feat(theme): retoken accent layer to gold/crimson with alpha-capable semantic classes

Dark gold #F0A000 / light amber #A55B00, crimson secondary, on-accent
text token, hover token, jelly gradient stops, and RGB channel triples
so Tailwind accent classes support /alpha modifiers. Re-points
accent-secondary from the muted wash to crimson (wash now lives at
accent-muted) and retints the light overlay system warm at identical
alphas. Fixes white-on-gold text on solid accent fills in
IntelligenceSettings (541, 698), AIProvidersSettings (895, 1272), and
MeetingChatOverlay (180): text-white -> text-accent-on-accent.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

(Only add the six consumer TSX files Step 5's greps actually touched — the accent-secondary table plus the FIX-NOW text-white table are the validation-verified set; the greps stay authoritative. The DEFER text-white hits are untouched in this task, so the tree stays clean for later tasks' verbatim OLD anchors.)

---

### Task 2: Modern Jelly skin recolor + `IagoInterface.tsx` lockstep rename

The Modern skin's attribute selectors match LITERAL Tailwind class strings in `IagoInterface.tsx`. Renaming a TSX class without updating its selector silently kills the skin (no compile error, no runtime error). CSS and TSX MUST change in the same commit.

**Files:**
- Modify: `src/index.css:289-294, 373-378, 404-442, 770-825, 827-862` (+ stale blue comments at 397, 737, 1173 if worded "blue")
- Modify: `src/components/IagoInterface.tsx:592-593, 1459, 6913, 6932`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): `--accent-gradient-from/mid/to`, `--accent-gradient-hover-from/mid/to`, `--accent-glow-rgb`, `--accent-on-accent`, `--accent-primary`, Tailwind stems `accent-primary`, `accent-hover`, `accent-on-accent`, `button-primary-bg`, `button-primary-hover`.
- Produces: the lockstep class-hook contract — `IagoInterface.tsx` carries the exact class tokens `bg-button-primary-bg`, `bg-accent-primary/10`, `bg-accent-primary/20`, and `src/index.css` selects on exactly those strings. Task 10's sweep relies on zero blue literals remaining in `index.css`.

- [ ] **Step 1: Extend the guard test (failing)**

Append to `electron/audio/__tests__/AccentGoldCrimson.test.mjs`:

```mjs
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
```

(Note: `UpdateModal.tsx`'s `bg-button-primary-bg` (Task 8) is currently dead code — its only consumer `UpdateBanner` is rendered nowhere — and it is covered by this exclusivity-guard discipline.)

```mjs
test('index.css: no blue literals remain anywhere in the file', () => {
  assertNoBlueAccents('src/index.css');
});

test('IagoInterface.tsx: no blue accents remain', () => {
  assertNoBlueAccents('src/components/IagoInterface.tsx');
});
```

- [ ] **Step 2: Run to verify the 3 new tests fail**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: FAIL — the 3 new tests (Task 1's 4 still pass).

- [ ] **Step 3: Recolor `.ai-response-card` link rules (index.css 289-294 and 373-378)**

```css
[data-theme='light'] [data-interface-theme="default"] .ai-response-card a {
  color: var(--accent-primary) !important;
}

[data-theme='dark'] [data-interface-theme="default"] .ai-response-card a {
  color: var(--accent-gradient-from) !important; /* lightened gold — dark-mode link */
}
```

```css
[data-theme='light'] [data-interface-theme="modern"] .ai-response-card a {
  color: var(--accent-primary) !important;
}

[data-theme='dark'] [data-interface-theme="modern"] .ai-response-card a {
  color: #F0C020 !important; /* extra-lifted gold — readable on the modern slate surface */
}
```

- [ ] **Step 4: Update the Modern token override sub-block (index.css 404-442)**

Inside the `[data-interface-theme="modern"], [data-theme='light'] [data-interface-theme="modern"] { ... }` block: after the `--overlay-text-strong: #ffffff;` line (411), add:

```css
  /* Jelly gradient fills are gold-topped in BOTH themes — force dark text */
  --accent-on-accent: #1A1A1A;
```

Replace the focus-ring comment + value at 434-441 (anchor: `--accent-primary: #8FB4F7;`) with:

```css
  /* Focus ring — lifted gold to clear WCAG 2.2 SC 2.4.11 (3:1) against the
     LIGHTEST gradient stop rgba(90,90,108,0.88) (top-left of the panel),
     not just the dark stops. Brand gold #F0A000 measures ~3.1:1 there;
     #F0B010 measures ~3.5:1 worst-case while staying in the same hue
     family. Scoped via the [data-interface-theme] attribute selector.
     NOTE: the Settings-popup and ModelSelector window wrappers in App.tsx
     (lines 446 and 463) DO carry data-interface-theme="modern" when the
     modern interface theme is active — this override reaches those
     windows too. The jelly gradient rules stay off them only because
     their contents (SettingsPopup, ModelSelectorWindow, ToastViewport)
     carry none of the jelly hook classes; the lockstep guard test
     asserts that invariant. Only the Launcher window is truly outside
     the attribute scope. */
  --accent-primary: #F0B010;
  --accent-rgb: 240 176 16;
```

- [ ] **Step 5: Recolor the primary send button rules (index.css 770-825)**

Replace the whole 770-825 range with (structure identical; only selector hook, gradient stops, and glow colors change):

```css
/* Primary send button — Tailwind `bg-button-primary-bg` class is the
   selector hook (renamed in lockstep from the old hardcoded iOS-blue
   arbitrary-value class in IagoInterface.tsx; no literal here — this
   file's sweep test scans comments too); replace the flat fill with the
   gold/crimson 160deg gradient, deeper outer glow, so it stays
   unmistakably the primary action. */
[data-interface-theme="modern"] button[class~="bg-button-primary-bg"] {
  background: linear-gradient(160deg,
      var(--accent-gradient-from) 0%,
      var(--accent-gradient-mid) 50%,
      var(--accent-gradient-to) 100%
    ) !important;
  border: 1px solid rgba(255, 255, 255, 0.20) !important;
  box-shadow:
    0 8px 20px rgb(var(--accent-glow-rgb) / 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.30),
    0 0 0 0.5px rgba(255, 255, 255, 0.10) !important;
  position: relative;
  overflow: hidden;
  transition: transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1),
              box-shadow 0.18s ease-out,
              background 0.18s ease-out !important;
}

/* Brighter, denser gloss strip on the primary action — reads as "wet". */
[data-interface-theme="modern"] button[class~="bg-button-primary-bg"]::before {
  content: '';
  position: absolute;
  inset: 2px 4px auto 4px;
  height: 45%;
  border-radius: inherit;
  background: linear-gradient(to bottom,
      rgba(255, 255, 255, 0.70) 0%,
      rgba(255, 255, 255, 0.05) 100%
    );
  filter: blur(0.5px);
  pointer-events: none;
  z-index: 0;
}

[data-interface-theme="modern"] button[class~="bg-button-primary-bg"]:hover {
  background: linear-gradient(160deg,
      var(--accent-gradient-hover-from) 0%,
      var(--accent-gradient-hover-mid) 50%,
      var(--accent-gradient-hover-to) 100%
    ) !important;
  transform: translateY(-1px);
  box-shadow:
    0 10px 26px rgb(var(--accent-glow-rgb) / 0.45),
    inset 0 1px 0 rgba(255, 255, 255, 0.40),
    0 0 0 0.5px rgba(255, 255, 255, 0.16) !important;
}

[data-interface-theme="modern"] button[class~="bg-button-primary-bg"]:active {
  transform: translateY(0) scale(0.96);
  box-shadow:
    inset 0 1px 3px rgba(0, 0, 0, 0.25),
    0 2px 6px rgb(var(--accent-glow-rgb) / 0.32) !important;
}
```

- [ ] **Step 6: Recolor the user chat-bubble rules (index.css 827-862)**

Replace 827-862 with:

```css
/* User chat-message bubble — the question card the user types.
   Targets Tailwind `bg-accent-primary/10` (light) / `bg-accent-primary/20`
   (dark) (renamed in lockstep from the old blue-family /10 and /20
   classes in IagoInterface.tsx — no literals here; the sweep test scans
   comments too) so the bubble adopts the send button's gold jelly
   identity. TEXT-BEARING surface: multiline bubble text spans the full
   160deg gradient, and #1A1A1A on the crimson stop #B00000 measures
   2.36:1 — so the bubble's tail is capped at the deep-amber text stop
   (--accent-gradient-text-to; #1A1A1A stays >=4.77:1). Only the
   icon-only send button keeps the full crimson tail. If a :hover
   gradient rule is ever added here, it must end at
   var(--accent-gradient-hover-text-to) (#1A1A1A >=5.17:1). */
[data-interface-theme="modern"] [class*="bg-accent-primary/10"],
[data-interface-theme="modern"] [class*="bg-accent-primary/20"] {
  background: linear-gradient(160deg,
      var(--accent-gradient-from) 0%,
      var(--accent-gradient-mid) 50%,
      var(--accent-gradient-text-to) 100%
    ) !important;
  border-color: rgba(255, 255, 255, 0.20) !important;
  color: var(--accent-on-accent) !important;
  box-shadow:
    0 8px 20px rgb(var(--accent-glow-rgb) / 0.35),
    inset 0 1px 0 rgba(255, 255, 255, 0.20),
    0 0 0 0.5px rgba(255, 255, 255, 0.08) !important;
  position: relative;
  overflow: hidden;
}

[data-interface-theme="modern"] [class*="bg-accent-primary/10"]::before,
[data-interface-theme="modern"] [class*="bg-accent-primary/20"]::before {
  content: '';
  position: absolute;
  inset: 2px 4px auto 4px;
  height: 45%;
  border-radius: inherit;
  background: linear-gradient(to bottom,
      rgba(255, 255, 255, 0.70) 0%,
      rgba(255, 255, 255, 0.05) 100%
    );
  filter: blur(0.5px);
  pointer-events: none;
  z-index: 0;
}
```

Do NOT touch the emerald/yellow/orange/rose/amber/red `[class*=...]` rules at 869-1004 (status semantics — decisions 1-2).

Also fix stale blue wording in comments at lines 397, 737, 828 (828 already rewritten above), and 1173. Rule: any comment containing a blue class string or blue hex literal MUST be reworded (this task's sweep test scans comments too). Specifically, line 1173's `/* DynamicActionCard primary-suggestion accent - was a hardcoded bg-blue-500/8. */` becomes:

```css
/* DynamicActionCard primary-suggestion accent - token-backed (see --overlay-action-primary-bg). */
```

For 397 and 737, keep the meaning but drop any blue class/hex mention (plain words like "blue" in prose are harmless; literal class names like `bg-blue-500/10` or hexes are not).

- [ ] **Step 7: Lockstep TSX edits in `src/components/IagoInterface.tsx`**

Line 592 (anchor: `'bg-blue-500/10 backdrop-blur-md`):

```tsx
                                            ? 'bg-accent-primary/10 backdrop-blur-md border border-accent-primary/20 text-accent-primary rounded-[20px] rounded-tr-[4px] shadow-sm font-medium'
```

Line 593:

```tsx
                                            : 'bg-accent-primary/20 backdrop-blur-md border border-accent-primary/30 text-accent-primary rounded-[20px] rounded-tr-[4px] shadow-sm font-medium'
```

Line 1459 (anchor: `text-blue-600 hover:text-blue-700`):

```tsx
                    className="hover:underline text-accent-primary hover:text-accent-hover"
```

Line 6913: `text-sky-400` → `text-accent-primary` (rest of line unchanged).

Line 6932 (anchor: `'bg-[#007AFF] text-white`):

```tsx
                                        ? 'bg-button-primary-bg text-accent-on-accent shadow-lg shadow-accent-primary/20 hover:bg-button-primary-hover'
```

- [ ] **Step 8: Run tests + typecheck**

```bash
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```
Expected: all guard tests PASS; tsc clean.

- [ ] **Step 9: Commit**

```bash
git add src/index.css src/components/IagoInterface.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): recolor Modern Jelly skin to gold/crimson via gradient tokens; lockstep-rename its selector hooks

The skin's attribute selectors and IagoInterface's literal class strings
change together: bg-[#007AFF] -> bg-button-primary-bg, bg-blue-500/10 ->
bg-accent-primary/10, bg-blue-600/20 -> bg-accent-primary/20. Gradients
and glows now reference --accent-gradient-* / --accent-glow-rgb; the
modern focus ring lifts to #F0B010 for 3:1 on the slate panel; bubble
text uses --accent-on-accent (near-black on gold) and the bubble's
gradient tail caps at --accent-gradient-text-to (#D66600) so the dark
text stays AA to the bubble's bottom edge; the send button keeps the
full crimson tail.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: ONE shared card-color-family module; retire the duplicated switches

`getBadgeStyle`/`getIconStyle` are byte-identical copies in `SettingsOverlay.tsx:265-290` (inside `ProviderSelect`) and `HelpSettings.tsx:568-593` (module-level). They collapse into `src/utils/cardColorFamilies.ts` with the warm rotation applied.

**Files:**
- Create: `src/utils/cardColorFamilies.ts`
- Modify: `src/components/SettingsOverlay.tsx:265-290` (delete local copies; import), `:2420-2433` (provider color names)
- Modify: `src/components/settings/HelpSettings.tsx:568-593` (delete local copies; import), `:603-610` (mock provider color names)
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): Tailwind stems `accent-primary`, `accent-on-accent`.
- Produces: `getBadgeStyle(color?: string): string` and `getIconStyle(color?: string, isSelectedItem?: boolean): string` exported from `src/utils/cardColorFamilies.ts`. Accepted color names: `'gold' | 'orange' | 'purple' | 'teal' | 'rose' | 'stone' | 'green'` (anything else falls back to gray). Signatures are IDENTICAL to the old local functions, so call sites need no changes beyond imports and data-array color strings.

- [ ] **Step 1: Extend the guard test (failing)**

Append to `electron/audio/__tests__/AccentGoldCrimson.test.mjs`:

```mjs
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
```

- [ ] **Step 2: Run to verify the new test fails**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: FAIL — the new test (module missing).

- [ ] **Step 3: Create `src/utils/cardColorFamilies.ts`**

```ts
/**
 * THE one home for the info-card / provider-card color-family lookup.
 * Formerly duplicated verbatim in SettingsOverlay.tsx and HelpSettings.tsx.
 *
 * Warm rotation (gold/crimson rebrand): blue->gold (accent tokens),
 * cyan->orange, indigo->rose, sky->stone. 'gold' rides the accent tokens so
 * it tracks the theme; the other families are fixed categorical hues.
 * NOTE: rose here is a CATEGORY color, distinct from error-red semantics.
 */

export const getBadgeStyle = (color?: string): string => {
    switch (color) {
        case 'gold': return 'bg-accent-primary/10 text-accent-primary border-accent-primary/20';
        case 'orange': return 'bg-orange-500/10 text-orange-500 border-orange-500/20';
        case 'purple': return 'bg-purple-500/10 text-purple-500 border-purple-500/20';
        case 'teal': return 'bg-teal-500/10 text-teal-500 border-teal-500/20';
        case 'rose': return 'bg-rose-500/10 text-rose-500 border-rose-500/20';
        case 'stone': return 'bg-stone-500/10 text-stone-500 border-stone-500/20';
        case 'green': return 'bg-green-500/10 text-green-500 border-green-500/20';
        default: return 'bg-gray-500/10 text-gray-500 border-gray-500/20';
    }
};

export const getIconStyle = (color?: string, isSelectedItem: boolean = false): string => {
    if (isSelectedItem) return 'bg-accent-primary text-accent-on-accent shadow-sm';
    // For unselected items in list or trigger
    switch (color) {
        case 'gold': return 'bg-accent-primary/10 text-accent-primary';
        case 'orange': return 'bg-orange-500/10 text-orange-600';
        case 'purple': return 'bg-purple-500/10 text-purple-600';
        case 'teal': return 'bg-teal-500/10 text-teal-600';
        case 'rose': return 'bg-rose-500/10 text-rose-600';
        case 'stone': return 'bg-stone-500/10 text-stone-600';
        case 'green': return 'bg-green-500/10 text-green-600';
        default: return 'bg-gray-500/10 text-gray-600';
    }
};
```

(Note the selected-item branch: `text-white` became `text-accent-on-accent` — white on a gold fill fails contrast in dark theme.)

Constraint (validation-confirmed): `cardColorFamilies.ts` MUST contain full literal Tailwind class strings exactly as above — no template literals or dynamic class composition. Tailwind's JIT only emits classes it can see verbatim in scanned sources; the content globs cover `src/**/*.ts`, so these literals are picked up as written.

- [ ] **Step 4: Swap `SettingsOverlay.tsx` to the shared module**

1. Delete the local `getBadgeStyle` (lines 265-275) and `getIconStyle` (lines 278-290) definitions inside `ProviderSelect` (anchor: `const getBadgeStyle = (color?: string) => {`).
2. Add to the imports near line 19 (alongside the other `../` imports):

```tsx
import { getBadgeStyle, getIconStyle } from '../utils/cardColorFamilies';
```

3. Update the STT provider array color names at 2420-2433 (anchors are the `id:` strings):
   - `id: 'google'` … `color: 'blue'` → `color: 'gold'`
   - `id: 'azure'` … `color: 'cyan'` → `color: 'orange'`
   - `id: 'ibmwatson'` … `color: 'indigo'` → `color: 'rose'`
   - `id: 'soniox'` … `color: 'cyan'` → `color: 'orange'`
   - (groq `'orange'`, deepgram `'purple'`, elevenlabs `'teal'`, openai/local-whisper `'green'` unchanged)

- [ ] **Step 5: Swap `HelpSettings.tsx` to the shared module**

1. Delete the module-level `getBadgeStyle` (568-578) and `getIconStyle` (581-593).
2. Add to the imports near line 12:

```tsx
import { getBadgeStyle, getIconStyle } from '../../utils/cardColorFamilies';
```

3. Update the mock STT array color names at 603-610 (anchors: the `id:` strings):
   - `id: 'google'` … `color: 'blue'` → `color: 'gold'`
   - `id: 'soniox'` … `color: 'cyan'` → `color: 'orange'`
   - `id: 'ibm'` … `color: 'indigo'` → `color: 'rose'`
   - (deepgram `'purple'`, groq `'orange'`, azure `'teal'` unchanged)

- [ ] **Step 6: Run tests + typecheck**

```bash
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```
Expected: all PASS; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/utils/cardColorFamilies.ts src/components/SettingsOverlay.tsx src/components/settings/HelpSettings.tsx
git commit -m "refactor(theme): collapse duplicated card color-family switches into src/utils/cardColorFamilies.ts

Byte-identical getBadgeStyle/getIconStyle copies in SettingsOverlay and
HelpSettings now import ONE shared module; blue/cyan/indigo families
become the approved warm rotation (gold/orange/rose), with gold riding
the accent tokens.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: `HelpSettings.tsx` — migrate all remaining blue-family accents

**Files:**
- Modify: `src/components/settings/HelpSettings.tsx` (all lines below)
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): Tailwind stems `accent-primary` (with `/α`), `accent-on-accent`; CSS vars `--accent-primary`, `--accent-rgb`.
- Produces: nothing new (leaf migration).

- [ ] **Step 1: Extend the guard test (failing)**

Append to `electron/audio/__tests__/AccentGoldCrimson.test.mjs`:

```mjs
test('HelpSettings.tsx: no blue accents remain', () => {
  assertNoBlueAccents('src/components/settings/HelpSettings.tsx');
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: FAIL — the new test lists every remaining blue line in HelpSettings.

- [ ] **Step 3: Rewrite `MOCK_BUTTONS` + `colorMap` (lines 21-35)**

In `MOCK_BUTTONS` (anchor: `{ icon: Pencil, label: 'What to answer?'`): `color: 'blue'` → `color: 'gold'`; `color: 'indigo'` (Clarify) → `color: 'rose'` (amber/teal/emerald unchanged).

Replace `colorMap` (anchor: `const colorMap: Record<string, string> = {`):

```tsx
const colorMap: Record<string, string> = {
    gold: 'bg-accent-primary/10 text-accent-primary border-accent-primary/25',
    rose: 'bg-rose-500/10 text-rose-400 border-rose-500/25',
    amber: 'bg-amber-500/10 text-amber-500 border-amber-500/25',
    teal: 'bg-teal-500/10 text-teal-500 border-teal-500/25',
    emerald: 'bg-emerald-500/10 text-emerald-500 border-emerald-500/25',
};
```

- [ ] **Step 4: Mechanical class swaps (each row: verify old string, replace)**

| Line (approx) | Old | New |
|---|---|---|
| 102 | `bg-blue-500/10 border border-blue-500/20 text-blue-500` | `bg-accent-primary/10 border border-accent-primary/20 text-accent-primary` |
| 257 | `bg-accent-primary text-white px-4 py-2 rounded-2xl` (chat bubble; deferred here from Task 1's text-white sweep) | `bg-accent-primary text-accent-on-accent px-4 py-2 rounded-2xl` |
| 303 | `bg-accent-primary text-white px-4 py-2.5 rounded-2xl` (chat bubble; deferred here from Task 1's text-white sweep) | `bg-accent-primary text-accent-on-accent px-4 py-2.5 rounded-2xl` |
| 336 | `bg-blue-500` (typing caret) | `bg-accent-primary` |
| 420 | `bg-blue-500/20 text-blue-500` | `bg-accent-primary/20 text-accent-primary` |
| 433 | `'#3b82f6'` (mock animation literal) | `'var(--accent-primary)'` |
| 721 | `text-blue-500 animate-spin` | `text-accent-primary animate-spin` |
| 954 | `text-blue-500` (Mic icon) | `text-accent-primary` |
| 1014 | `text-blue-500` (Mic icon) | `text-accent-primary` |
| 1182 | `text-blue-500` (SiGoogle icon) | `text-accent-primary` |
| 1236 | `text-blue-400` (curl-mock URL) | `text-accent-primary` |
| ~1292 | indigo glow rgba pair `rgba(99,102,241,0.2)` / `rgba(99,102,241,0.07)` (in the `t`-object `indigo:` entry) | orange `rgba(249,115,22,0.2)` / `rgba(249,115,22,0.07)` at the same alphas — landed by Step 5's `t`-object rewrite; row listed because the extended `BLUE_LITERAL_RE` now flags this rgba family. Verify the exact old strings by grepping before editing. |
| ~1294 | sky glow rgba pair `rgba(14,165,233,0.2)` / `rgba(14,165,233,0.07)` (in the `t`-object `sky:` entry) | stone `rgba(120,113,108,0.2)` / `rgba(120,113,108,0.07)` at the same alphas — landed by Step 5's `t`-object rewrite (this file's family mapping: indigo->orange, sky->stone). |
| 1349 | `text-blue-500` (FileText icon) | `text-accent-primary` |
| 1415 | `text-sky-500` (Briefcase icon) | `text-stone-500` |
| 1519 | `text-blue-500` (Globe icon) | `text-accent-primary` |
| 1669 | `bg-indigo-500/10 border border-indigo-500/20` | `bg-rose-500/10 border border-rose-500/20` |
| 1670 | `text-indigo-400` | `text-rose-400` |
| 1684 | `bg-blue-500/10 border border-blue-500/20` | `bg-accent-primary/10 border border-accent-primary/20` |
| 1685 | `text-blue-500` | `text-accent-primary` |
| 1710 | `text-blue-500` (LayoutGrid icon) | `text-accent-primary` |
| 1749 | `bg-sky-500/10 border border-sky-500/20` | `bg-stone-500/10 border border-stone-500/20` |
| 1750 | `text-sky-400` | `text-stone-400` |
| 1761 | `text-sky-500` (Wifi icon) | `text-stone-500` |
| 1789 | `bg-indigo-500/10 border border-indigo-500/20` | `bg-rose-500/10 border border-rose-500/20` |
| 1790 | `text-indigo-400` | `text-rose-400` |
| 1840 | `text-blue-500` (Globe icon) | `text-accent-primary` |
| 1958 | `bg-indigo-500/10 border border-indigo-500/20` | `bg-rose-500/10 border border-rose-500/20` |
| 1959 | `text-indigo-400` | `text-rose-400` |
| 1970 | `text-indigo-500` (Cpu icon) | `text-rose-500` |
| 1980 | `bg-accent-primary hover:bg-accent-hover text-white` (deferred here from Task 1's text-white sweep) | `bg-accent-primary hover:bg-accent-hover text-accent-on-accent` |

- [ ] **Step 5: Rewrite the 9-family `t` lookup cluster (lines ~1270-1296)**

In the inline data array (anchor: `{ Icon: Pencil, color: 'blue', title: 'What to Answer?'`): `color: 'blue'` → `'gold'`; `color: 'indigo'` (Clarify) → `'orange'`; `color: 'sky'` (Code Hint) → `'stone'`. Update the inline cast union from
`'blue' | 'violet' | 'teal' | 'emerald' | 'indigo' | 'amber' | 'sky' | 'rose' | 'slate'` to
`'gold' | 'violet' | 'teal' | 'emerald' | 'orange' | 'amber' | 'stone' | 'rose' | 'slate'`.

In the `t` lookup object, replace the `blue:`, `indigo:`, and `sky:` entries with (violet/teal/emerald/amber/rose/slate unchanged):

```tsx
                                    gold: { bg: 'bg-accent-primary/10', text: 'text-accent-primary', border: 'border-accent-primary/20', glow: 'group-hover:shadow-[0_0_0_1px_rgb(var(--accent-rgb)/0.2),0_4px_12px_rgb(var(--accent-rgb)/0.07)]' },
                                    orange: { bg: 'bg-orange-500/10', text: 'text-orange-400', border: 'border-orange-500/20', glow: 'group-hover:shadow-[0_0_0_1px_rgba(249,115,22,0.2),0_4px_12px_rgba(249,115,22,0.07)]' },
                                    stone: { bg: 'bg-stone-500/10', text: 'text-stone-400', border: 'border-stone-500/20', glow: 'group-hover:shadow-[0_0_0_1px_rgba(120,113,108,0.2),0_4px_12px_rgba(120,113,108,0.07)]' },
```

(Why not rose/gold for indigo/sky here: `rose` and `amber` already exist in this 9-member palette — canonical-mapping exception 2 keeps all nine categories distinguishable.)

- [ ] **Step 6: Run tests + typecheck**

```bash
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```
Expected: PASS + clean. (If the guard still lists offenders, fix each listed line by the canonical mapping before proceeding.)

- [ ] **Step 7: Commit**

```bash
git add src/components/settings/HelpSettings.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): migrate HelpSettings blues to accent tokens and warm category rotation

Also fixes white-on-gold text on solid accent fills at lines 257, 303,
1980 (text-white -> text-accent-on-accent), deferred from Task 1's sweep.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: `SettingsOverlay.tsx` + `AboutSection.tsx` + `PhoneMirrorSettings.tsx` — the rest of the settings surface

**Files:**
- Modify: `src/components/SettingsOverlay.tsx`, `src/components/AboutSection.tsx`, `src/components/settings/PhoneMirrorSettings.tsx`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): stems `accent-primary`, `accent-hover`, `accent-on-accent`.
- Produces: nothing new (leaf migration).

- [ ] **Step 1: Extend the guard test (failing)**

```mjs
test('settings surface: no blue accents remain', () => {
  assertNoBlueAccents('src/components/SettingsOverlay.tsx');
  assertNoBlueAccents('src/components/AboutSection.tsx');
  assertNoBlueAccents('src/components/settings/PhoneMirrorSettings.tsx');
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs` — expected FAIL listing offenders.

- [ ] **Step 3: `SettingsOverlay.tsx` swaps**

| Line (approx) | Old | New |
|---|---|---|
| 82 | `` `${resolvedTheme === 'light' ? 'text-blue-700' : 'text-blue-400'} mr-2 font-semibold` `` | `"text-accent-primary mr-2 font-semibold"` (token flips per theme; drop the ternary) |
| 1561 | `shadow-lg shadow-blue-500/10` | `shadow-lg shadow-accent-primary/10` |
| 1604 | `shadow-lg shadow-sky-500/10` | `shadow-lg shadow-orange-500/10` (mouse-passthrough feature: sky → orange, toggle exception) |
| 1607 | `text-sky-400` | `text-orange-400` |
| 1620 | `bg-sky-500` (toggle ON) | `bg-orange-500` |
| 1638 | `'border-indigo-500/30 text-indigo-600 bg-indigo-50/50'` | `'border-rose-500/30 text-rose-600 bg-rose-50/50'` |
| 1639 | `'border-indigo-500/40 text-indigo-400 bg-indigo-500/5'` | `'border-rose-500/40 text-rose-400 bg-rose-500/5'` |
| 1767 | `'border-blue-500/30 text-blue-600 bg-blue-50/50'` | `'border-accent-primary/30 text-accent-primary bg-accent-primary/10'` |
| 1768 | `'border-blue-500/40 text-blue-400 bg-blue-500/5'` | `'border-accent-primary/40 text-accent-primary bg-accent-primary/5'` |
| 1797 | same as 1767 | same replacement |
| 1798 | same as 1768 | same replacement |
| 1917 | `'border-sky-500/30 text-sky-600 bg-sky-50/50'` | `'border-orange-500/30 text-orange-600 bg-orange-50/50'` (same passthrough feature as 1604-1620) |
| 1918 | `'border-sky-500/40 text-sky-400 bg-sky-500/5'` | `'border-orange-500/40 text-orange-400 bg-orange-500/5'` |
| 2059 | `'bg-accent-primary text-white border-accent-primary hover:bg-accent-hover shadow-lg shadow-blue-500/20'` (hover already re-pointed in Task 1) | `'bg-accent-primary text-accent-on-accent border-accent-primary hover:bg-accent-hover shadow-lg shadow-accent-primary/20'` |
| 2202 | `'bg-accent-primary border-accent-primary text-white shadow-lg shadow-blue-500/20'` | `'bg-accent-primary border-accent-primary text-accent-on-accent shadow-lg shadow-accent-primary/20'` |
| 2459 | `'bg-blue-600 text-white shadow-md'` | `'bg-accent-primary text-accent-on-accent shadow-md'` |
| 2933 | `bg-indigo-500/20 text-indigo-400` ("Alternative" badge) | `bg-rose-500/20 text-rose-400` |
| 2973 | `bg-blue-500/10 … text-blue-500` | `bg-accent-primary/10 … text-accent-primary` |
| 3007 | `bg-blue-500/[0.06]` | `bg-accent-primary/[0.06]` |

- [ ] **Step 4: `AboutSection.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 24 | `bg-indigo-500/10 … text-indigo-400` | `bg-rose-500/10 … text-rose-400` |
| 39 | `bg-blue-500/10 … text-blue-400` | `bg-accent-primary/10 … text-accent-primary` |
| 104 | `bg-blue-500/10 … text-blue-400` | `bg-accent-primary/10 … text-accent-primary` |
| 162 | `text-blue-400` (Shield icon) | `text-accent-primary` |

- [ ] **Step 5: `PhoneMirrorSettings.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 270 | `focus:ring-blue-500/40` … `bg-blue-500` | `focus:ring-accent-primary/40` … `bg-accent-primary` |
| 299 | `focus:ring-blue-500/40` (on the AMBER toggle — ring follows the accent; the amber ON-state stays amber) | `focus:ring-accent-primary/40` |
| 433 | `text-indigo-400` (Puzzle/extension icon) | `text-rose-400` |
| 473 | `'bg-blue-500/15 text-blue-300 cursor-default'` | `'bg-accent-primary/15 text-accent-primary cursor-default'` |
| 474 | `'bg-blue-500 text-white hover:bg-blue-400'` | `'bg-accent-primary text-accent-on-accent hover:bg-accent-hover'` |
| 680 | `checked ? 'bg-blue-500'` | `checked ? 'bg-accent-primary'` |

- [ ] **Step 6: Run tests + typecheck**

```bash
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```
Expected: PASS + clean.

- [ ] **Step 7: Commit**

```bash
git add src/components/SettingsOverlay.tsx src/components/AboutSection.tsx src/components/settings/PhoneMirrorSettings.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): migrate settings surface (SettingsOverlay, AboutSection, PhoneMirrorSettings) to gold/crimson tokens

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: `Launcher.tsx` + `MeetingDetails.tsx`

**Files:**
- Modify: `src/components/Launcher.tsx`, `src/components/MeetingDetails.tsx`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): stems `accent-primary`, `accent-secondary`, `accent-hover`, `accent-grad-from/mid/to`; CSS var `--accent-rgb`.
- Produces: nothing new (leaf migration).

- [ ] **Step 1: Extend the guard test (failing)**

```mjs
test('Launcher + MeetingDetails: no blue accents remain', () => {
  assertNoBlueAccents('src/components/Launcher.tsx');
  assertNoBlueAccents('src/components/MeetingDetails.tsx');
});
```

- [ ] **Step 2: Run to verify it fails** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`

- [ ] **Step 3: `Launcher.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 497 | `'bg-blue-500 bg-opacity-10 text-blue-500'` | `'bg-accent-primary/10 text-accent-primary'` |
| 498 | `'bg-blue-500 bg-opacity-15 text-blue-400'` | `'bg-accent-primary/15 text-accent-primary'` |
| 507 | `'bg-blue-50 text-blue-600 border border-blue-100/50'` | `'bg-accent-primary/10 text-accent-primary border border-accent-primary/20'` |
| 508 | `'bg-blue-500/10 text-blue-400'` | `'bg-accent-primary/10 text-accent-primary'` |
| 722 | `animate-spin text-blue-400` | `animate-spin text-accent-primary` |
| 791 | `text-blue-400 animate-pulse` | `text-accent-primary animate-pulse` |
| 804 | `bg-blue-500` (progress bar) | `bg-accent-primary` |
| 838 | `0 2px 10px rgba(14,165,233,0.4)` (start-button idle glow, inside the same boxShadow expression; same element as line 844's gradient) | `0 2px 10px rgb(var(--accent-glow-rgb) / 0.4)` |
| 844 | `from-sky-400 via-sky-500 to-blue-600` | `from-accent-grad-from via-accent-grad-mid to-accent-grad-to` |
| 914 | `text-blue-400 italic animate-pulse` | `text-accent-primary italic animate-pulse` |
| 922 | `animate-spin text-blue-500` | `animate-spin text-accent-primary` |
| 923 | `text-blue-500 font-medium` | `text-accent-primary font-medium` |
| 1045 | `from-blue-400/20 to-blue-600/20` | `from-accent-primary/20 to-accent-secondary/20` |
| 1046 | `bg-blue-500/20 blur-md` | `bg-accent-primary/20 blur-md` |
| 1047 | `text-blue-300 … drop-shadow-[0_0_5px_rgba(59,130,246,0.6)]` | `text-accent-primary … drop-shadow-[0_0_5px_rgb(var(--accent-rgb)/0.6)]` |

- [ ] **Step 4: `MeetingDetails.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 588 | `text-blue-500 hover:underline` (markdown `<a>`) | `text-accent-primary hover:underline` |
| 740 | `border-blue-400/30 bg-gradient-to-br from-blue-500/[0.09] to-blue-500/[0.02]` | `border-accent-primary/30 bg-gradient-to-br from-accent-primary/[0.09] to-accent-primary/[0.02]` |
| 743 | `bg-blue-500/15 text-blue-300` | `bg-accent-primary/15 text-accent-primary` |
| 747 | `text-blue-300/80` | `text-accent-primary/80` |
| 760 | `bg-blue-500/20 hover:bg-blue-500/30 … text-blue-200 border border-blue-400/30` | `bg-accent-primary/20 hover:bg-accent-primary/30 … text-accent-primary border border-accent-primary/30` |
| 826, 870, 897 | `text-blue-400/80 hover:text-blue-300` | `text-accent-primary/80 hover:text-accent-primary` |
| 847 | `bg-indigo-500/80` (category bullet dot) | `bg-accent-secondary/80` (crimson keeps the two dot categories distinct) |
| 862 | `bg-blue-500/80` (category bullet dot) | `bg-accent-primary/80` |
| 1052 | `group-hover:bg-blue-500` | `group-hover:bg-accent-primary` |
| 1167 | `'border-blue-400/40 bg-blue-500/5'` | `'border-accent-primary/40 bg-accent-primary/5'` |
| 1341 | `bg-blue-500/10 ring-1 ring-blue-400/30` | `bg-accent-primary/10 ring-1 ring-accent-primary/30` |
| 1365 | `bg-accent-primary text-white px-5 py-2.5 rounded-2xl` (user chat bubble; deferred here from Task 1's text-white sweep) | `bg-accent-primary text-accent-on-accent px-5 py-2.5 rounded-2xl` |
| 1391 | `text-blue-500 hover:underline` (markdown `<a>`) | `text-accent-primary hover:underline` |

- [ ] **Step 5: Run tests + typecheck** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs && npx tsc --noEmit` — expected PASS + clean.

- [ ] **Step 6: Commit**

```bash
git add src/components/Launcher.tsx src/components/MeetingDetails.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): migrate Launcher and MeetingDetails accents to gold/crimson tokens

Also fixes white-on-gold text on the MeetingDetails user chat bubble at
line 1365 (text-white -> text-accent-on-accent), deferred from Task 1's
sweep.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: Small component files — Sidebar, FollowUpEmailModal, DynamicActionCard, Cropper, ProfileIntelligenceSettings

**Files:**
- Modify: `src/components/settings/Sidebar.tsx`, `src/components/FollowUpEmailModal.tsx`, `src/components/dynamic-actions/DynamicActionCard.tsx`, `src/components/Cropper.tsx`, `src/components/ProfileIntelligenceSettings.tsx`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): stems `accent-primary`, `accent-muted`; CSS vars `--accent-primary`, `--accent-muted`, `--accent-rgb`.
- Produces: the ONE allowlisted blue survivor in the whole codebase — `FollowUpEmailModal.tsx`'s Google "G" gradient line (`from-blue-500 via-red-500 to-yellow-500`), consumed by Task 10's sweep allowlist.

- [ ] **Step 1: Extend the guard test (failing)**

```mjs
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
```

- [ ] **Step 2: Run to verify it fails** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`

- [ ] **Step 3: Apply the swaps**

`Sidebar.tsx:27` — the Iago logo mark follows the brand accent (that is the point of the rebrand):
`<IagoLogoMark size={16} className="text-blue-500" />` → `<IagoLogoMark size={16} className="text-accent-primary" />`

`FollowUpEmailModal.tsx`:
| Line | Old | New |
|---|---|---|
| 224 | `border-t-blue-500` (spinner) | `border-t-accent-primary` |
| 226 | `bg-blue-500 rounded-full animate-pulse` | `bg-accent-primary rounded-full animate-pulse` |
| 252 | `from-blue-500 via-red-500 to-yellow-500` on the letter "G" | **KEEP UNCHANGED** — Google brand wordmark. Add the comment on the line above: `{/* Google brand gradient — intentionally NOT the app accent (allowlisted in AccentGoldCrimson.test.mjs) */}` |

`DynamicActionCard.tsx:39` (pairs a blue border with the already-tokenized surface):
`? 'border-blue-400/40 overlay-action-primary-surface'` → `? 'border-accent-primary/40 overlay-action-primary-surface'`
(Do NOT touch anything else in this file — `DynamicActionCardTextContrast.test.mjs` guards it.)

`Cropper.tsx`:
| Line | Old | New |
|---|---|---|
| 241 | `style={{ background: 'rgba(59, 130, 246, 0.15)' }}` | `style={{ background: 'var(--accent-muted)' }}` |
| 243 | `'#3b82f6'` | `'var(--accent-primary)'` (CSS vars work in inline styles and SVG fills) |

`ProfileIntelligenceSettings.tsx`:
| Line | Old | New |
|---|---|---|
| 339 | `.pi-upload-pill[data-accent='blue'] {` | `.pi-upload-pill[data-accent='gold'] {` |
| 340 | `--pi-upload-sweep: rgba(59,130,246,0.45);` | `--pi-upload-sweep: rgb(var(--accent-rgb) / 0.45);` |
| 341 | `--pi-upload-tint: rgba(59,130,246,0.08);` | `--pi-upload-tint: rgb(var(--accent-rgb) / 0.08);` |
| 731 | `bg-blue-500 shadow-[0_0_8px_rgba(59,130,246,0.4)]` | `bg-accent-primary shadow-[0_0_8px_rgb(var(--accent-rgb)/0.4)]` |
| 892 | `text-blue-500 … bg-blue-500/10 … border-blue-500/20` | `text-accent-primary … bg-accent-primary/10 … border-accent-primary/20` |
| 953 | `data-accent="blue"` | `data-accent="gold"` (lockstep with line 339 — grep `data-accent` to confirm no other consumers) |
| 1617 | `#60a5fa` | `'var(--accent-primary)'` (inline TSX value — check surrounding context and keep the expression shape) |
| 1618 | `accentBg: 'rgba(96,165,250,0.07)',` | `accentBg: 'rgb(var(--accent-rgb) / 0.07)',` (verify context — same token object as 1617) |
| 1619 | `accentBorder: 'rgba(96,165,250,0.2)',` | `accentBorder: 'rgb(var(--accent-rgb) / 0.2)',` (verify context) |

Note: `ProfileIntelligenceSettings.tsx` also carries cyan `rgba(6,182,212,…)` gradient partners around lines 1473-1578 (emerald-anchored 135deg washes at alphas 0.1/0.15/0.06/0.06), which the extended `BLUE_LITERAL_RE` sweep WILL flag. Migrate cyan to orange `rgba(249,115,22,…)` equivalents at the same alphas per the canonical rotation, or — ONLY for genuinely non-accent lines — extend the file's allowlist with a justifying comment.

- [ ] **Step 4: Run tests + typecheck** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs && npx tsc --noEmit` — expected PASS + clean.

- [ ] **Step 5: Commit**

```bash
git add src/components/settings/Sidebar.tsx src/components/FollowUpEmailModal.tsx src/components/dynamic-actions/DynamicActionCard.tsx src/components/Cropper.tsx src/components/ProfileIntelligenceSettings.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): migrate small components to gold tokens; allowlist Google G wordmark

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 8: iOS-blue inline-style cluster — UpdateModal, PermissionsToaster, PermissionsOnboardingFull, IagoInterfaceCard

These four files carry `#007AFF` / `rgba(0,122,255,*)` literals and 3 copies of the cobalt `#5B8EF0 → #3B6FE8 → #2D5FD4` gradient in inline styles and token objects.

**Files:**
- Modify: `src/components/UpdateModal.tsx`, `src/components/onboarding/PermissionsToaster.tsx`, `src/components/onboarding/PermissionsOnboardingFull.tsx`, `src/components/IagoInterfaceCard.tsx`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes (Task 1): stems `accent-primary`, `accent-on-accent`, `button-primary-bg`, `button-primary-hover`; CSS vars `--accent-primary`, `--accent-rgb`, `--accent-glow-rgb`, `--accent-gradient-from/mid/to`.
- Produces: nothing new (leaf migration).

- [ ] **Step 1: Extend the guard test (failing)**

```mjs
test('iOS-blue inline cluster: no blue accents remain', () => {
  assertNoBlueAccents('src/components/UpdateModal.tsx');
  assertNoBlueAccents('src/components/onboarding/PermissionsToaster.tsx');
  assertNoBlueAccents('src/components/onboarding/PermissionsOnboardingFull.tsx');
  assertNoBlueAccents('src/components/IagoInterfaceCard.tsx');
});
```

- [ ] **Step 2: Run to verify it fails** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`

- [ ] **Step 3: `UpdateModal.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 40 | `text-blue-400` (hash `<code>`) | `text-accent-primary` |
| 262 | `text-blue-400` (hash `<code>`) | `text-accent-primary` |
| 287 | `bg-[#007AFF] rounded-full shadow-[0_0_10px_rgba(0,122,255,0.5)]` (progress bar) | `bg-accent-primary rounded-full shadow-[0_0_10px_rgb(var(--accent-rgb)/0.5)]` |
| 369 | `bg-[#007AFF] hover:bg-[#0062CC] text-white` | `bg-button-primary-bg hover:bg-button-primary-hover text-accent-on-accent` |
| 376 | same as 369 | same replacement |

**GRADIENT-TEXT RULE (Steps 4-6):** the jelly gradient tokens are
theme-INVARIANT (gold `#F0B010` -> `#E08000` -> crimson `#B00000` in both
themes), but `--accent-on-accent` is theme-VARIANT (`#1A1A1A` dark /
`#FFFFFF` light). Text sitting directly on one of these gradients must
therefore be hardcoded near-black `#1A1A1A` — NEVER
`var(--accent-on-accent)` / `text-accent-on-accent`, which would paint
white on gold in light theme (~1.6-2.6:1). This mirrors the modern skin,
which forces `--accent-on-accent: #1A1A1A` for exactly this reason. In
addition, per Validation amendment 2, every TEXT-BEARING gradient fill
caps its tail at `var(--accent-gradient-text-to)` (`#1A1A1A` stays
>=4.77:1); only icon-only gradient fills keep the full crimson
`var(--accent-gradient-to)` tail. (`var(--accent-on-accent)` remains
correct on theme-variant SOLID fills like `--accent-primary` /
`bg-button-primary-bg` — e.g. Step 3's rows and Step 4's line 411 row.)

- [ ] **Step 4: `PermissionsToaster.tsx` swaps**

Lines 23-24, the `T` token object (anchor: `blue:    '#007AFF',`): rename the keys and retoken:

```tsx
  accent:  'var(--accent-primary)',
  accentG: 'rgb(var(--accent-rgb) / 0.15)',
```

Then `grep -n "T\.blue\|T\.blueG" src/components/onboarding/PermissionsToaster.tsx` and rename EVERY reference `T.blue` → `T.accent`, `T.blueG` → `T.accentG` (known: lines 544-545 region and others — the grep is authoritative).

| Line | Old | New |
|---|---|---|
| 287 | `linear-gradient(160deg, #5B8EF0 0%, #3B6FE8 50%, #2D5FD4 100%)` | `linear-gradient(160deg, var(--accent-gradient-from) 0%, var(--accent-gradient-mid) 50%, var(--accent-gradient-text-to) 100%)` — TEXT-BEARING (the "Open Settings" label at ~302 sits on this fill): tail capped per the GRADIENT-TEXT RULE |
| 291 | `color: '#fff',` (the "Open Settings" CTA label on the gradient) | `color: '#1A1A1A',` (hardcoded near-black per the GRADIENT-TEXT RULE — NOT `var(--accent-on-accent)`) |
| 289 | `'0 6px 18px rgba(37,99,235,0.25), inset 0 1px 0 rgba(255,255,255,0.2)'` | `'0 6px 18px rgb(var(--accent-glow-rgb) / 0.25), inset 0 1px 0 rgba(255,255,255,0.2)'` |
| 290 | `'0 8px 24px rgba(37,99,235,0.35), inset 0 1px 0 rgba(255,255,255,0.2)'` | `'0 8px 24px rgb(var(--accent-glow-rgb) / 0.35), inset 0 1px 0 rgba(255,255,255,0.2)'` |
| 411 | `background: '#007AFF'` … `boxShadow: '0 2px 6px rgba(0,122,255,0.3)'` … `color: '#FFFFFF'` | `background: 'var(--accent-primary)'` … `boxShadow: '0 2px 6px rgb(var(--accent-rgb) / 0.3)'` … `color: 'var(--accent-on-accent)'` |
| 544 | `rgba(0,122,255,0.1)` | `rgb(var(--accent-rgb) / 0.1)` |
| 545 | `rgba(0,122,255,0.15)` | `rgb(var(--accent-rgb) / 0.15)` (or `T.accentG` if the expression already references the token object) |
| 547 | `: '#007AFF'` | `: T.accent` |

- [ ] **Step 5: `PermissionsOnboardingFull.tsx` swaps**

Line 35 (anchor: `activeBlue:  '#007AFF',`): rename to `activeAccent: 'var(--accent-primary)',` then `grep -n "activeBlue" src/components/onboarding/PermissionsOnboardingFull.tsx` and rename every reference.

| Line | Old | New |
|---|---|---|
| 457 | cobalt `linear-gradient(160deg, #5B8EF0 0%, #3B6FE8 50%, #2D5FD4 100%)` (active-state fill; inactive stays flat `#E5E7EB`) | `linear-gradient(160deg, var(--accent-gradient-from) 0%, var(--accent-gradient-mid) 50%, var(--accent-gradient-text-to) 100%)` — TEXT-BEARING (`{btnConfig.label}` at ~477 sits on this fill): tail capped per the GRADIENT-TEXT RULE |
| 461 | `'0 8px 24px rgba(37,99,235,0.35), inset 0 1px 0 rgba(255,255,255,0.2)'` | `'0 8px 24px rgb(var(--accent-glow-rgb) / 0.35), inset 0 1px 0 rgba(255,255,255,0.2)'` |
| 467 | `color: btnConfig.active ? '#FFFFFF' : '#9CA3AF',` (button label) | `color: btnConfig.active ? '#1A1A1A' : '#9CA3AF',` (near-black on the active gradient per the GRADIENT-TEXT RULE; inactive gray unchanged) |
| 478 | `color={btnConfig.active ? '#FFFFFF' : '#9CA3AF'}` (the `<ArrowRight>` icon beside the label) | `color={btnConfig.active ? '#1A1A1A' : '#9CA3AF'}` (kept matched to the label so icon and text read as one unit) |

- [ ] **Step 6: `IagoInterfaceCard.tsx` swaps**

| Line | Old | New |
|---|---|---|
| 111 | `shadow-[0_8px_20px_rgba(37,99,235,0.35)]` | `shadow-[0_8px_20px_rgb(var(--accent-glow-rgb)/0.35)]` |
| 112 | inline cobalt gradient `#5B8EF0…#3B6FE8…#2D5FD4` | `linear-gradient(160deg, var(--accent-gradient-from) 0%, var(--accent-gradient-mid) 50%, var(--accent-gradient-text-to) 100%)` — TEXT-BEARING (the "What should I answer?" span at ~114 sits on this fill): tail capped per the GRADIENT-TEXT RULE |
| 198 | `background: "linear-gradient(160deg, #5B8EF0 0%, #3B6FE8 50%, #2D5FD4 100%)", boxShadow: "0 8px 20px rgba(37,99,235,0.35)"` | `background: "linear-gradient(160deg, var(--accent-gradient-from) 0%, var(--accent-gradient-mid) 50%, var(--accent-gradient-to) 100%)", boxShadow: "0 8px 20px rgb(var(--accent-glow-rgb) / 0.35)"` |

The pill at line 111 is `text-white` on the gradient — change to `text-[#1A1A1A]` (hardcoded near-black per the GRADIENT-TEXT RULE; `text-accent-on-accent` would render WHITE in light theme on this theme-invariant gold gradient). The line 198 circular button is ICON-ONLY (its content is a gloss div plus an SVG arrow with `stroke="white"`; no text node, no `text-white` in its className at 197): it keeps the full crimson `var(--accent-gradient-to)` tail and its white icon stroke unchanged (non-text — the icon sits in the gradient's mid band, which clears the 3:1 non-text bar).

- [ ] **Step 7: Run tests + typecheck** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs && npx tsc --noEmit` — expected PASS + clean.

- [ ] **Step 8: Commit**

```bash
git add src/components/UpdateModal.tsx src/components/onboarding/PermissionsToaster.tsx src/components/onboarding/PermissionsOnboardingFull.tsx src/components/IagoInterfaceCard.tsx electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): retoken iOS-blue inline-style cluster (UpdateModal, onboarding, interface card)

Text-bearing theme-invariant gradient fills (toaster CTA, onboarding
active buttons, interface-card pill) get hardcoded near-black #1A1A1A
text and cap their gradient tail at --accent-gradient-text-to;
theme-variant solid fills keep var(--accent-on-accent). Icon-only
gradient surfaces keep the full crimson tail.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 9: `iago-browser/src/popup.html` mini-theme

The extension popup keeps its own disconnected mini-theme (approved decision 4) — a value swap, not a wiring into the main token system.

**Files:**
- Modify: `iago-browser/src/popup.html:26-29, ~146-150`
- Test: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (extend)

**Interfaces:**
- Consumes: palette values only (no shared tokens by design).
- Produces: nothing.

- [ ] **Step 1: Extend the guard test (failing)**

```mjs
test('iago-browser popup: gold mini-theme, no blue accent', () => {
  const html = read('iago-browser/src/popup.html');
  assert.match(html, /--accent:\s*#F0A000/i);
  assert.match(html, /--accent-600:\s*#A55B00/i);
  assert.match(html, /--accent-hover:\s*#8F4E00/i);
  assert.ok(!/#3b82f6|#2563EB|rgba\(\s*59,\s*130,\s*246|rgba\(\s*30,\s*58,\s*138|rgba\(\s*96,\s*165,\s*250/i.test(html), 'blue accent left in popup.html');
});
```

- [ ] **Step 2: Run to verify it fails** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`

- [ ] **Step 3: Edit the accent block (lines 26-29; preserve the value-column alignment at column 25)**

Old:

```css
        /* Accent (blue) — primary action + focus only */
        --accent:       #3b82f6;
        --accent-600:   #2563EB;
        --accent-ring:  rgba(59, 130, 246, 0.45);
```

New:

```css
        /* Accent (gold) — primary action + focus only */
        --accent:       #F0A000;
        --accent-600:   #A55B00;
        --accent-hover: #8F4E00;
        --accent-ring:  rgb(240 160 0 / 0.45);
```

- [ ] **Step 4: Fix the primary-button hover pairing + disabled styles**

`button.primary` (line ~146) keeps `background: var(--accent-600)` (#A55B00) under its white text — the deepened light pairing (white on #A55B00 = 5.13:1; the originally-approved #C87000 measured 3.64:1, see Validation amendments). But the hover rule at line ~150 currently swaps to `var(--accent)` (#F0A000), where white FAILS contrast. Change:

Old: `button.primary:hover { background: var(--accent); }`
New: `button.primary:hover { background: var(--accent-hover); }`

(White on `--accent-hover` #8F4E00 = 6.45:1.)

Also retint the `button.primary:disabled` styles at lines ~153-154 (mirrors this plan's disabled-button derivations, same alphas):

| Line (approx) | Old | New |
|---|---|---|
| 153 | `background: rgba(30, 58, 138, 0.30);` | `background: rgba(120, 53, 15, 0.30);` (amber-900/30) |
| 154 | `color: rgba(96, 165, 250, 0.40);` | `color: rgba(240, 176, 16, 0.40);` (gold highlight /40) |

Leave `--logo-navy: #0C1430` (line 15) untouched — it is the brand logo tile backdrop, not the accent (recorded in Task 10 recap).

- [ ] **Step 5: Run tests** — `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs` — expected PASS.

- [ ] **Step 6: Commit**

```bash
git add iago-browser/src/popup.html electron/audio/__tests__/AccentGoldCrimson.test.mjs
git commit -m "feat(theme): gold accent for the browser-extension popup mini-theme

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 10: Acceptance sweep, regression run, manual QA checklist, recap

**Files:**
- Modify: `electron/audio/__tests__/AccentGoldCrimson.test.mjs` (final sweep tests)
- Create: `docs/plans/verification/2026-07-25-accent-gold-crimson-manual-checklist.md`

**Interfaces:**
- Consumes: everything above; `GOOGLE_G_ALLOW` from Task 7.
- Produces: the permanent whole-tree regression guard (any future hardcoded blue accent in `src/` fails the covered suite).

- [ ] **Step 1: Add the whole-tree sweep tests (these are the spec's acceptance greps, made permanent)**

Append to `electron/audio/__tests__/AccentGoldCrimson.test.mjs`:

```mjs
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
```

- [ ] **Step 2: Run the full guard file**

Run: `node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs`
Expected: PASS. If the sweep lists offenders, fix each by the canonical mapping (or, ONLY for genuinely non-accent uses, extend that file's allowlist with a justifying comment) before proceeding.

- [ ] **Step 3: Belt-and-braces shell greps (the spec's literal acceptance criteria)**

```bash
grep -rniE '#007AFF|#0071E3|#0062CC|#3b82f6|#2563EB|#1d4ed8|#60a5fa|#93c5fd|#5B8EF0|#3B6FE8|#2D5FD4|#6B9CF5|#4A7BEC|#3568D8|#8FB4F7' src/ tailwind.config.js iago-browser/src/popup.html || echo CLEAN-hex
grep -rnE 'rgba\(\s*(37\s*,\s*99\s*,\s*235|59\s*,\s*130\s*,\s*246|0\s*,\s*122\s*,\s*255|14\s*,\s*165\s*,\s*233|99\s*,\s*102\s*,\s*241|6\s*,\s*182\s*,\s*212)' src/ iago-browser/src/popup.html || echo CLEAN-rgba
grep -rnoE '(bg|text|border|ring|from|to|via|shadow|fill|stroke|outline|decoration|divide|placeholder|caret|accent)-(blue|sky|indigo|cyan)-[0-9]+(/[][0-9.]+)?' --include='*.ts' --include='*.tsx' --include='*.css' src/ || echo CLEAN-classes
```

Expected: `CLEAN-hex`, `CLEAN-rgba`, and for classes exactly ONE hit — `src/components/FollowUpEmailModal.tsx` Google "G" line. Any other survivor: fix it or justify it in the recap.

Also confirm the untouched peripheries are still clean (report-only, do NOT expand scope):

```bash
grep -rniE '#007AFF|#3b82f6|#2563EB|#5B8EF0|rgba\(37, ?99, ?235|rgba\(59, ?130, ?246' premium/ native-module/ renderer/ 2>/dev/null || echo PERIPHERY-CLEAN
```

Expected: `PERIPHERY-CLEAN` for premium/ (empty dir) and native-module/; if `renderer/` shows hits, record them in the recap (it is a second, possibly vestigial index.css — out of scope, do not edit).

- [ ] **Step 4: Full builds + SUITE REGRESSION PROTOCOL**

```bash
npx tsc --noEmit
npm run build          # tsc + vite build — proves Tailwind/PostCSS compile the new classes
# Emission check — prove the new vars/classes actually land in the built CSS
# (exit non-zero = new classes/vars not emitted — investigate before proceeding):
grep -l -- '--accent-rgb' dist/assets/*.css && grep -o 'accent-primary' dist/assets/*.css | head -1
```
Expected: all exit 0 (the greps print a dist CSS path and an `accent-primary` hit).

Run the SUITE REGRESSION PROTOCOL (Global Constraints). Expected: `comm -13` empty; excluded file passes alone.

- [ ] **Step 5: Write the manual visual QA checklist**

Create `docs/plans/verification/2026-07-25-accent-gold-crimson-manual-checklist.md`:

```markdown
# Gold/Crimson Accent Rebrand — Manual Visual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset in %TEMP%\iago-build →
`npm run dist` → install). Check EVERY item in all four combinations:
dark/light (Settings → theme) × default/modern (meeting interface theme),
at 100% overlay opacity (the default).

- [ ] Send button (meeting overlay): gold fill, dark text readable, hover state visible. MODERN: gold→crimson jelly gradient + gloss + hover lift + press effect all still fire (selector-hook regression check).
- [ ] User chat bubble: gold wash (default theme) / jelly gradient with readable dark text (modern).
- [ ] User bubble (modern): amber-tail gradient, dark text readable to the bubble's bottom edge; send button keeps the crimson tail.
- [ ] Focus rings (keyboard-Tab through Settings and the overlay): gold, visible in both themes; modern overlay ring visible against the slate panel.
- [ ] Toggles (Settings, Phone Mirror): ON = gold; the LAN-expose toggle stays AMBER with a gold focus ring; passthrough toggle is ORANGE.
- [ ] Primary action buttons (Settings save, Update modal buttons, onboarding): gold/amber fills, text readable in BOTH themes (near-black on gold in dark; white on the deepened amber #A55B00 in light), disabled state visibly muted.
- [ ] Links (meeting details markdown, AI response cards): gold family (deepened amber #A55B00 in light), readable in both themes and both interface themes. Note: light links sit at ~3.9:1 on the darkest modern-light card stop (marginal — eyeball it).
- [ ] Light theme overlay: warm (not blue) tint on panels/pills/dividers; selection highlight warm.
- [ ] Info-card categories (Help settings, About): gold / orange / rose / stone families all mutually distinguishable; provider select icons/badges correct.
- [ ] ERROR states unchanged: recording-stop button, validation errors, red pulses — still the old bright red, clearly distinct from brand crimson.
- [ ] WARNING states unchanged: amber callouts and permission warnings.
- [ ] Launcher: gold wash gradient, progress bar, "Finalizing..." spinner all gold; refresh glow gold.
- [ ] Onboarding permissions toaster + full screen: gold chips/gradients, no blue halo. "Open Settings" CTA and the active step buttons: near-black text readable on the gold->amber gradient in BOTH themes (light theme especially — never white-on-gold).
- [ ] Interface card "What should I answer?" pill: near-black text readable on the gradient in both themes; the circular arrow button keeps the crimson tail with its white icon.
- [ ] Browser extension popup: gold primary button, readable text, hover darkens (never white-on-bright-gold), gold focus ring.
- [ ] Update modal: gold progress bar + buttons.
```

- [ ] **Step 6: Commit + recap**

```bash
git add electron/audio/__tests__/AccentGoldCrimson.test.mjs docs/plans/verification/2026-07-25-accent-gold-crimson-manual-checklist.md
git commit -m "test(theme): whole-tree blue-accent acceptance sweep + manual QA checklist

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

Report a recap containing:
1. Grep survivors + justification (expected: exactly one — Google "G" wordmark gradient, third-party brand).
2. Deliberately out-of-scope color surfaces recorded for posterity: `electron/services/phoneMirrorClient.ts` teal/`#55a6ff` mini-accent (separate phone web client); `--logo-navy: #0C1430` in popup.html (brand tile, not accent); `iago-browser/store-assets/*.png` store screenshots still depict the blue accent (binary — needs regeneration outside this change); `src/components/ui/ConnectCalendarButton.tsx:169` `#6EA8FF`-to-`#8B7CFF` gradient border (part of that button's violet "Gemstone Glass" mini-brand — consistent with violet premium CTAs staying non-accent; decided during validation); `renderer/` findings from Step 3 if any.
3. Suite regression result (baseline vs sweep counts) and the excluded-file result.
4. Reminder that visual QA is pending on Windows via the manual checklist.

---

## Self-Review (performed at plan-writing time)

**1. Spec coverage.**
- Palette anchors (gold `#F0A000`/`#A55B00`, crimson `#B00000`/`#900000`, on-accent near-black/white, hover `#D98F00`/`#8F4E00`, jelly stops `#F0B010→#E08000→#B00000` with the text-bearing tail capped at `#D66600`/`#E06A10`) → Task 1 (tokens) + Task 2 (jelly). Light pair and jelly text-tail carry the 2026-07-25 validation amendments (contrast-forced; ratios recorded under the palette table). ✓
- "No hardcoded accent colors in components" → Tasks 2-8 migrate all 202 Tailwind blue-family occurrences, 13 `#007AFF`, 22 `rgba(37,99,235/59,130,246)`, plus 5 undocumented `rgba(0,122,255,*)` found in survey; Task 10's sweep test makes it permanent. ✓
- Missing semantic tokens (`--accent-secondary`, `--accent-on-accent`, gradient stops, hover, alpha-capable classes) → Task 1. ✓
- Modern Jelly recolor + lockstep attribute-selector updates → Task 2 (CSS+TSX in one commit, guarded by a dedicated lockstep test). ✓
- Light AND dark values for every touched token → Task 1 defines both; `*-rgb` sync rule documented in the CSS comment. ✓
- Decision 1 (error red/rose untouched) → Global Constraints; Task 2 explicitly skips the rose/red modern rules; crimson is a separate token. ✓
- Decision 2 (warning amber untouched) → Global Constraints; PhoneMirror amber toggle keeps amber (only its focus ring re-tokens). ✓
- Decision 3 (warm rotation + ONE shared lookup) → canonical mapping table + Task 3 module + Tasks 4-5 apply it; documented exceptions for toggles and the 9-member palette. ✓
- Decision 4 (popup.html separate mini-theme) → Task 9. ✓
- `--overlay-action-primary-*` → Task 1 Step 3. ✓
- Out of scope (electron/, ThemeManager, .worktrees, premium/, native-module/) → Global Constraints + Task 10 report-only greps. ✓
- Test-suite exclude-and-baseline protocol → Global Constraints (verbatim commands) + Task 1 Step 0 union-of-two-runs baseline + protocol runs in Tasks 1 and 10; the re-run rule and known flaky name absorb the nondeterminism validation measured (one flaky name in 1 of 3 clean-tree runs). ✓
- Sanity greps as acceptance → Task 10 Steps 1-3 (as permanent tests AND literal shell greps). ✓
- Preserve alpha/opacity/lightness structure → every mapping row keeps the original `/α`; light overlay retint preserves lightness via R/B channel swap. ✓
- Commit style → trailer block + per-task conventional commits. ✓

**1b. No silent deferrals.** No stubs, mocks, or fake behavior anywhere: every task lands real values in real files, provable by static source guards + tsc + vite build + the regression suite. The one thing that CANNOT be proven in WSL is rendered visual contrast — the spec itself acknowledges this ("manual visual QA happens on Windows afterward"); Task 10 produces the repo-conventional manual checklist covering it. No requirement was moved to "future work". The Google "G" gradient survivor is a spec-sanctioned "deliberate non-accent use", justified and allowlisted, not a deferral.

**2. Placeholder scan.** Every code step shows complete code or a complete old→new mapping row anchored by verbatim old strings. The only grep-then-apply steps (accent-secondary consumers — now a full 8-row validation-verified rewrite table with the grep still authoritative — `T.blue` references, `activeBlue` references, white-on-gradient checks) state the exact command, the exact rewrite rule, and the expected hits — they exist because consumers may drift between plan-writing and execution, and the guard tests backstop them all.

**3. Type consistency.** `getBadgeStyle(color?: string): string` / `getIconStyle(color?: string, isSelectedItem?: boolean): string` in Task 3 exactly match the deleted locals' implicit signatures, so Task 3's data-array edits are the only call-site changes. Token names are used identically across Tasks 1-10 (checked against the Token reference table). Guard-test helpers (`read`, `assertNoBlueAccents`, `walkSources`, `BLUE_CLASS_RE`, `GOOGLE_G_ALLOW`) are defined in Task 1/Task 7 before every later use; Task 7 defines `GOOGLE_G_ALLOW` and Task 10 consumes it.

Known judgment calls locked in by this plan (all within spec-granted derivation latitude, listed for the reviewer): dark `--btn-primary-bg #E08000`/hover `#F0A000` preserves the existing "dark hover lightens" direction; modern focus ring `#F0B010` (~3.5:1 on slate); modern skin forces `--accent-on-accent: #1A1A1A` in both themes (jelly gradient is theme-invariant and gold-topped); light overlay warm retint via channel swap (wash tints deliberately kept at the original 200/112/0 family after the light-accent deepening); toggle exception (sky→orange, never stone) and 9-member-palette exception (indigo→orange, sky→stone) to preserve distinguishability; popup gets an `--accent-hover` so hover never paints white-on-bright-gold.

**Validation-forced amendments (2026-07-25)** — honesty note: the following are NOT plan-time judgment calls but corrections forced by measured validation findings, folded in on 2026-07-25:
- **Light palette deepening** (falsified contrast claim): light accent `#C87000`→`#A55B00`, hover `#B36400`→`#8F4E00` (with rgb-triple, muted, `--bg-item-active`, btn-pair, and popup `--accent-600`/`--accent-hover` twins). Measured: white on `#C87000` = 3.64, on `#B36400` = 4.43 (both fail the plan's own 4.5 AA bar); after deepening, 5.13 / 6.45; light links recover to 4.73-4.91 (old blue: 4.75-4.95), marginal 3.93 only on the darkest modern-light card stop.
- **Jelly bubble text-tail split** (falsified contrast claim): `#1A1A1A` on `#B00000` = 2.36. New theme-invariant `--accent-gradient-text-to: #D66600` / `--accent-gradient-hover-text-to: #E06A10` cap the USER-BUBBLE gradient (dark text stays >=4.77 / 5.17); the icon-only SEND BUTTON keeps the full crimson tail (30-70% band clears 3:1).
- **`accent-secondary` consumer rewrites** (falsified single-consumer claim): 8 occurrences across 5 consumer files, each moved to the wash/hover/ring-appropriate token (primary/hover) because they used the OLD wash meaning — none inherits crimson silently.
- **Oracle extensions** (falsified sweep-completeness claim): `BLUE_LITERAL_RE` + Task 10's shell grep now cover the sky/indigo/cyan rgba families (14,165,233 / 99,102,241 / 6,182,212); the index.css token test guards the three blue-tinted overlay whites; missing edit rows added for Launcher:838, HelpSettings ~1292/~1294, PIS 1618/1619 + its cyan gradients, popup disabled-button styles.
- **Union baseline + re-run rule** (falsified deterministic-baseline claim): Task 1 Step 0 captures TWO sweep runs (`sort -u`); a non-empty `comm -13` triggers one re-run and only names failing in BOTH post-change runs count; known flaky name documented in protocol rule 5.
- **Task 2 scoping-comment correction** (verified with correction): App.tsx:446/:463 DO set `data-interface-theme` on the Settings/ModelSelector window wrappers; exclusivity is now a guarded invariant (lockstep test asserts SettingsPopup/ModelSelectorWindow/ToastViewport carry no jelly hook classes) instead of an incorrect comment.

