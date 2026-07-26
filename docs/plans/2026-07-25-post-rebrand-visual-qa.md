# Post-Rebrand Visual QA Fixes Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Fix the five visual-QA / UX defect clusters found after the gold/crimson rebrand: launcher CTA reads brown/dark, warning banners are illegible amber-on-amber, the settings popup vanishes en route (and the model selector never closes on app-switch), overlay-family windows ignore the opacity slider, and the UI font migrates from CDN-loaded Inter to self-hosted Atkinson Hyperlegible.

**Architecture:** All renderer changes are Tailwind-class/CSS-token edits guarded by static source-text tests (the repo's established `node:test` + source-grep convention — there is no React render harness). Electron main-process changes (window close paths) mirror the existing ModelSelector multi-path close design and are guarded by the same structural-test style. Rendered visual verification happens afterward on Windows via a manual checklist (the repo's sanctioned mechanism).

**Tech Stack:** Electron + React + Tailwind + Vite; Node built-in `node:test` runner; no vitest/jest; no lint script.

## Global Constraints

- WSL editing checkout: `/home/dan/code/iago/.worktrees/post-rebrand-visual-qa` (branch `post-rebrand-visual-qa`). ALLOWED: `npm install`, `npm run build:electron`, `node --test` (targeted files + the SUITE REGRESSION PROTOCOL), `npx tsc --noEmit`, `npm run typecheck:electron`, `npm run build` (tsc + vite build), `curl` (Task 10 font download only). FORBIDDEN: `npm run dist`, `npm start`, plain `npm test` (it NEVER terminates in WSL — `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` leaks open handles), `npm run test:ci` (transitively runs `npm test`), launching the app.
- Windows fixture-smoke + visual QA happen manually afterward via the Task 12 checklist. Rendered contrast cannot be proven in WSL.
- Main carries ~120-121 pre-existing failing top-level tests. Only NEW failing names count. Baseline is captured once in Task 1 as the UNION of TWO sweep runs. The baseline/sweep extraction captures failing names at ALL nesting depths (indent-tolerant grep), not just top level: a failing `describe` reports only its own name at top level, so a NEW regression nested inside one of the ~120 already-failing suites would otherwise be invisible to the diff (verified false-green risk).
- New guard tests go in `electron/audio/__tests__/*.test.mjs` (that directory is inside the `npm test`/sweep globs; renderer structural guards live there by repo convention — see `AccentGoldCrimson.test.mjs`). They are pure source-text tests: run them directly with `node --test <file>` — no build needed.
- Every commit: conventional-commit subject + the Amplifier co-author trailer (exact block shown in each commit step).
- No scratch files. `/tmp` protocol artifacts are never committed. Disk has ~3GB free in WSL — no large artifacts (the Atkinson woff2 set is ~100KB; deleting `src/font/Inter-4.1/` frees 60MB).
- Do NOT modify the shared accent tokens: `--accent-gradient-text-to: #D66600` has 5 live consumers + 2 test assertions and a WCAG contract (`src/index.css:76-78`). The launcher gets its OWN tokens.
- OUT OF SCOPE (do not touch): Cropper, PermissionsToaster, launcher-window modals/menus (hardcoded alpha is fine in normal windows); error red / success green semantics; hover micro-state alphas (`hover:bg-white/10` convention is established); the `renderer/` directory (dead legacy code — do not touch, do not fix); STT layer; model config. Also deliberately untouched (pre-existing, unrelated): the `ipcHandlers.ts:6629` `getWindow?.()` dead call on SettingsWindowHelper.

### SUITE REGRESSION PROTOCOL (referenced by name in tasks)

```bash
cd /home/dan/code/iago/.worktrees/post-rebrand-visual-qa
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
# Indent-tolerant + sort -u: captures NESTED failing subtest names too (a failing
# describe rolls nested regressions up under its own already-failing top-level name,
# which would otherwise false-green the diff), and dedupes repeated names.
grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
# If comm -13 is NON-empty: re-run the sweep once (same command) into /tmp/sweep2.tap,
# extract /tmp/sweep2-failures.txt the same way, and comm -13 against the baseline again.
# Only names present in BOTH post-change runs count as NEW failures.
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
```

Rules: never `--test-force-exit` the full sweep (it nondeterministically drops whole files' TAP output — false-green risk). PASS = empty `comm -13` (or, after the mandated single re-run, no name in BOTH post-change runs) AND the excluded file passes alone.

## File Structure

| File | Role in this plan |
|---|---|
| `src/index.css` | Modify — new `--launcher-cta-grad-*` tokens (T2); `.warning-banner-surface`/`.warning-banner-button` classes + modern override, orange override deletion, yellow override comment (T3); `--overlay-card-*` tokens + `.overlay-card-surface` (T9); Atkinson `@font-face` + `--font-system` (T10); IagoInterfaceCard comment reword (T8) |
| `src/components/Launcher.tsx` | Modify — CTA idle gradient + stale comment (T2); close-if-open listener, deliberately NO `data-settings-toggle` (T4) |
| `src/components/IagoInterface.tsx` | Modify — both warning banners (T3); gear `data-settings-toggle` + settings close-if-open effect (T4); AI-card token class + user-bubble intent comment (T9) |
| `electron/SettingsWindowHelper.ts` | Modify — remove blur-close, add `closeIfOpen()` (T4) |
| `electron/ipcHandlers.ts` | Modify — `settings:close-if-open` handler (T4) |
| `electron/preload.ts`, `src/types/electron.d.ts` | Modify — `settingsCloseIfOpen` API (T4) |
| `electron/main.ts` | Modify — app-level `browser-window-blur` / `did-resign-active` popup close (T5) |
| `electron/ModelSelectorWindowHelper.ts` | Modify — fix the two stale close-path comments (T5) |
| `electron/WindowHelper.ts` | Modify — skip `setFocusable(true)` churn while settings visible (T6) |
| `src/App.tsx` | Modify — `isOverlayFamilyWindow` opacity guard (T7) |
| `src/components/SettingsPopup.tsx`, `src/components/ModelSelectorWindow.tsx` | Modify — delete dead hardcoded panel classes (T8) |
| `src/components/IagoInterfaceCard.tsx` | DELETE — dead code, zero imports (T8) |
| `electron/audio/__tests__/AccentGoldCrimson.test.mjs` | Modify — drop the deleted file's sweep line (T8) |
| `src/font/atkinson-hyperlegible/` (4 × woff2 + OFL.txt) | Create (T10) |
| `tailwind.config.js` | Modify — sans stack (T10) |
| `index.html` | Modify — remove Google Fonts link, tighten CSP (T11) |
| `src/font/Inter-4.1/` | DELETE — 60MB, 154 tracked files, zero references (T11) |
| `src/components/ErrorBoundary.tsx`, `src/components/onboarding/PermissionsOnboardingFull.tsx` | Modify — inline `'Inter'` → `var(--font-system)` (T11) |
| `src/components/settings/HelpSettings.tsx` | Modify — wordmark weight (T11) |
| New guard tests (T2–T11) | Create: `electron/audio/__tests__/{LauncherCtaGradient,WarningBannerNeutralGlass,SettingsCloseIfOpen,PopupAppSwitchClose,OverlayFocusChurnGuard,OverlayOpacityFamilyWindows,OverlayPanelDeadPaint,OverlayCardSurface,FontMigrationAtkinson}.test.mjs` |
| `docs/plans/verification/2026-07-25-post-rebrand-visual-qa-manual-checklist.md` | Create — Windows manual QA checklist (T12) |

Line numbers quoted below were re-verified against this worktree at HEAD `8b6f8aa` on 2026-07-25. Earlier tasks shift later line numbers — after Task 3, locate `index.css` insertion points by the quoted anchor text, not by number.

---

### Task 1: Environment setup + regression baseline

**Files:** none modified (produces `/tmp/test-baseline-failures.txt`, never committed)

**Interfaces:**
- Consumes: clean worktree at `8b6f8aa`
- Produces: `/tmp/test-baseline-failures.txt` — the failure-name baseline every later "SUITE REGRESSION PROTOCOL" run diffs against

- [ ] **Step 1: Verify worktree + install deps**

```bash
cd /home/dan/code/iago/.worktrees/post-rebrand-visual-qa
git branch --show-current        # must print: post-rebrand-visual-qa
git status --short               # must be empty
ls node_modules >/dev/null 2>&1 || npm install
```

Expected: branch name matches; `npm install` completes without errors (first run takes minutes).

- [ ] **Step 2: Capture the baseline (UNION of TWO runs — a known flaky name otherwise false-reds later diffs)**

```bash
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base1.tap 2>&1 || true
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base2.tap 2>&1 || true
# Indent-tolerant (captures nested subtest failure names too — matches the
# SUITE REGRESSION PROTOCOL extraction exactly; see Global Constraints).
grep -hE '^ *not ok' /tmp/base1.tap /tmp/base2.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt
```

Expected: on the order of ~120-121 top-level failing names PLUS their nested subtest names (total line count varies and is NOT the contract — the name-diff protocol is; reference run: `1..1482`, 4309 tests, ~25s per run, though the current tree registers ~1509 top-level tests, so mild drift from the reference numbers is expected). Do NOT commit anything from `/tmp`.

---

### Task 2: Launcher "Start Iago" CTA — light-gold idle gradient

**Files:**
- Modify: `src/index.css` (accent token block, after line 80)
- Modify: `src/components/Launcher.tsx:842-846`
- Test: `electron/audio/__tests__/LauncherCtaGradient.test.mjs` (create)

**Interfaces:**
- Consumes: existing tokens `--accent-gradient-*` (unchanged), idle label `text-[#1A1A1A]` at `Launcher.tsx:834` (unchanged)
- Produces: CSS tokens `--launcher-cta-grad-from: #F0C020` and `--launcher-cta-grad-to: #F0A000` consumed only by the Launcher CTA idle layer

The existing `AccentGoldCrimson.test.mjs` needs NO edits in this task: its token assertions (lines 45-58) still hold (we add tokens, change none), and its same-line `from-accent-grad-from`+`text-white` sweep (lines 215-225) still holds (the CTA stops using `from-accent-grad-from`). The new guard test below carries the launcher-specific contract.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/LauncherCtaGradient.test.mjs`:

```js
// Static source-text guards for the Launcher 'Start Iago' CTA idle fill.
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
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/LauncherCtaGradient.test.mjs
```

Expected: FAIL — "index.css defines the dedicated launcher CTA gradient tokens" and "Launcher CTA idle layer uses the light-gold band…" both fail (tokens/classes don't exist yet).

- [ ] **Step 3: Add the tokens to `src/index.css`**

Current lines 79-81:

```css
--accent-gradient-text-to: #D66600;
--accent-gradient-hover-text-to: #E06A10;
--accent-glow-rgb: 224 128 0;
```

Insert between `--accent-gradient-hover-text-to` (line 80) and `--accent-glow-rgb` (line 81):

```css
/* Launcher 'Start Iago' CTA idle fill — dedicated light-gold band, NOT the
   shared jelly gradient: the #D66600 deep-amber tail read as brown/dark on
   the large launcher pill. Both stops keep the #1A1A1A label >=7:1
   (#F0C020 ~10.2:1, #F0A000 ~8.1:1). Do NOT repurpose
   --accent-gradient-text-to — it has 5 shared consumers + the WCAG
   contract documented above. */
--launcher-cta-grad-from: #F0C020;
--launcher-cta-grad-to: #F0A000;
```

- [ ] **Step 4: Rewire the CTA idle layer in `src/components/Launcher.tsx`**

Current lines 842-846:

```tsx
{/* Blue gradient layer (idle) */}
<div
    className="absolute inset-0 bg-gradient-to-b from-accent-grad-from via-accent-grad-mid to-[var(--accent-gradient-text-to)] transition-opacity duration-500 ease-out"
    style={{ opacity: isMeetingActive ? 0 : 1 }}
/>
```

Replace with:

```tsx
{/* Gold gradient layer (idle) — dedicated light-gold band, see --launcher-cta-grad-* in index.css */}
<div
    className="absolute inset-0 bg-gradient-to-b from-[var(--launcher-cta-grad-from)] to-[var(--launcher-cta-grad-to)] transition-opacity duration-500 ease-out"
    style={{ opacity: isMeetingActive ? 0 : 1 }}
/>
```

Do NOT touch line 834 (idle label `text-[#1A1A1A]` stays) or lines 848-851 (active-meeting emerald/green layer stays).

- [ ] **Step 5: Run tests — verify pass**

```bash
node --test electron/audio/__tests__/LauncherCtaGradient.test.mjs
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```

Expected: both test files PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add src/index.css src/components/Launcher.tsx electron/audio/__tests__/LauncherCtaGradient.test.mjs
git commit -F - <<'MSG'
fix(theme): light-gold idle band for the Launcher start CTA

The shared jelly gradient's #D66600 deep-amber tail made the big idle
pill read brown/dark. Dedicated tokens --launcher-cta-grad-from/to
(#F0C020 -> #F0A000, both >=7:1 against the near-black label) replace
the from/via/text-to trio on this button only; shared accent tokens and
the active-meeting green state are untouched. Guarded by
LauncherCtaGradient.test.mjs.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 3: Warning banners — neutral glass containers, amber icon+title only

**Files:**
- Modify: `src/index.css` (new `.warning-banner-surface` / `.warning-banner-button` classes; delete the orange modern override at 956-971; reword the yellow modern override comment at 936-937)
- Modify: `src/components/IagoInterface.tsx:6136-6315` (both banners)
- Test: `electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs` (create)

**Interfaces:**
- Consumes: existing text classes `overlay-text-primary` / `overlay-text-secondary` / `overlay-text-muted` (`src/index.css:1287-1301`; NOTE: `text-primary` is NOT a valid Tailwind class in this repo — the token classes are `text-text-primary` etc., and inside the overlay the `overlay-text-*` CSS classes are the convention)
- Produces: CSS classes `.warning-banner-surface` (container) and `.warning-banner-button` (action buttons), both DELIBERATELY opacity-independent (fixed alphas, not `--overlay-strength` tokens)

Root cause being fixed: hue collision — container `bg-yellow-500/10` + icon badge `bg-yellow-500/20` + yellow text all blend into the new gold brand chrome. Approved design: neutral glass container, amber/orange ICON + TITLE retained for warning semantics, body/buttons on standard neutral treatments.

The modern-skin overrides use substring selectors (`[class*="bg-yellow-500/10"]`). The yellow one has `bg-yellow-500/10` consumers beyond this banner (`ProfileIntelligenceSettings.tsx` ×3, `settings/AIProvidersSettings.tsx:1121`) — KEEP it, reword its comment. The orange one is scoped under `[data-interface-theme="modern"]`. Other `bg-orange-500/10` literals DO exist repo-wide (`src/utils/cardColorFamilies.ts:14,29`, `Launcher.tsx:615`, `ProfileIntelligenceSettings.tsx:1259,1380`, `settings/HelpSettings.tsx:1266,1709`, `settings/AIProvidersSettings.tsx:700`), but none can ever sit under the modern attribute: the attribute is applied at exactly four DOM sites — the meeting-overlay content div (`IagoInterface.tsx:5977`), the settings-popup and model-selector window roots (`App.tsx:446,463`), and the resize-toggle button (`ui/ResizeToggle.tsx:73`) — and of those subtrees only the meeting overlay contains a `bg-orange-500/10` literal (this banner). The settings components with orange literals render only in the launcher window (`SettingsOverlay` at `App.tsx:545`, profile modal at `App.tsx:615`, `cardColorFamilies` consumed only by `SettingsOverlay`/`HelpSettings`), and the launcher tree never carries the attribute. So DELETE the orange block after the banner stops using the class (Step 4 verifies the scoping before deleting).

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs`:

```js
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
  assert.equal(tsx.split('warning-banner-surface').length - 1, 2, 'both banners use .warning-banner-surface');
  assert.equal(tsx.split('warning-banner-button').length - 1, 3, 'all three action buttons use .warning-banner-button');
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
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs
```

Expected: FAIL on all three tests.

- [ ] **Step 3: Add the surface classes to `src/index.css`**

Locate the `.overlay-subtle-surface` rule (currently lines 1204-1207):

```css
.overlay-subtle-surface {
  background: var(--overlay-chip-bg);
  border-color: var(--overlay-border-soft);
}
```

Insert immediately AFTER it:

```css
/* Warning banners (Audio Capture Issue / Transcription Not Configured).
   DELIBERATELY opacity-INDEPENDENT: warnings must stay legible even at
   minimum overlay opacity, so these use fixed alphas — do NOT switch them
   to the --overlay-strength-reactive tokens above. Neutral glass so the
   amber/orange icon + title carry the warning semantics (post-rebrand fix:
   amber-on-amber-on-amber blended into the gold brand chrome). */
.warning-banner-surface {
  background: rgba(56, 61, 73, 0.92);
  border-color: rgba(255, 255, 255, 0.10);
}

[data-theme='light'] .warning-banner-surface {
  background: rgba(255, 251, 248, 0.92);
  border-color: rgba(0, 0, 0, 0.10);
}

.warning-banner-button {
  background: rgba(255, 255, 255, 0.10);
  border-color: rgba(255, 255, 255, 0.12);
}

.warning-banner-button:hover {
  background: rgba(255, 255, 255, 0.16);
}

[data-theme='light'] .warning-banner-button {
  background: rgba(0, 0, 0, 0.05);
  border-color: rgba(0, 0, 0, 0.10);
}

[data-theme='light'] .warning-banner-button:hover {
  background: rgba(0, 0, 0, 0.09);
}
```

Then locate the modern-skin `.overlay-subtle-surface` override (currently lines 763-773, comment "Neutral white-tinted panel so the colored accent on each card's header stays the focus.") and insert immediately AFTER that block:

```css
/* Warning banners under the modern skin — same neutral white-tinted
   treatment as .overlay-subtle-surface above (fixed alphas; deliberately
   opacity-independent, see .warning-banner-surface). */
[data-interface-theme="modern"] .warning-banner-surface {
  background: rgba(255, 255, 255, 0.05) !important;
  border-color: rgba(255, 255, 255, 0.10) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.08),
    0 2px 8px rgba(0, 0, 0, 0.18) !important;
}

[data-interface-theme="modern"] .warning-banner-button {
  background: rgba(255, 255, 255, 0.10) !important;
  border-color: rgba(255, 255, 255, 0.14) !important;
}

[data-interface-theme="modern"] .warning-banner-button:hover {
  background: rgba(255, 255, 255, 0.16) !important;
}
```

- [ ] **Step 4: Update the old modern-skin substring overrides in `src/index.css`**

First verify the orange selector's scoping. A bare repo-wide grep for `bg-orange-500/10` is NOT the gate — that literal exists in 8 other places (`cardColorFamilies.ts`, `Launcher.tsx`, `ProfileIntelligenceSettings.tsx`, `settings/HelpSettings.tsx`, `settings/AIProvidersSettings.tsx`), all launcher-window-only per the scoping analysis above. The gate is the two-part scoping check:

```bash
grep -rn 'data-interface-theme=' src/ --include='*.tsx'    # every apply/read site of the attribute
grep -n 'bg-orange-500/10' src/components/IagoInterface.tsx src/components/SettingsPopup.tsx src/components/ModelSelectorWindow.tsx src/components/ui/ResizeToggle.tsx   # orange literals inside attr-bearing subtrees
```

Expected: first command prints exactly five sites — the four apply-sites `App.tsx:446`, `App.tsx:463`, `components/ui/ResizeToggle.tsx:73`, `components/IagoInterface.tsx:5977`, plus the read-only `document.querySelector` at `components/MeetingChatOverlay.tsx:142`; second prints ONLY `IagoInterface.tsx:6273` (which Step 5 changes). If the attribute has gained a new apply-site or a new orange literal appears inside an attr-bearing subtree, KEEP the orange block, drop the `!css.includes('[class*="bg-orange-500/10"]')` assertion from the Step 1 guard test, and reword the commit-message sentence about the orange override to say it was kept and why; otherwise:

DELETE the orange block (currently lines 955-971):

```css
/* Orange — STT warning callout. */
[data-interface-theme="modern"] [class*="bg-orange-500/10"] {
  background:
    linear-gradient(160deg,
      rgba(255, 255, 255, 0.18) 0%,
      rgba(255, 255, 255, 0.00) 45%,
      rgba(0, 0, 0, 0.08) 100%
    ),
    rgba(249, 115, 22, 0.22) !important;
  border-color: rgba(249, 115, 22, 0.32) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.38),
    inset 0 -1px 0 rgba(0, 0, 0, 0.14),
    inset 0 0 0 1px rgba(255, 255, 255, 0.10),
    0 6px 16px rgba(234, 179, 8, 0.28),
    0 2px 5px rgba(0, 0, 0, 0.18) !important;
}
```

(Match on the selector line; the exact box-shadow rgba values in the file are authoritative — delete the whole rule block from the comment line through its closing `}`.)

REWORD the yellow block's comment (currently lines 936-937):

```css
/* Yellow — system-audio permission warning. Mirrors Liquid Glass recipe
   but uses the 160deg sheen direction Modern adopts elsewhere. */
```

becomes:

```css
/* Yellow gold-glass recipe for bg-yellow-500/10 chips (settings-window
   surfaces: ProfileIntelligenceSettings, AIProvidersSettings). The overlay
   warning banners no longer use this — they use .warning-banner-surface
   (neutral glass). */
```

The yellow rule body (lines 938-953) is unchanged.

- [ ] **Step 5: Migrate both banners in `src/components/IagoInterface.tsx`**

**5a — Audio Capture banner container (line 6138).** Old:

```tsx
                <div className="flex items-center justify-between mx-4 mt-3 mb-1 px-3.5 py-2.5 bg-yellow-500/10 border border-yellow-500/20 rounded-[12px] shadow-sm relative no-drag group/warning">
```

New (and add the intent comment line directly above the `{systemAudioWarning && (` line at 6137):

```tsx
              {/* Warning banners are DELIBERATELY opacity-independent
                  (fixed alphas in index.css, not --overlay-strength tokens):
                  warnings must stay legible at low overlay opacity. */}
```

```tsx
                <div className="flex items-center justify-between mx-4 mt-3 mb-1 px-3.5 py-2.5 warning-banner-surface border rounded-[12px] shadow-sm relative no-drag group/warning">
```

**5b — Audio Capture body text (line 6162).** Old:

```tsx
                    <p className="text-[11px] text-yellow-600/70 dark:text-yellow-400/60 leading-snug pl-[26px]">
```

New:

```tsx
                    <p className="text-[11px] overlay-text-secondary leading-snug pl-[26px]">
```

**5c — primary action button (line 6202).** Old:

```tsx
                            className="px-3 py-1.5 rounded-lg bg-yellow-500/15 hover:bg-yellow-500/25 text-yellow-700 dark:text-yellow-500 text-[11px] font-semibold transition-all active:scale-95 border border-yellow-500/20 shadow-sm"
```

New:

```tsx
                            className="px-3 py-1.5 rounded-lg warning-banner-button overlay-text-primary text-[11px] font-semibold transition-all active:scale-95 border shadow-sm"
```

**5d — Repair Permissions button (line 6251).** Old:

```tsx
                              className="px-3 py-1.5 rounded-lg bg-yellow-500/10 hover:bg-yellow-500/20 text-yellow-700 dark:text-yellow-500 text-[11px] font-medium transition-all active:scale-95 border border-yellow-500/15 disabled:opacity-60 disabled:cursor-not-allowed"
```

New:

```tsx
                              className="px-3 py-1.5 rounded-lg warning-banner-button overlay-text-primary text-[11px] font-medium transition-all active:scale-95 border disabled:opacity-60 disabled:cursor-not-allowed"
```

**5e — dismiss button (line 6262).** Old:

```tsx
                      className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 text-yellow-600/50 hover:text-yellow-700 dark:text-yellow-500/50 dark:hover:text-yellow-400 transition-colors absolute top-1 right-1 opacity-0 group-hover/warning:opacity-100"
```

New:

```tsx
                      className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 overlay-text-muted transition-colors absolute top-1 right-1 opacity-0 group-hover/warning:opacity-100"
```

**5f — Transcription banner, same pattern.** Container (line 6273) old:

```tsx
                <div className="flex items-center justify-between mx-4 mt-3 mb-1 px-3.5 py-2.5 bg-orange-500/10 border border-orange-500/20 rounded-[12px] shadow-sm relative no-drag group/stt-warning">
```

New (with the same style of intent comment above the `{sttNotConfigured && (` line at 6272 — one short line is fine: `{/* Deliberately opacity-independent — see the Audio Capture banner note above. */}`):

```tsx
                <div className="flex items-center justify-between mx-4 mt-3 mb-1 px-3.5 py-2.5 warning-banner-surface border rounded-[12px] shadow-sm relative no-drag group/stt-warning">
```

Body (line 6293) old → new:

```tsx
                    <p className="text-[11px] text-orange-600/70 dark:text-orange-400/60 leading-snug pl-[26px]">
```

```tsx
                    <p className="text-[11px] overlay-text-secondary leading-snug pl-[26px]">
```

Open Settings button (line 6302) old → new:

```tsx
                      className="px-3 py-1.5 rounded-lg bg-orange-500/15 hover:bg-orange-500/25 text-orange-700 dark:text-orange-500 text-[11px] font-semibold transition-all active:scale-95 border border-orange-500/20 shadow-sm"
```

```tsx
                      className="px-3 py-1.5 rounded-lg warning-banner-button overlay-text-primary text-[11px] font-semibold transition-all active:scale-95 border shadow-sm"
```

Dismiss button (line 6308) old → new:

```tsx
                      className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 text-orange-600/50 hover:text-orange-700 dark:text-orange-500/50 dark:hover:text-orange-400 transition-colors absolute top-1 right-1 opacity-0 group-hover/stt-warning:opacity-100"
```

```tsx
                      className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/10 overlay-text-muted transition-colors absolute top-1 right-1 opacity-0 group-hover/stt-warning:opacity-100"
```

Titles (6140/6275), icon badges (6141/6276), and icon SVG colors (6143/6278) are NOT touched — amber/orange icon + title is the retained warning semantic.

- [ ] **Step 6: Run tests — verify pass**

```bash
node --test electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```

Expected: all PASS; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/index.css src/components/IagoInterface.tsx electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs
git commit -F - <<'MSG'
fix(theme): neutral-glass warning banners (amber only on icon + title)

Amber container + amber badge + amber text blended into the new gold
brand chrome and made both overlay banners illegible. Containers, body
text and action buttons move to neutral fixed-alpha glass
(.warning-banner-surface / .warning-banner-button — deliberately
opacity-independent so warnings stay legible at low overlay opacity);
icon + title keep amber/orange for warning semantics. The orange
modern-skin substring override is deleted: the remaining
bg-orange-500/10 literals all render in the launcher window, which
never carries data-interface-theme="modern", and the other attr-bearing
subtrees (settings popup, model selector, resize toggle) contain none —
the banner was the override's only live consumer. The yellow one stays
for its settings-window consumers with an updated comment.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 4: Settings popup — outside-click close replaces blur-close

**Files:**
- Modify: `electron/SettingsWindowHelper.ts:238-247` (remove blur handler), add `closeIfOpen()` after `closeWindow()` (line 141)
- Modify: `electron/ipcHandlers.ts` (after line 2171)
- Modify: `electron/preload.ts` (interface ~line 357, impl ~line 1703)
- Modify: `src/types/electron.d.ts` (after line 111)
- Modify: `src/components/IagoInterface.tsx` (new effect after line 5814; gear button at 6861)
- Modify: `src/components/Launcher.tsx` (new effect only — its settings button at 664-672 deliberately gets NO guard attribute; see Step 7)
- Test: `electron/audio/__tests__/SettingsCloseIfOpen.test.mjs` (create)

**Interfaces:**
- Consumes: `SettingsWindowHelper.closeWindow(): void` (line 136), `lastBlurTime` guard read at line 71, ModelSelector's pattern: renderer capture handler `IagoInterface.tsx:5805-5814` → `ipcHandlers.ts:4087-4092`
- Produces: `public closeIfOpen(): void` on `SettingsWindowHelper` (Task 5 calls it from main.ts); IPC channel `settings:close-if-open`; renderer API `window.electronAPI.settingsCloseIfOpen(): Promise<void>`; guard attribute `data-settings-toggle="true"` on the overlay gear button ONLY (the popup's sole toggler — the launcher gear opens the in-window `SettingsOverlay`, not this popup, and is deliberately NOT exempt)

Diagnosis (verified): the settings window's SOLE close path is `on('blur')` (`SettingsWindowHelper.ts:243-247`). It is a stealth NSPanel (`type:'panel'` line 185, `applyStealthToWindow` line 227) parented to the overlay; `WindowHelper.syncOverlayInteractionPolicy` flips `setFocusable(true)` on the overlay as the pointer crosses painted content en route to the popup → spurious blur → instant close. ModelSelector already solved this by removing blur-close and using a renderer mousedown-capture close.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/SettingsCloseIfOpen.test.mjs`:

```js
// Structural guards for the Settings popup close redesign.
// The popup used a per-window 'blur' listener as its ONLY close path —
// unreliable under NSPanel-nonactivating, and spuriously fired by the
// overlay's setFocusable(true) hover churn (popup vanished while the
// pointer travelled from the gear button to the panel). It now mirrors
// ModelSelector: renderer mousedown-capture -> settings:close-if-open IPC,
// guarded by data-settings-toggle. Source-grep style per
// SettingsAnchorDeterministic.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('SettingsWindowHelper: blur is no longer a close path; closeIfOpen exists', () => {
  const src = read('electron/SettingsWindowHelper.ts');
  assert.ok(!/\.on\(\s*['"]blur['"]/.test(src),
    'BUG: per-window blur close must be gone (races with overlay focus churn)');
  assert.match(src, /public closeIfOpen\(\): void/,
    'BUG: closeIfOpen() is the outside-click/app-switch close path');
  assert.match(src, /closeIfOpen[\s\S]*?lastBlurTime\s*=\s*Date\.now\(\)/,
    'BUG: closeIfOpen must arm the 250ms toggle-race guard (lastBlurTime)');
});

test('settings:close-if-open IPC is wired end-to-end', () => {
  assert.match(read('electron/ipcHandlers.ts'), /safeHandle\('settings:close-if-open'/);
  assert.match(read('electron/preload.ts'), /settingsCloseIfOpen:.*settings:close-if-open/s);
  assert.match(read('src/types/electron.d.ts'), /settingsCloseIfOpen: \(\) => Promise<void>/);
});

test('outside-click close is registered in BOTH renderer windows; guard attr on overlay gear ONLY', () => {
  const overlay = read('src/components/IagoInterface.tsx');
  const launcher = read('src/components/Launcher.tsx');
  for (const [name, src] of [['IagoInterface', overlay], ['Launcher', launcher]]) {
    assert.ok(src.includes('settingsCloseIfOpen'), `BUG: ${name} must fire settings:close-if-open on mousedown`);
    assert.ok(src.includes('[data-settings-toggle="true"]'), `BUG: ${name} capture handler must skip the toggle button`);
  }
  // Occurrence counting: the closest() selector string itself contains
  // data-settings-toggle="true", so a bare includes() cannot see the JSX
  // attribute. The overlay gear (the popup's SOLE toggler) must carry it
  // (selector + JSX attribute = 2 occurrences). The launcher gear must
  // NOT: it opens the in-window SettingsOverlay, not the popup, and
  // exempting it would strand a screenshot-restored popup open.
  const count = (src) => src.split('data-settings-toggle="true"').length - 1;
  assert.ok(count(overlay) >= 2, 'BUG: IagoInterface gear button needs the JSX guard attribute');
  assert.equal(count(launcher), 1, 'BUG: Launcher must contain only the selector occurrence — its gear gets NO guard attribute');
});
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/SettingsCloseIfOpen.test.mjs
```

Expected: FAIL on all three tests.

- [ ] **Step 3: Rework `electron/SettingsWindowHelper.ts`**

Replace lines 238-247 (comment block + blur handler):

```ts
        // Hide on blur instead of close, to keep state?
        // Or just let user close it.
        // User asked for "independent window", maybe sticky?
        // Let's keep it simple: clicks outside close it if we want "popover" behavior.
        // For now, let it stay open until toggled or ESC.
        this.settingsWindow.on('blur', () => {
            if (this.ignoreBlur) return;
            this.lastBlurTime = Date.now();
            this.closeWindow();
        })
```

with:

```ts
        // Close-on-blur is intentionally NOT wired up here (mirrors
        // ModelSelectorWindowHelper). Under NSPanel-nonactivating +
        // becomesKeyOnlyIfNeeded the panel may never become key, so blur is
        // unreliable — and the overlay's setFocusable(true) hover churn
        // (WindowHelper.syncOverlayInteractionPolicy) fired spurious blurs
        // that closed the popup while the pointer travelled from the gear
        // button to the panel. Close paths instead:
        //   • renderer mousedown-capture in IagoInterface.tsx AND
        //     Launcher.tsx fires `settings:close-if-open` for outside
        //     clicks. data-settings-toggle exempts only the overlay
        //     gear (this window's sole toggler); the launcher gear is
        //     NOT exempt — it opens the in-window SettingsOverlay, not
        //     this window.
        //   • main.ts app-level 'browser-window-blur' (+ macOS
        //     'did-resign-active') closes it when the user switches apps.
        //   • the gear button toggles it closed via toggle-settings-window.
```

Then add `closeIfOpen()` immediately after `closeWindow()` (lines 136-141):

```ts
    /**
     * Close only if currently visible — the outside-click / app-switch
     * path. Arms lastBlurTime so an outside mousedown that lands within
     * 250ms of a gear click can't instantly re-open the window (same
     * toggle-race guard semantics the old blur path used — see the guard
     * read in toggleWindow()).
     */
    public closeIfOpen(): void {
        if (this.settingsWindow && !this.settingsWindow.isDestroyed() && this.settingsWindow.isVisible()) {
            this.lastBlurTime = Date.now();
            this.closeWindow();
        }
    }
```

Leave `lastBlurTime` (line 38), the guard read in `toggleWindow` (line 71), the reset on `'show'` (line 264), `ignoreBlur`/`setIgnoreBlur` (still called from main.ts dock transitions), and everything else untouched.

- [ ] **Step 4: Add the IPC handler in `electron/ipcHandlers.ts`**

After the `close-settings-window` handler (lines 2169-2171):

```ts
  safeHandle('close-settings-window', () => {
    appState.settingsWindowHelper.closeWindow();
  });
```

add:

```ts
  // Outside-click / app-switch close for the Settings popup — mirrors
  // model-selector:close-if-open below (~:4087). No-op when closed.
  safeHandle('settings:close-if-open', () => {
    appState.settingsWindowHelper.closeIfOpen();
  });
```

- [ ] **Step 5: Expose the renderer API**

`electron/preload.ts` — in the `ElectronAPI` interface next to `toggleSettingsWindow` (~line 357), add:

```ts
  settingsCloseIfOpen: () => Promise<void>;
```

In the implementation object next to `toggleSettingsWindow` (~line 1703), add:

```ts
  settingsCloseIfOpen: () => ipcRenderer.invoke('settings:close-if-open'),
```

`src/types/electron.d.ts` — after `closeSettingsWindow` (line 111), add:

```ts
  settingsCloseIfOpen: () => Promise<void>
```

- [ ] **Step 6: Register the capture-phase mousedown listener in BOTH renderer windows**

`src/components/IagoInterface.tsx` — immediately after the existing model-selector effect (lines 5805-5814), add:

```tsx
  // ── Settings popup click-outside close ──
  //
  // Mirrors the ModelSelector fix above: the settings NSPanel may never
  // become key, so blur cannot be trusted (and the overlay's
  // setFocusable(true) hover churn used to blur-close it mid-mouse-travel).
  // Fire close-if-open on every overlay mousedown EXCEPT the gear button
  // (data-settings-toggle), which toggles via toggle-settings-window.
  useEffect(() => {
    if (!window.electronAPI?.settingsCloseIfOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-settings-toggle="true"]')) return;
      window.electronAPI.settingsCloseIfOpen().catch(() => {});
    };
    document.addEventListener('mousedown', onMouseDown, true); // capture phase
    return () => document.removeEventListener('mousedown', onMouseDown, true);
  }, []);
```

`src/components/Launcher.tsx` — add the identical effect inside the component body near its other `useEffect` hooks. Why the launcher needs it (verified 2026-07-25): the launcher gear does NOT open the detached popup — it calls `onOpenSettings()` → the in-window `SettingsOverlay` (`App.tsx:538,545`); every `toggleSettingsWindow` caller lives in `IagoInterface.tsx`. But popup-over-launcher IS a code-supported state: `restoreWindowsAfterScreenshot` (`electron/main.ts:6693-6699`) re-shows a popup that was visible at screenshot time even when the same restore calls `switchToLauncher`, and `WindowHelper.ts:518-531` repositions the popup on launcher move/resize for exactly that state — while nothing in `switchToLauncher`/`hideMainWindow`/`showMainWindow` closes it. This listener is that orphaned popup's only outside-click close path. Confirm `useEffect` is already imported from `react` — it is used elsewhere in the file:

```tsx
    // Settings popup click-outside close — see IagoInterface.tsx. The
    // launcher gear never opens the detached popup (it opens the
    // in-window SettingsOverlay), but restoreWindowsAfterScreenshot
    // (main.ts) can re-show a still-open popup alongside the launcher,
    // and nothing else closes it here — so launcher clicks must dismiss
    // it too. No launcher element carries data-settings-toggle (the
    // gear is deliberately NOT exempt); the closest() check just keeps
    // this effect identical to the overlay's.
    useEffect(() => {
        if (!window.electronAPI?.settingsCloseIfOpen) return;
        const onMouseDown = (e: MouseEvent) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest?.('[data-settings-toggle="true"]')) return;
            window.electronAPI.settingsCloseIfOpen().catch(() => {});
        };
        document.addEventListener('mousedown', onMouseDown, true);
        return () => document.removeEventListener('mousedown', onMouseDown, true);
    }, []);
```

- [ ] **Step 7: Add the guard attribute to the overlay gear button ONLY**

`src/components/IagoInterface.tsx:6861` — the gear button opens as:

```tsx
                      <button
                        onClick={(e) => {
```

becomes:

```tsx
                      <button
                        data-settings-toggle="true"
                        onClick={(e) => {
```

Do NOT add the attribute to the launcher's settings button (`Launcher.tsx:664-672`): it opens the in-window `SettingsOverlay`, not the detached popup, so it is not a toggle button for this window. Exempting it would leave a screenshot-restore-orphaned popup floating while the launcher's own settings UI opens on top; treating the gear click as an ordinary outside click (popup closes, then `SettingsOverlay` opens) is the desired behavior. The Step 1 guard test pins this asymmetry via attribute occurrence counts.

- [ ] **Step 8: Run tests + typechecks — verify pass**

```bash
node --test electron/audio/__tests__/SettingsCloseIfOpen.test.mjs
node --test electron/audio/__tests__/SettingsAnchorDeterministic.test.mjs
npm run typecheck:electron
npx tsc --noEmit
```

Expected: both test files PASS; both typechecks clean.

- [ ] **Step 9: Commit**

```bash
git add electron/SettingsWindowHelper.ts electron/ipcHandlers.ts electron/preload.ts src/types/electron.d.ts src/components/IagoInterface.tsx src/components/Launcher.tsx electron/audio/__tests__/SettingsCloseIfOpen.test.mjs
git commit -F - <<'MSG'
fix(windows): settings popup closes on outside click, not spurious blur

The popup's sole close path was on('blur') — a stealth NSPanel may never
become key, and the overlay's setFocusable(true) hover churn fired
spurious blurs that closed the popup while the mouse travelled toward
it. Adopt ModelSelector's design: renderer mousedown-capture fires a
settings:close-if-open IPC in both the overlay and launcher windows
(the screenshot-restore flow can re-show the popup alongside the
launcher, where nothing else closed it). data-settings-toggle exempts
only the overlay gear — the popup's sole toggler; the launcher gear
opens the in-window SettingsOverlay and is deliberately not exempt.
closeIfOpen() arms the existing 250ms lastBlurTime toggle-race guard
so gear-toggle semantics are preserved.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 5: App-level close-on-app-switch for BOTH popups (the missing handler)

**Files:**
- Modify: `electron/main.ts` (insert at ~line 7826, immediately before the `preloadWindow()` calls)
- Modify: `electron/ModelSelectorWindowHelper.ts:189-194` and `:216-228` (stale comments)
- Test: `electron/audio/__tests__/PopupAppSwitchClose.test.mjs` (create)

**Interfaces:**
- Consumes: `SettingsWindowHelper.closeIfOpen()` (Task 4); `ModelSelectorWindowHelper.getWindow(): BrowserWindow | null` (line 29) and `hideWindow(): void` (line 91 — there is NO `isVisible()` method on this helper); `AppState.getInstance()` with public fields `settingsWindowHelper` / `modelSelectorWindowHelper` (main.ts:552-553); local `appState` variable in scope inside `initializeApp()`
- Produces: app-level `browser-window-blur` (+ macOS `did-resign-active`) handler that closes both popups when the user switches apps

Verified: `ModelSelectorWindowHelper.ts:224-226` documents a main.ts app-level blur fallback that DOES NOT EXIST (grep: the only hits are the comment itself). Consequence: the model selector stays open when the user clicks another application — the inverse of the settings bug. This task implements the documented handler ONCE for both popups.

Load-bearing validation findings (2026-07-25, full evidence in the workflow logs):
- `did-resign-active` is real AND typed in Electron 33.4.11 (`electron.d.ts:457`, `docs/api/app.md:161`) — use the plain typed `app.on(...)`; no cast.
- **macOS stealth caveat (verified limitation):** this app applies `_setPreventsActivation` + `becomesKeyOnlyIfNeeded` unconditionally, so the app may never become "active" on macOS. The settings popup is shown with `focus()` (default `activate=true`) and is expected to become key → its blur→null path should fire on app-switch. The model selector's sole invoker passes `activate:false` and the window has no text inputs, so it likely NEVER receives blur and `did-resign-active` never fires while the app was never active — **on macOS in stealth flow, this handler is expected to be a no-op for the model selector**. Do NOT word tests/comments as fixing the macOS model-selector case; the real future fix is an `NSWorkspace.didActivateApplication` observer (out of scope here). Windows behavior (the platform this plan's QA gate covers) is unaffected.
- **Native-dialog interaction (checked, acceptable — analysis corrected 2026-07-25):** Electron native dialogs (`dialog.showOpenDialog`) leave `getFocusedWindow() === null` while the user is still in the app, so a dialog opened while a popup is visible closes that popup through this handler. All 3 dialog sites in this repo (`ipcHandlers.ts:5156/5713/6344`) are launcher-window-only UI. The popup toggles only from the overlay, but launcher+popup coexistence IS reachable: `restoreWindowsAfterScreenshot` (`main.ts:6693-6699`) re-shows a popup that was visible at screenshot time even when the same restore switches to the launcher (and `WindowHelper.ts:518-531` repositions the popup on launcher move/resize for exactly that state). In that orphaned-popup state a dialog-triggered close is consistent with the outside-click design — Task 4's launcher listener would close the popup on the next launcher mousedown anyway — an acceptable benign close, not a hazard. The handler comment below documents this so a future dialog reachable from a popup itself knows to add a guard.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/PopupAppSwitchClose.test.mjs`:

```js
// Structural guards for the app-level popup close-on-app-switch handler.
// ModelSelectorWindowHelper's close-path comment promised a main.ts
// 'browser-window-blur' / 'did-resign-active' subscription that was never
// implemented — the model selector stayed open when the user clicked into
// another application. This guard fails loudly if the handler (or the
// comment honesty) regresses. Source-grep style per repo convention; an
// import-from-main behavioral test is impossible (main.ts has heavy
// load-time side effects — see StealthIpcHandlerRegistration.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('main.ts registers the app-level popup close handler', () => {
  const src = read('electron/main.ts');
  assert.match(src, /app\.on\('browser-window-blur'/, 'BUG: browser-window-blur handler missing');
  assert.match(src, /BrowserWindow\.getFocusedWindow\(\)\s*===\s*null/, 'BUG: must close only when focus left the app');
  assert.match(src, /did-resign-active/, 'BUG: macOS needs did-resign-active (nonactivating panels never blur)');
  assert.match(src, /settingsWindowHelper\.closeIfOpen\(\)/, 'BUG: must close the settings popup');
  assert.match(src, /modelSelectorWindowHelper[\s\S]{0,200}?hideWindow\(\)/, 'BUG: must close the model selector');
});

test('ModelSelectorWindowHelper comments no longer describe nonexistent close paths', () => {
  const src = read('electron/ModelSelectorWindowHelper.ts');
  assert.ok(!src.includes("model selector also uses `on('blur')`"),
    'BUG: stale ready-to-show comment describes a blur handler that does not exist');
});
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/PopupAppSwitchClose.test.mjs
```

Expected: FAIL on both tests.

- [ ] **Step 3: Implement the handler in `electron/main.ts`**

Locate (currently lines 7826-7828):

```ts
  // Pre-create detached overlay companion windows in background for faster first open
  appState.settingsWindowHelper.preloadWindow()
  appState.modelSelectorWindowHelper.preloadWindow()
```

Insert immediately BEFORE that block:

```ts
  // Close the detached popup panels (settings + model selector) when the
  // user switches to another application. Per-window blur is unreliable
  // under NSPanel-nonactivating (the panel may never become key), so this
  // is the app-level fallback the ModelSelectorWindowHelper close-path
  // design documents. win/linux: 'browser-window-blur' with no
  // newly-focused window means focus left the app. macOS: nonactivating
  // panels may produce no blur at all, so 'did-resign-active' catches the
  // app deactivation directly.
  //
  // KNOWN LIMITS (load-bearing review, 2026-07-25):
  // - Native dialogs (dialog.showOpenDialog) leave getFocusedWindow()
  //   null while the user is still in the app, so a dialog opened while
  //   a popup is visible closes it. Acceptable today: all 3 dialog
  //   sites are launcher-only UI, and the only launcher+popup
  //   coexistence is a popup re-shown over the launcher by the
  //   screenshot-restore flow (restoreWindowsAfterScreenshot) — closing
  //   that orphaned popup matches the outside-click design. If you add
  //   a dialog reachable from a popup itself, add an open-dialog guard
  //   here.
  // - macOS stealth (_setPreventsActivation + becomesKeyOnlyIfNeeded):
  //   the app may never become active, so 'did-resign-active' may never
  //   fire, and the model selector (shown with activate:false, no text
  //   inputs) may never blur — this handler is expected to be a NO-OP
  //   for the model selector on macOS. Real fix if it matters:
  //   NSWorkspace.didActivateApplication observer.
  const closePopupsOnAppLeave = () => {
    try {
      // Deliberate log: QA observability for the focus-heuristic checks.
      console.log('[Main] app-switch detected — closing popup panels');
      const st = AppState.getInstance();
      st.settingsWindowHelper.closeIfOpen();
      const msWin = st.modelSelectorWindowHelper.getWindow();
      if (msWin && !msWin.isDestroyed() && msWin.isVisible()) {
        st.modelSelectorWindowHelper.hideWindow();
      }
    } catch (err) {
      console.error('[Main] closePopupsOnAppLeave failed:', err);
    }
  };
  app.on('browser-window-blur', () => {
    // Defer one tick: during intra-app focus transfers getFocusedWindow()
    // is transiently null; after the tick it points at the newly-focused
    // window (or stays null when the user really left the app). NOTE:
    // this ordering is empirically reliable but not a documented Electron
    // guarantee — it is the FIRST thing the Windows manual QA checklist
    // exercises.
    setTimeout(() => {
      if (BrowserWindow.getFocusedWindow() === null) closePopupsOnAppLeave();
    }, 0);
  });
  if (process.platform === 'darwin') {
    // 'did-resign-active' is a typed app event in Electron 33.4.11
    // (electron.d.ts:457) — no cast needed.
    app.on('did-resign-active', () => closePopupsOnAppLeave());
  }
```

`app`, `BrowserWindow`, and `AppState` are all already in scope in `main.ts`. `initializeApp()` runs once (single-instance lock at the top), so no re-registration guard is needed — but keep the registration inside `initializeApp()` alongside the other `app.on(...)` wiring.

- [ ] **Step 4: Fix the two stale comments in `electron/ModelSelectorWindowHelper.ts`**

**4a** — lines 189-194, old:

```ts
            // NOTE: model selector also uses `on('blur')` to auto-close
            // (line below). With panel-nonactivating + becomesKeyOnlyIfNeeded,
            // blur semantics are subtle — the window may not become key on
            // click and therefore never receives blur. If that proves
            // problematic, the close-on-blur handler should switch to a
            // click-outside listener registered on the parent overlay.
```

New:

```ts
            // NOTE: there is deliberately NO per-window blur close here.
            // With panel-nonactivating + becomesKeyOnlyIfNeeded the window
            // may never become key on click and therefore never receives
            // blur. Close paths: renderer mousedown-capture (outside
            // clicks) + the main.ts app-level handler (app switches) —
            // see the comment block near the bottom of createWindow.
```

**4b** — lines 224-226 inside the close-path design comment, old:

```ts
        //   • main.ts subscribes to app.on('did-resign-active') (macOS) /
        //     'browser-window-blur' + getFocusedWindow()===null (win/linux)
        //     to auto-close when the user clicks any other application.
```

New (now true — point at the real location):

```ts
        //   • main.ts (initializeApp, closePopupsOnAppLeave) subscribes to
        //     app.on('did-resign-active') (macOS) / 'browser-window-blur' +
        //     getFocusedWindow()===null (win/linux) to auto-close when the
        //     user clicks any other application.
```

- [ ] **Step 5: Run tests + typecheck — verify pass**

```bash
node --test electron/audio/__tests__/PopupAppSwitchClose.test.mjs
npm run typecheck:electron
```

Expected: PASS; typecheck clean.

- [ ] **Step 6: Commit**

```bash
git add electron/main.ts electron/ModelSelectorWindowHelper.ts electron/audio/__tests__/PopupAppSwitchClose.test.mjs
git commit -F - <<'MSG'
fix(windows): close settings + model-selector popups on app switch

ModelSelectorWindowHelper's close-path design documented a main.ts
app-level 'browser-window-blur' / 'did-resign-active' fallback that was
never implemented, so the model selector stayed open when the user
clicked into another application (the settings popup only closed by
accident of its unreliable blur path, now removed). Implement the
documented handler once for both popups and correct the two stale
comments that described nonexistent close paths. macOS stealth caveat:
the model selector is expected to remain uncovered there (nonactivating
panel shown with activate:false never blurs and the app never resigns
active — see the KNOWN LIMITS comment).

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 6: Stop the overlay focus churn while the settings popup is open

**Files:**
- Modify: `electron/WindowHelper.ts:722-727` (the else-branch of `syncOverlayInteractionPolicy`)
- Test: `electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs` (create)

**Interfaces:**
- Consumes: `this.appState.settingsWindowHelper.getSettingsWindow(): BrowserWindow | null` (WindowHelper already reaches SettingsWindowHelper via `this.appState` — see the `reposition` calls at lines 522/530; no new imports needed)
- Produces: hardened `syncOverlayInteractionPolicy` that skips `setFocusable(true)` while the settings panel is visible

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs`:

```js
// Structural guard: syncOverlayInteractionPolicy must not flip
// setFocusable(true) on the overlay while the settings popup is visible.
// That flip fires as the pointer crosses painted overlay content en route
// to the popup; on Windows, Electron's SetFocusable unconditionally
// Deactivates the widget, shoving foreground focus away from the popup —
// before Task 4 that blur-closed it, and it remains pointless focus
// churn while the panel is open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const source = readFileSync(path.join(ROOT, 'electron/WindowHelper.ts'), 'utf8');

test('syncOverlayInteractionPolicy guards setFocusable(true) on settings visibility', () => {
  const start = source.indexOf('public syncOverlayInteractionPolicy');
  assert.ok(start > -1, 'method exists');
  const body = source.slice(start, source.indexOf('\n  }', start));
  assert.match(body, /settingsWindowHelper[\s\S]*?getSettingsWindow\(\)[\s\S]*?setFocusable\(true\)/,
    'BUG: setFocusable(true) must be gated on the settings window NOT being visible');
});
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs
```

Expected: FAIL.

- [ ] **Step 3: Implement the guard in `electron/WindowHelper.ts`**

Current else-branch (lines 722-727):

```ts
    } else {
      this.overlayWindow.setIgnoreMouseEvents(false);
      // Restore full interactivity when capturing clicks.
      this.overlayWindow.setFocusable(true);
      console.log('[WindowHelper] Overlay click-through OFF (interactive, pointer over panel)');
    }
```

New:

```ts
    } else {
      this.overlayWindow.setIgnoreMouseEvents(false);
      // Restore full interactivity when capturing clicks — but NOT while
      // the settings panel is open: flipping setFocusable(true) as the
      // pointer crosses painted content en route to the popup makes
      // Electron's SetFocusable Deactivate the overlay widget on Windows,
      // shoving foreground focus away from the popup — which used to
      // spuriously blur-close the panel (and is pointless focus churn now
      // that blur-close is gone).
      const settingsWin = this.appState.settingsWindowHelper?.getSettingsWindow();
      if (!settingsWin || settingsWin.isDestroyed() || !settingsWin.isVisible()) {
        this.overlayWindow.setFocusable(true);
      }
      console.log('[WindowHelper] Overlay click-through OFF (interactive, pointer over panel)');
    }
```

- [ ] **Step 4: Run tests + typecheck — verify pass**

```bash
node --test electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs
npm run typecheck:electron
```

Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add electron/WindowHelper.ts electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs
git commit -F - <<'MSG'
fix(windows): skip overlay setFocusable churn while settings popup open

syncOverlayInteractionPolicy flipped setFocusable(true) on the overlay
whenever the pointer crossed painted content — including mid-travel from
the gear button to the settings panel. On Windows, Electron's
SetFocusable unconditionally Deactivates the widget, shoving foreground
focus away from the popup, which (pre-redesign) blur-closed it. Gate
the flip on the settings window not being visible.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 7: Overlay-family windows honor the opacity slider

**Files:**
- Modify: `src/App.tsx` (routing block ~lines 27-34; writer effect 107-110; IPC listener effect 281-289)
- Test: `electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs` (create)

**Interfaces:**
- Consumes: window routing flags `isOverlayWindow` / `isSettingsWindow` / `isModelSelectorWindow` (App.tsx:27-30); shared localStorage init (App.tsx:94-100 — already runs in every window); `overlay-opacity-changed` broadcast (main already sends it to ALL BrowserWindows — `ipcHandlers.ts:5993-5997`)
- Produces: `isOverlayFamilyWindow` boolean; both effects keyed on it, so settings + model-selector windows track the slider live instead of being pinned to the CSS default `0.65`

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs`:

```js
// Structural guard: ALL overlay-family windows (overlay, settings popup,
// model selector) must write --overlay-opacity and subscribe to the live
// overlay-opacity-changed IPC. Before this fix the two popup windows
// early-returned on `if (!isOverlayWindow)` and rendered forever at the
// CSS default 0.65 regardless of the user's slider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const src = readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');

test('App.tsx defines the overlay-family window set', () => {
  assert.match(src, /const isOverlayFamilyWindow = isOverlayWindow \|\| isSettingsWindow \|\| isModelSelectorWindow;/);
});

test('the --overlay-opacity writer effect covers the whole family', () => {
  assert.match(src, /if \(!isOverlayFamilyWindow\) return;\s*\n\s*document\.documentElement\.style\.setProperty\('--overlay-opacity'/,
    'BUG: the setProperty effect must gate on isOverlayFamilyWindow');
});

test('the live opacity IPC listener covers the whole family', () => {
  assert.match(src, /if \(!isOverlayFamilyWindow\) return;\s*\n\s*const removeOpacityListener/,
    'BUG: the onOverlayOpacityChanged effect must gate on isOverlayFamilyWindow');
});
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs
```

Expected: FAIL on all three tests.

- [ ] **Step 3: Implement in `src/App.tsx`**

**3a** — after the routing flags (line 30, `isModelSelectorWindow`) and near `isDefault` (line 34), add:

```tsx
  // Overlay-family windows (meeting overlay, detached settings popup,
  // model selector) all render token-driven overlay surfaces
  // (.overlay-shell-surface etc.), so ALL of them must track the user's
  // opacity slider — not just the meeting overlay. Initial value comes
  // from shared localStorage (below); live updates arrive via the
  // overlay-opacity-changed broadcast (main sends it to every
  // BrowserWindow — see ipcHandlers set-overlay-opacity).
  const isOverlayFamilyWindow = isOverlayWindow || isSettingsWindow || isModelSelectorWindow;
```

**3b** — the writer effect (lines 107-110), old:

```tsx
  useEffect(() => {
    if (!isOverlayWindow) return;
    document.documentElement.style.setProperty('--overlay-opacity', String(clampOverlayOpacity(overlayOpacity)));
  }, [isOverlayWindow, overlayOpacity]);
```

new:

```tsx
  useEffect(() => {
    if (!isOverlayFamilyWindow) return;
    document.documentElement.style.setProperty('--overlay-opacity', String(clampOverlayOpacity(overlayOpacity)));
  }, [isOverlayFamilyWindow, overlayOpacity]);
```

**3c** — the live IPC listener (lines 281-289), old:

```tsx
  useEffect(() => {
    if (!isOverlayWindow) return;
    const removeOpacityListener = window.electronAPI?.onOverlayOpacityChanged?.((opacity) => {
      setOverlayOpacity(opacity);
    });
    return () => {
      if (removeOpacityListener) removeOpacityListener();
    };
  }, [isOverlayWindow]);
```

new (also update the one-line comment above it from "scoped to overlay window only" to "scoped to overlay-family windows"):

```tsx
  useEffect(() => {
    if (!isOverlayFamilyWindow) return;
    const removeOpacityListener = window.electronAPI?.onOverlayOpacityChanged?.((opacity) => {
      setOverlayOpacity(opacity);
    });
    return () => {
      if (removeOpacityListener) removeOpacityListener();
    };
  }, [isOverlayFamilyWindow]);
```

Do NOT touch the theme-reset effect at lines 291-300 (overlay-only reset of the un-set default is unrelated to this defect) or the localStorage init at 94-100 (already central).

- [ ] **Step 4: Run tests + typecheck — verify pass**

```bash
node --test electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs
node --test electron/audio/__tests__/OverlayOpacityDefault.test.mjs
node --test electron/audio/__tests__/IagoInterfaceEffectDeps.test.mjs
npx tsc --noEmit
```

Expected: all PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add src/App.tsx electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs
git commit -F - <<'MSG'
fix(overlay): settings + model-selector windows honor the opacity slider

App.tsx gated both the --overlay-opacity writer effect and the live
overlay-opacity-changed listener on isOverlayWindow, so the two popup
windows never applied the user's slider value and rendered forever at
the CSS default 0.65. Gate both effects on the overlay-family set
(overlay, settings, model-selector); initial value already syncs via
shared localStorage and main already broadcasts to every window.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 8: Delete dead paint — hardcoded panel classes + IagoInterfaceCard.tsx

**Files:**
- Modify: `src/components/SettingsPopup.tsx:216-218, 234`
- Modify: `src/components/ModelSelectorWindow.tsx:159-161, 165`
- Delete: `src/components/IagoInterfaceCard.tsx` (210 lines, ZERO imports — grep-verified)
- Modify: `electron/audio/__tests__/AccentGoldCrimson.test.mjs:183` (remove the deleted file's sweep line)
- Modify: `src/index.css:426` (prose comment references the deleted component)
- Test: `electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs` (create)

**Interfaces:**
- Consumes: `.overlay-shell-surface` (`src/index.css:1120-1126`) — already the winning background/border/shadow on both panels (later source order beats the Tailwind arbitrary classes; `!important` beats them under modern skin)
- Produces: token-only panel styling; no `IagoInterfaceCard` anywhere

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs`:

```js
// Structural guards against dead paint on the detached popup panels.
// bg-[#1E1E1E]/80 / bg-[#F3F4F6]/92 were silently overridden by
// .overlay-shell-surface (later source order; !important in modern skin)
// — dead classes that invite regressions. IagoInterfaceCard.tsx was an
// unreachable dead component (zero imports) — context poison, removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('popup panels rely on the token class alone (no hardcoded fills)', () => {
  for (const rel of ['src/components/SettingsPopup.tsx', 'src/components/ModelSelectorWindow.tsx']) {
    const src = read(rel);
    assert.ok(!src.includes('bg-[#1E1E1E]/80'), `BUG: dead dark fill in ${rel}`);
    assert.ok(!src.includes('bg-[#F3F4F6]/92'), `BUG: dead light fill in ${rel}`);
    assert.ok(src.includes('overlay-shell-surface'), `${rel} keeps the token class`);
  }
});

test('IagoInterfaceCard is deleted and unreferenced', () => {
  assert.ok(!existsSync(path.join(ROOT, 'src/components/IagoInterfaceCard.tsx')), 'BUG: dead component must be deleted');
  assert.ok(!read('electron/audio/__tests__/AccentGoldCrimson.test.mjs').includes('IagoInterfaceCard'),
    'BUG: the accent sweep must not reference the deleted file');
  assert.ok(!read('src/index.css').includes('IagoInterfaceCard'),
    'BUG: css prose comment must not reference the deleted component');
});
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs
```

Expected: FAIL on both tests.

- [ ] **Step 3: Remove the dead classes**

`src/components/SettingsPopup.tsx` — delete lines 216-218:

```tsx
    const popupPanelClass = isDarkBg
        ? 'bg-[#1E1E1E]/80 border-white/10 shadow-black/40'
        : 'bg-[#F3F4F6]/92 border-black/10 shadow-black/10';
```

(keep line 219 `itemHoverClass` — it is still live on menu items, and `isDarkBg` at 213-214 stays for it). Then at line 234, old:

```tsx
            <div ref={contentRef} className={`w-[180px] backdrop-blur-md border rounded-[14px] overflow-hidden shadow-2xl p-1.5 flex flex-col animate-scale-in origin-top-left overlay-shell-surface ${popupPanelClass}`}>
```

new:

```tsx
            <div ref={contentRef} className="w-[180px] backdrop-blur-md border rounded-[14px] overflow-hidden shadow-2xl p-1.5 flex flex-col animate-scale-in origin-top-left overlay-shell-surface">
```

`src/components/ModelSelectorWindow.tsx` — delete lines 159-161:

```tsx
    const panelClass = isLight
        ? 'bg-[#F3F4F6]/92 border-black/10 shadow-black/10'
        : 'bg-[#1E1E1E]/80 border-white/10 shadow-black/40';
```

Then at line 165, old:

```tsx
            <div className={`w-[140px] h-[200px] backdrop-blur-md border rounded-[16px] overflow-hidden shadow-2xl p-2 flex flex-col animate-scale-in origin-top-left overlay-shell-surface ${panelClass}`}>
```

new:

```tsx
            <div className="w-[140px] h-[200px] backdrop-blur-md border rounded-[16px] overflow-hidden shadow-2xl p-2 flex flex-col animate-scale-in origin-top-left overlay-shell-surface">
```

Check whether `isLight` has remaining uses (`grep -n 'isLight' src/components/ModelSelectorWindow.tsx`); if the deleted const was its only consumer, delete its declaration too (`npx tsc --noEmit` will confirm).

- [ ] **Step 4: Delete the dead component + its references**

```bash
git rm src/components/IagoInterfaceCard.tsx
```

`electron/audio/__tests__/AccentGoldCrimson.test.mjs:183` — delete the single line:

```js
  assertNoBlueAccents('src/components/IagoInterfaceCard.tsx');
```

`src/index.css:426` — the prose comment mentions the component; reword only the name (find the line containing `Modeled after the marketing-site IagoInterfaceCard` and change that phrase to `Modeled after the marketing-site interface-card mock (component since removed)`), leaving the rest of the comment intact.

- [ ] **Step 5: Run tests + typecheck — verify pass**

```bash
node --test electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```

Expected: all PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add -A src/components/SettingsPopup.tsx src/components/ModelSelectorWindow.tsx src/components/IagoInterfaceCard.tsx src/index.css electron/audio/__tests__/AccentGoldCrimson.test.mjs electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs
git commit -F - <<'MSG'
refactor(overlay): delete dead panel paint and the unused IagoInterfaceCard

The hardcoded bg-[#1E1E1E]/80 / bg-[#F3F4F6]/92 fills on SettingsPopup
and ModelSelectorWindow were silently overridden by
.overlay-shell-surface (later source order; !important under modern
skin) — dead classes that invite regressions; rely on the token class
alone. IagoInterfaceCard.tsx had zero imports anywhere (grep-verified
dead code / context poison) — removed along with its accent-sweep line
and a stale CSS comment reference.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 9: AI-message cards join the overlay token system (+ intent comments)

**Files:**
- Modify: `src/index.css` (new `--overlay-card-bg`/`--overlay-card-border` tokens in the dark, light, and modern blocks; new `.overlay-card-surface` class)
- Modify: `src/components/IagoInterface.tsx:4685-4692` (card class) and ~line 586 (user-bubble intent comment)
- Test: `electron/audio/__tests__/OverlayCardSurface.test.mjs` (create)

**Interfaces:**
- Consumes: `--overlay-strength` driver (`src/index.css:93`); existing token-block insertion points: dark after `--overlay-chip-hover-bg` (line 99), light after `--overlay-chip-hover-bg` (line 203), modern after `--overlay-chip-hover-bg` (line 451)
- Produces: `.overlay-card-surface` class; tokens tuned so slider-max looks identical to today's hardcoded `bg-zinc-800/60` (dark) / `bg-slate-100/70` (light)

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/OverlayCardSurface.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/OverlayCardSurface.test.mjs
```

Expected: FAIL on both tests.

- [ ] **Step 3: Add the tokens + class to `src/index.css`**

Dark `:root` block — after `--overlay-chip-hover-bg` (line 99):

```css
  /* AI message cards (renderMessageText) — alpha curves tuned so slider
     max (strength 1) matches the pre-token look: zinc-800/60 dark,
     slate-100/70 light. */
  --overlay-card-bg: rgb(39 39 42 / calc(0.16 + (var(--overlay-strength) * 0.44)));
  --overlay-card-border: rgba(63, 63, 70, calc(0.12 + (var(--overlay-strength) * 0.28)));
```

Light theme block — after its `--overlay-chip-hover-bg` (line 203):

```css
  --overlay-card-bg:         rgb(241 245 249 / calc(0.18 + (var(--overlay-strength) * 0.52)));
  --overlay-card-border:     rgba(226, 232, 240, calc(0.15 + (var(--overlay-strength) * 0.35)));
```

Modern-skin block — after its `--overlay-chip-hover-bg` (line 451; static values like its siblings — modern surfaces get opacity reactivity from the `!important` shell/pill rules, not tokens):

```css
  --overlay-card-bg:            rgba(44, 44, 58, 0.88);
  --overlay-card-border:        rgba(255, 255, 255, 0.12);
```

Class — immediately after the `.warning-banner-button` rules added in Task 3 (near `.overlay-subtle-surface`):

```css
.overlay-card-surface {
  background: var(--overlay-card-bg);
  border-color: var(--overlay-card-border);
}
```

- [ ] **Step 4: Rewire the card class in `src/components/IagoInterface.tsx`**

Lines 4687-4689, old:

```tsx
      const cardBgBorderClass = isLightTheme
        ? 'bg-slate-100/70 backdrop-blur-md border border-slate-200/50 text-slate-900 shadow-sm'
        : 'bg-zinc-800/60 backdrop-blur-md border border-zinc-700/40 text-zinc-100 shadow-md';
```

new:

```tsx
      // Fill/border via the overlay token system (--overlay-card-* in
      // index.css) so the cards track the user's opacity slider; text
      // colors stay theme-literal.
      const cardBgBorderClass = isLightTheme
        ? 'overlay-card-surface backdrop-blur-md border text-slate-900 shadow-sm'
        : 'overlay-card-surface backdrop-blur-md border text-zinc-100 shadow-md';
```

- [ ] **Step 5: Document the user-bubble intent**

Above the `<div` at line 586 (the message-bubble element whose user branch carries `bg-accent-primary/10 ... /20 ... /30` at lines 592-593), add:

```tsx
          {/* The user bubble's accent fill is DELIBERATELY
              opacity-independent (fixed /10–/30 alphas): it is brand-accent
              identity, not an overlay surface — do not convert it to
              --overlay-* tokens. */}
```

- [ ] **Step 6: Run tests + typecheck — verify pass**

```bash
node --test electron/audio/__tests__/OverlayCardSurface.test.mjs
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
npx tsc --noEmit
```

Expected: all PASS; tsc clean.

- [ ] **Step 7: Commit**

```bash
git add src/index.css src/components/IagoInterface.tsx electron/audio/__tests__/OverlayCardSurface.test.mjs
git commit -F - <<'MSG'
fix(overlay): AI message cards track the opacity slider via card tokens

The card bubbles hardcoded bg-slate-100/70 / bg-zinc-800/60 — overlay
surfaces that ignored the user's opacity slider. New
--overlay-card-bg/border tokens (curves match the old look at slider
max) + .overlay-card-surface replace them in both themes with a static
modern-skin value like its sibling tokens. Also documents the
deliberate opacity-INDEPENDENCE of the user bubble's accent fill.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 10: Atkinson Hyperlegible — self-hosted assets, @font-face, font stacks

**Files:**
- Create: `src/font/atkinson-hyperlegible/atkinson-hyperlegible-{regular,bold,italic,bolditalic}.woff2` + `OFL.txt`
- Modify: `src/index.css` (four `@font-face` blocks before `@tailwind base`; `--font-system` at line 23)
- Modify: `tailwind.config.js:54`
- Test: `electron/audio/__tests__/FontMigrationAtkinson.test.mjs` (create)

**Interfaces:**
- Consumes: Vite's built-in asset pipeline — `.woff2` is in `KNOWN_ASSET_TYPES` exactly like the CelebMF `.otf`s, so a relative `url()` from `src/index.css` bundles with zero config change
- Produces: font-family `'Atkinson Hyperlegible'` (weights 400/700, normal+italic) available app-wide; `font-sans` and `--font-system` both lead with it (the app's root font is `--font-system` via `#root` at `index.css:1097` — updating Tailwind alone would miss most unclassed text)

**HALT RULE:** if the font download fails (no network, changed URLs) or the files are not valid WOFF2, STOP the task and report the blocker. Do NOT substitute a different font, do NOT vendor a lookalike, do NOT proceed with a partial set.

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/FontMigrationAtkinson.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the test — verify it fails**

```bash
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
```

Expected: FAIL on all three tests.

- [ ] **Step 3: Download the fonts (latin subset) + license**

```bash
cd /home/dan/code/iago/.worktrees/post-rebrand-visual-qa
mkdir -p src/font/atkinson-hyperlegible
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
curl -fsSL -A "$UA" 'https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible:ital,wght@0,400;0,700;1,400;1,700&display=swap' -o /tmp/atkinson.css
python3 - <<'EOF'
import re, subprocess, sys
css = open('/tmp/atkinson.css').read()
blocks = re.findall(r'/\* (\S+) \*/\s*@font-face\s*\{([^}]+)\}', css)
want = {}
for subset, body in blocks:
    if subset != 'latin':
        continue
    style = re.search(r'font-style:\s*(\w+)', body).group(1)
    weight = re.search(r'font-weight:\s*(\d+)', body).group(1)
    want[(style, weight)] = re.search(r'url\((\S+?\.woff2)\)', body).group(1)
names = {('normal','400'): 'atkinson-hyperlegible-regular.woff2',
         ('normal','700'): 'atkinson-hyperlegible-bold.woff2',
         ('italic','400'): 'atkinson-hyperlegible-italic.woff2',
         ('italic','700'): 'atkinson-hyperlegible-bolditalic.woff2'}
missing = [k for k in names if k not in want]
if missing:
    sys.exit(f'HALT: latin subset missing for {missing}')
for k, fname in names.items():
    subprocess.run(['curl', '-fsSL', want[k], '-o', f'src/font/atkinson-hyperlegible/{fname}'], check=True)
print('downloaded', len(names), 'woff2 files')
EOF
curl -fsSL 'https://raw.githubusercontent.com/google/fonts/main/ofl/atkinsonhyperlegible/OFL.txt' -o src/font/atkinson-hyperlegible/OFL.txt
file src/font/atkinson-hyperlegible/*.woff2
head -1 src/font/atkinson-hyperlegible/OFL.txt
du -ch src/font/atkinson-hyperlegible/ | tail -1
```

Expected: `file` reports `Web Open Font Format (Version 2)` for all four; OFL first line contains `Copyright`; total well under 200KB. Note: the latin subset covers the app's UI copy; non-latin glyphs fall back down the stack — acceptable. **If any command fails: HALT per the rule above.**

- [ ] **Step 4: Declare the faces + update `--font-system` in `src/index.css`**

After the existing `CelebMFLight` `@font-face` (line 15) and before `@tailwind base;` (line 17), insert:

```css
/* Atkinson Hyperlegible — the app UI font (self-hosted, OFL; see
   src/font/atkinson-hyperlegible/OFL.txt). Chosen for character
   disambiguation: 'Iago' must not read as 'lago'. Bundled by Vite like
   the CelebMF .otf files above — no remote font origin (CSP: font-src
   'self'). */
@font-face {
  font-family: 'Atkinson Hyperlegible';
  src: url('./font/atkinson-hyperlegible/atkinson-hyperlegible-regular.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'Atkinson Hyperlegible';
  src: url('./font/atkinson-hyperlegible/atkinson-hyperlegible-bold.woff2') format('woff2');
  font-weight: 700;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'Atkinson Hyperlegible';
  src: url('./font/atkinson-hyperlegible/atkinson-hyperlegible-italic.woff2') format('woff2');
  font-weight: 400;
  font-style: italic;
  font-display: swap;
}

@font-face {
  font-family: 'Atkinson Hyperlegible';
  src: url('./font/atkinson-hyperlegible/atkinson-hyperlegible-bolditalic.woff2') format('woff2');
  font-weight: 700;
  font-style: italic;
  font-display: swap;
}
```

Then `--font-system` (line 22-23), old:

```css
  /* System Fonts - SF Pro */
  --font-system: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol";
```

new:

```css
  /* App UI font — Atkinson Hyperlegible first (this var is the #root
     font, so it, not just Tailwind's font-sans, sets the app default). */
  --font-system: "Atkinson Hyperlegible", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol";
```

- [ ] **Step 5: Update `tailwind.config.js:54`**

Old:

```js
        sans: ["Inter", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
```

New:

```js
        sans: ["Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
```

- [ ] **Step 6: Run tests — verify pass**

```bash
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
node --test electron/audio/__tests__/AccentGoldCrimson.test.mjs
```

Expected: PASS.

- [ ] **Step 7: Prove Vite bundles the woff2 files**

```bash
npm run build
ls dist/assets/ | grep -ci 'atkinson.*woff2'
grep -l 'atkinson' dist/assets/*.css >/dev/null && echo CSS-REFERENCES-OK
```

Expected: count is `4` (the four `atkinson-hyperlegible-*.woff2` assets); `CSS-REFERENCES-OK`. Do NOT gate on a bare `woff2` count: the imported `katex/dist/katex.min.css` (`IagoInterface.tsx:204`, `MeetingChatOverlay.tsx`) makes Vite emit ~19 KaTeX woff2 files into `dist/assets/` as well. (`npm run build` also runs the renderer `tsc` — must be clean.)

- [ ] **Step 8: Commit**

```bash
git add src/font/atkinson-hyperlegible src/index.css tailwind.config.js electron/audio/__tests__/FontMigrationAtkinson.test.mjs
git commit -F - <<'MSG'
feat(fonts): self-hosted Atkinson Hyperlegible as the app UI font

Adds the four OFL-licensed woff2 faces (regular/bold/italic/bold-italic,
latin subset, ~100KB) under src/font/atkinson-hyperlegible/ with
@font-face declarations beside CelebMF's, and leads both font stacks
with it: Tailwind font-sans AND --font-system (the #root font — Tailwind
alone would miss unclassed text). Fixes 'Iago' reading as 'lago'
(capital-I / lowercase-l disambiguation). Vite bundles woff2 by the same
mechanism as the existing .otf files — verified in dist/assets.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 11: Remove Inter everywhere — CDN link, CSP grants, vendor drop, inline styles, wordmarks

**Files:**
- Modify: `index.html:26-28`
- Delete: `src/font/Inter-4.1/` (60MB, 154 tracked files, zero code references)
- Modify: `src/components/ErrorBoundary.tsx:82`
- Modify: `src/components/onboarding/PermissionsOnboardingFull.tsx` (11 inline `fontFamily` sites: lines 172, 180, 302, 354, 378, 390, 464, 582, 590, 610, 629; wordmark weight at 715)
- Modify: `src/components/settings/HelpSettings.tsx:429` (wordmark weight)
- Test: extend `electron/audio/__tests__/FontMigrationAtkinson.test.mjs`

**Interfaces:**
- Consumes: `var(--font-system)` (now Atkinson-led, Task 10); `walkSources`-style sweep pattern from `AccentGoldCrimson.test.mjs`
- Produces: zero remote font origins; zero Inter references in app code; both non-brand "Iago" labels on the standard UI font at weight 700 (Atkinson ships 400/700 only — 500/650 would synthesize); the Launcher wordmark stays `font-celeb-light` (brand display font, untouched)

- [ ] **Step 1: Extend the guard test (failing first)**

Append to `electron/audio/__tests__/FontMigrationAtkinson.test.mjs`:

```js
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
  // Brand wordmark untouched:
  const launcher = read('src/components/Launcher.tsx');
  const wordmark = launcher.split('\n').find((l) => l.includes('>Iago</h1>'));
  assert.ok(wordmark && wordmark.includes('font-celeb-light'),
    'BUG: the Launcher brand wordmark must stay CelebMF Light');
});
```

- [ ] **Step 2: Run the test — verify the new tests fail**

```bash
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
```

Expected: the three Task-10 tests PASS; the three new tests FAIL.

- [ ] **Step 3: Remove the Google Fonts link and tighten the CSP in `index.html`**

Delete line 26 entirely:

```html
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
```

Lines 27-28, old CSP:

```html
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com; img-src 'self' data: https:; connect-src 'self' https://generativelanguage.googleapis.com https://api.groq.com https://*.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://campaign-sand.vercel.app; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
```

New (drop `https://fonts.googleapis.com` from `style-src` and `https://fonts.gstatic.com` from `font-src` — `'self'` covers bundled fonts, as CelebMF already proves):

```html
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com; img-src 'self' data: https:; connect-src 'self' https://generativelanguage.googleapis.com https://api.groq.com https://*.google-analytics.com https://analytics.google.com https://www.googletagmanager.com https://campaign-sand.vercel.app; style-src 'self' 'unsafe-inline'; font-src 'self';">
```

- [ ] **Step 4: Delete the unused Inter vendor drop (own commit — keeps the typography diff readable)**

```bash
git rm -r -q src/font/Inter-4.1
git commit -F - <<'MSG'
chore(fonts): delete the unused 60MB Inter-4.1 vendor drop

154 git-tracked files, zero references from application code (its
web/inter.css was never imported — Inter arrived solely via the Google
Fonts CDN link). Pure dead weight.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

- [ ] **Step 5: Sweep the inline `'Inter'` styles**

```bash
sed -i "s/fontFamily: \"'Inter', -apple-system, BlinkMacSystemFont, sans-serif\"/fontFamily: 'var(--font-system)'/; s/fontFamily: \"'Inter', sans-serif\"/fontFamily: 'var(--font-system)'/g" src/components/onboarding/PermissionsOnboardingFull.tsx
sed -i "s/fontFamily: 'Inter, system-ui, sans-serif'/fontFamily: 'var(--font-system)'/" src/components/ErrorBoundary.tsx
grep -rn "'Inter'" src/components/ | grep -v __tests__
```

Expected: the final grep prints nothing (all 12 inline sites now `var(--font-system)`).

- [ ] **Step 6: Standardize the two non-brand "Iago" labels**

`src/components/settings/HelpSettings.tsx:429`, old:

```tsx
                        <span className="text-text-primary text-sm font-medium">Iago</span>
```

new (Atkinson ships 400/700 only; `font-medium` (500) would synthesize a fake weight):

```tsx
                        <span className="text-text-primary text-sm font-bold">Iago</span>
```

`src/components/onboarding/PermissionsOnboardingFull.tsx:715`, old:

```tsx
                  <span style={{ fontSize: '11px', fontWeight: 650, color: COLORS.charcoalInk, flex: 1 }}>Iago</span>
```

new:

```tsx
                  <span style={{ fontSize: '11px', fontWeight: 700, color: COLORS.charcoalInk, flex: 1 }}>Iago</span>
```

`src/components/Launcher.tsx:716` (`font-celeb-light` wordmark) is NOT touched — brand display font.

- [ ] **Step 7: Run tests + build — verify pass**

```bash
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
npx tsc --noEmit
npm run build
grep -c 'fonts.googleapis' dist/index.html || echo NO-REMOTE-FONTS
```

Expected: all six tests PASS; tsc clean; build clean; `NO-REMOTE-FONTS` (grep finds nothing).

- [ ] **Step 8: Commit**

```bash
git add index.html src/components/ErrorBoundary.tsx src/components/onboarding/PermissionsOnboardingFull.tsx src/components/settings/HelpSettings.tsx electron/audio/__tests__/FontMigrationAtkinson.test.mjs
git commit -F - <<'MSG'
feat(fonts): drop the Inter CDN dependency and tighten the CSP

Removes the Google Fonts <link>, drops https://fonts.googleapis.com from
style-src and https://fonts.gstatic.com from font-src ('self' covers the
bundled fonts), sweeps the 12 inline fontFamily 'Inter' sites
(ErrorBoundary + PermissionsOnboardingFull) to var(--font-system), and
standardizes the two non-brand 'Iago' labels on the UI font at weight
700 (Atkinson's real bold face). The Launcher CelebMF wordmark is
untouched. Guarded by FontMigrationAtkinson.test.mjs.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```

---

### Task 12: Acceptance sweep, full regression protocol, manual QA checklist

**Files:**
- Create: `docs/plans/verification/2026-07-25-post-rebrand-visual-qa-manual-checklist.md`

**Interfaces:**
- Consumes: `/tmp/test-baseline-failures.txt` (Task 1); all guard tests (Tasks 2-11)
- Produces: the Windows-side visual QA gate (rendered contrast/behavior cannot be proven in WSL)

- [ ] **Step 1: Acceptance greps (all must hold)**

```bash
cd /home/dan/code/iago/.worktrees/post-rebrand-visual-qa
grep -n 'fonts.googleapis\|fonts.gstatic' index.html                 # expect: no output
grep -n '"Inter"' tailwind.config.js src/index.css                   # expect: no output
test ! -e src/components/IagoInterfaceCard.tsx && echo CARD-GONE     # expect: CARD-GONE
test ! -e src/font/Inter-4.1 && echo INTER-DIR-GONE                  # expect: INTER-DIR-GONE
grep -n 'bg-\[#1E1E1E\]/80' src/components/SettingsPopup.tsx src/components/ModelSelectorWindow.tsx # expect: no output
grep -ri 'inter' src/index.css tailwind.config.js index.html | grep -viE 'interface|interactive|interaction|internal|pointer|intersect|winter|printer|center' # expect: no output
```

The `bg-[#1E1E1E]/80` gate is deliberately scoped to the two detached-popup
shells Task 8 edits. `src/components/Launcher.tsx:960` (the per-meeting kebab
dropdown menu) keeps the same literal by design — launcher-window menus/modals
with hardcoded alpha are explicitly exempt (Global Constraints: "hardcoded
alpha is fine in normal windows") — so a `src/`-wide grep would always emit
that line and can never be the gate. Do NOT "fix" Launcher.tsx to satisfy a
wider grep.

The exclusion alternation MUST include `interactive` — `src/index.css` has 7
pre-existing, in-scope-untouched `interactive`/`Interactive` lines (e.g.
`.overlay-text-interactive`, `.interactive,`, and comments) that are not font
references; without that word the gate emits them and can never be empty.
Verified against this worktree: with `interactive` in the filter, the only
remaining output is the two genuine Inter font references (`tailwind.config.js`
sans stack, `index.html` Google Fonts link) that Tasks 10/12 remove — so after
implementation the expected output is exactly empty. If the final grep still
produces output, a real font reference survived: fix the leftover reference
itself; do NOT widen the exclusion filter to silence it.

- [ ] **Step 2: Run every new guard test explicitly**

```bash
node --test electron/audio/__tests__/LauncherCtaGradient.test.mjs electron/audio/__tests__/WarningBannerNeutralGlass.test.mjs electron/audio/__tests__/SettingsCloseIfOpen.test.mjs electron/audio/__tests__/PopupAppSwitchClose.test.mjs electron/audio/__tests__/OverlayFocusChurnGuard.test.mjs electron/audio/__tests__/OverlayOpacityFamilyWindows.test.mjs electron/audio/__tests__/OverlayPanelDeadPaint.test.mjs electron/audio/__tests__/OverlayCardSurface.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs electron/audio/__tests__/AccentGoldCrimson.test.mjs
```

Expected: all PASS.

- [ ] **Step 3: Typechecks + built-CSS emission check**

```bash
npm run typecheck:electron
npx tsc --noEmit
npm run build
grep -l -- '--launcher-cta-grad-from' dist/assets/*.css && grep -l 'warning-banner-surface' dist/assets/*.css && grep -l -- '--overlay-card-bg' dist/assets/*.css && ls dist/assets | grep -ci 'atkinson.*woff2'
```

Expected: both typechecks clean; the three greps each print a CSS filename; Atkinson woff2 count `4` (KaTeX emits its own ~19 woff2 assets via the imported `katex.min.css` — deliberately not counted, so do not gate on a bare `woff2` count).

- [ ] **Step 4: Run the SUITE REGRESSION PROTOCOL** (Global Constraints — verbatim commands there)

Expected: `comm -13` empty (or empty after the mandated re-run rule); the excluded `IntelligenceEngineScreenContext.test.mjs` passes alone with `--test-force-exit`.

- [ ] **Step 5: Write the manual visual QA checklist**

Create `docs/plans/verification/2026-07-25-post-rebrand-visual-qa-manual-checklist.md`:

```markdown
# Post-Rebrand Visual QA — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min; re-check `build/Release` native binaries per AGENTS.md if it fails). Where marked ×4, check all four combinations: dark/light (Settings → theme) × default/modern (meeting interface theme).

FIRST — focus-model checks (these exercise the one-tick `getFocusedWindow()===null`
heuristic, which is empirically reliable but not an Electron-documented guarantee;
run them before anything else and watch the main-process log for
`[Main] app-switch detected` lines to confirm the handler is the thing firing):

- [ ] Settings popup: open via gear, then move the mouse from the gear INTO the popup — it must NOT vanish mid-travel
- [ ] Settings popup: click elsewhere in the overlay → closes; clicking the gear while open → closes (toggle)
- [ ] Settings popup: click into another application (or Alt-Tab) → closes; log shows the app-switch line, and it does NOT appear during intra-app focus moves
- [ ] Model selector: click into another application → closes (new behavior); outside-click and item-pick closes still work
- [ ] Launcher file picker (e.g. profile import in Settings): opening and cancelling a native dialog causes no popup-related errors or unexpected closes elsewhere

Visual checks:

- [ ] Launcher "Start Iago" CTA (idle): light-gold band (#F0C020→#F0A000), no brown/dark lower edge; near-black label crisply legible
- [ ] Launcher CTA (meeting active): unchanged — white text on emerald/green
- [ ] "Audio Capture Issue" banner ×4: neutral glass container, amber icon + title only, body text neutral, buttons neutral
- [ ] "Transcription Not Configured" banner ×4: same neutral treatment
- [ ] Both banners stay fully legible with the overlay opacity slider at minimum (35%) — they are deliberately opacity-independent
- [ ] Settings popup + model selector: drag the opacity slider with each open — their panels track it live (no longer pinned at 65%)
- [ ] AI message cards in the meeting overlay dim/brighten with the opacity slider ×4
- [ ] User chat bubble does NOT change with the slider (deliberate brand-accent fill)
- [ ] Whole UI renders Atkinson Hyperlegible — "Iago" reads unambiguously (capital I ≠ lowercase l) in HelpSettings and onboarding
- [ ] Launcher wordmark "Iago" is still CelebMF Light (brand display font)
- [ ] Disconnect network → relaunch app → no fallback-font flash and no missing fonts (all fonts bundled)

> macOS (NOT covered by this Windows checklist): the app-switch close path is
> expected to work for the settings popup but is a KNOWN no-op for the model
> selector in stealth flow (nonactivating panel shown with `activate:false`
> never becomes key, and the app never resigns active). See the Task 5
> KNOWN LIMITS comment in `electron/main.ts`; the follow-up fix, if it
> matters, is an NSWorkspace.didActivateApplication observer.
```

- [ ] **Step 6: Commit**

```bash
git add docs/plans/verification/2026-07-25-post-rebrand-visual-qa-manual-checklist.md
git commit -F - <<'MSG'
test(qa): manual Windows checklist for the post-rebrand visual QA fixes

Rendered contrast, popup focus behavior, live opacity tracking and font
rendering cannot be proven in WSL — this checklist is the Windows-side
gate, paired with npm run test:fixture-smoke per AGENTS.md.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
MSG
```
