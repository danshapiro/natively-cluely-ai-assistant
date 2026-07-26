# Atkinson Font Follow-ups Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Fix two Windows visual-QA defects from the Atkinson Hyperlegible font swap: (1) the "Start Iago" launcher CTA (and three other components) bypass the global Atkinson stack; (2) the chat-input placeholder renders "or  for selective screenshot" with no key chips because empty shortcut arrays are truthy and the `||` fallback never engages.

**Architecture:** Font side: remove `font-celeb` from the CTA and repoint every hardcoded non-monospace font stack in `src/` to `var(--font-system)`, guarded by source-text tests (the repo's sanctioned renderer-guard mechanism — no React render harness exists). Shortcut side: a new pure, node-testable helper `src/lib/shortcutDisplay.mjs` provides length-safe fallback selection plus platform glyph normalization; all seven buggy `shortcuts.X || fallback` render sites (and the static Help mock) route through it, replacing three divergent inline normalizers with one.

**Tech Stack:** Electron + React + TypeScript (Vite), Tailwind, Node built-in `node --test` runner over `.mjs` files (no vitest/jest/jsdom/@testing-library in the app).

## Root-cause findings (verified 2026-07-26; re-verified against worktree tip d1273d3)

> Load-bearing validation (2026-07-26, worktree tip d55756b): all 17 standalone load-bearing assumptions of this plan were independently verified (0 falsified) — window topology (all three fixed components mount in the single `index.html` document that loads `index.css`), the `.mjs`+`.d.mts` house pattern (12 existing pairs), the empty-array chain, the exactly-7 site census, git-history intent for the blank keybind baseline and the three leftover stacks, and the node v22 TAP/glob behavior. Ledger with evidence: `.worktrees/.the-usual-logs/atkinson-font-followups/load-bearing-ledger.md`. Note: the verbatim "Old:" single-line snippets below are shown with leading indentation stripped — match on content, not indentation.

**Defect 1 — CTA font.** `src/components/Launcher.tsx:853` carries `font-celeb` (CelebMF, weight-500 display face), overriding the global Atkinson sans. Policy (user-approved): CelebMF (`font-celeb`/`font-celeb-light`) is reserved EXCLUSIVELY for the 'Iago' brand wordmark h1 at `src/components/Launcher.tsx:735` (which uses `font-celeb-light` and is already pinned by `electron/audio/__tests__/FontMigrationAtkinson.test.mjs:82-85`).

**Full bypass sweep result** (26 `fontFamily`/`font-family` hits in `src/` classified):
- **Bypasses to fix (4 sites, 3 files):**
  - `src/components/Cropper.tsx:250` — `fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'` (the "Select area" toolbar label)
  - `src/components/ProfileIntelligenceSettings.tsx:604` — `fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Geist", "Satoshi", system-ui, sans-serif'` (on the root `div.pi-root` — cascades to the whole Profile Intelligence pane)
  - `src/components/onboarding/PermissionsToaster.tsx:210` and `:290` — both use `T.font`; the `T` design-token object is defined locally at `PermissionsToaster.tsx:21-26` with `font: '-apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif'`. One edit at `:22` fixes both sites.
- **Deliberate monospace — KEEP (3 sites + 66 `font-mono` classes):** `src/components/MeetingChatOverlay.tsx:262`, `src/components/IagoInterface.tsx:301`, `src/components/MeetingDetails.tsx:1416` (all `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` on syntax highlighters).
- **Already correct (12 sites, no change):** `var(--font-system)` at `src/components/ErrorBoundary.tsx:82` and 11 sites in `src/components/onboarding/PermissionsOnboardingFull.tsx`.
- **Side benefit of the repoint:** `--font-system` (`src/index.css:61`) includes `"Segoe UI Symbol"` in its chain while Tailwind's `font-sans` omits it, so the repointed sites gain slightly better symbol-glyph fallback than `font-sans` surfaces. Residual guard gap (accepted): two currently font-free JSX `<style>` blocks in `src/` are covered by the forbidden-token guard for system-font stacks, but a hypothetical future `font-family: SomeOtherFace` inside them would escape the `fontFamily:` object-syntax guard — out of scope.
- **Out of app scope:** `electron/services/phoneMirrorClient.ts:39` (CSS injected into a phone-browser page that cannot see bundled fonts — leave alone); `renderer/` (dead CRA scaffold, not built, not Tailwind-scanned — do not touch).

**Weight/fallback verification (spec item 1c).** The shipped set is `src/font/atkinson-hyperlegible/{regular,bold,italic,bolditalic}.woff2` declared at `src/index.css:22-52` as exactly 400/700 × normal/italic — no 500/600 face, no variable range. Per CSS Fonts 4 weight matching, family resolution happens BEFORE weight matching: a `font-medium` (500) or `font-semibold` (600) request still resolves to the 'Atkinson Hyperlegible' family (500 → the real 400 face — for desired weights ≤500 the CSSF4 search descends first, so NO synthesis occurs and `font-medium` renders pixel-identical to regular; 600 → the real 700 face — for ≥600 the search ascends first). It can never fall through to a different family for a supported glyph. `font-synthesis` is set nowhere but is moot here: no faux weights are actually produced. Verified against the shipped binaries (fc-query: exactly 400/700 × normal/italic) and Electron 33.4.11 → Chromium 130, which implements CSSF4 matching. Rendered confirmation is a Windows checklist item (Task 6); the built-CSS check is a step in Task 3.

**Defect 2 — missing shortcut chips (PRIMARY suspect CONFIRMED).** `ShortcutConfig` fields are non-optional `string[]` (`src/hooks/useShortcuts.ts:6-36`), initialized to `[]` (`:38-68`, `:123`). `KeybindManager.load()` (`electron/services/KeybindManager.ts:151`) sets `accelerator: ''` for EVERY keybind as the baseline — the recommended set (`CommandOrControl+Shift+H` for `general:selective-screenshot`, `KeybindManager.ts:28`) is opt-in via `applyRecommendedKeybinds()`. `acceleratorToKeys('')` returns `[]` (`src/utils/keyboardUtils.ts:8`) → `useShortcuts.ts:164` assigns `[]`. **Empty arrays are truthy**, so `shortcuts.selectiveScreenshot || fallback` at `src/components/IagoInterface.tsx:6823` never engages and `.map` renders zero chips. Clearing via `SettingsOverlay.tsx:2313` (`onClear={() => updateShortcut('selectiveScreenshot', [])}`) persists `accelerator: ''` and reproduces the same state.

**Spec item 2c finding (backend):** the backend does NOT send empty keys for a registered shortcut. Empty accelerators are silently skipped by `registerGlobalShortcuts()` (`KeybindManager.ts:312`) — the shortcut is simply *not registered* on a fresh install because the blank baseline is the intended opt-in design. There is no backend root cause to fix; the frontend length-safe fallback (this plan) is the correct and complete fix. (Separate latent issue, out of scope, noted for the record: on OS-level registration failure the stored accelerator is kept and `keybinds:registration-failed` is broadcast, so chips can render for a non-working hotkey.)

**All 7 falsy-empty `||` render sites (same bug, all fixed in Task 5):**

| # | Site | Shortcut | Current fallback |
|---|------|----------|------------------|
| 1 | `src/components/IagoInterface.tsx:6823` | `selectiveScreenshot` | `[getModifierSymbol('cmd'), 'Shift', 'H']` |
| 2 | `src/components/SettingsPopup.tsx:399` | `toggleVisibility` | `[getModifierSymbol('cmd'), 'B']` |
| 3 | `src/components/SettingsPopup.tsx:415` | `takeScreenshot` | `[getModifierSymbol('cmd'), 'H']` |
| 4 | `src/components/settings/HelpSettings.tsx:1422` | `toggleVisibility` | `[getModifierSymbol('cmd'), 'B']` |
| 5 | `src/components/settings/HelpSettings.tsx:1437` | `takeScreenshot` | `[getModifierSymbol('cmd'), 'H']` |
| 6 | `src/components/settings/HelpSettings.tsx:1452` | `processScreenshots` | `[getModifierSymbol('cmd'), 'Enter']` |
| 7 | `src/components/settings/HelpSettings.tsx:1467` | `captureAndProcess` | `[getModifierSymbol('cmd'), getModifierSymbol('shift'), 'Enter']` |

Related sites also unified in Task 5: the static placeholder mock at `HelpSettings.tsx:127-137` (hardcoded three-chip copy of site #1 — correct today but a divergent duplicate) and the third inline modifier normalizer at `HelpSettings.tsx:1255-1260`. `getPlatformShortcut` (`src/utils/platformUtils.ts:30`) has ZERO call sites (its only import, `useShortcuts.ts:3`, is unused) — it is deleted in Task 5 and replaced by the node-testable equivalent in `src/lib/shortcutDisplay.mjs` (which additionally maps arrow glyphs `↑↓←→` to text on Windows/Linux — Atkinson is Latin-focused and lacks them, and Tailwind's `font-sans` chain omits `Segoe UI Symbol`).

## Global Constraints

- WSL editing checkout only. ALLOWED: `npm install`, `npm run build:electron`, `node --test` (targeted files + protocol), `npx tsc --noEmit`, `npm run typecheck:electron`, `npm run build`. FORBIDDEN: `npm run dist`, `npm start`, plain `npm test` (never terminates in WSL — `electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` leaks open handles), `npm run test:ci` (transitively runs `npm test`), launching the app.
- Main carries ~120-121 pre-existing failing top-level tests. **Only NEW failing names count.** Baseline is captured once in Task 1 as the UNION of TWO sweep runs; extraction is indent-tolerant (captures nested subtest names) — see SUITE REGRESSION PROTOCOL below.
- New renderer guard tests go in `electron/audio/__tests__/*.test.mjs` (inside the sweep globs; repo convention for renderer source-text guards — precedent: `FontMigrationAtkinson.test.mjs`, `AccentGoldCrimson.test.mjs`). Pure logic goes in `.mjs` modules under `src/lib/` with a `.d.mts` type stub, tests in `src/lib/__tests__/` (NOT in sweep globs — run explicitly). Imports of `.mjs` modules MUST include the `.mjs` extension (precedent: `src/components/IagoInterface.tsx:126` imports `'../lib/overlayActionDedup.mjs'`).
- CelebMF policy: `font-celeb`/`font-celeb-light` reserved EXCLUSIVELY for the wordmark h1 at `Launcher.tsx:735`. Keep the `celeb`/`celeb-light` Tailwind keys and both CelebMF `@font-face` blocks (the wordmark needs them).
- Do not add new font files; the shipped Atkinson woff2 set (400/700 normal+italic) is the palette. The CSSF4 weight mapping (500 → real 400 face, 600 → real 700 face; no synthesis actually occurs) is acceptable. Do NOT add a 5th `@font-face` — `FontMigrationAtkinson.test.mjs` pins exactly 4 Atkinson blocks.
- No color/token changes. No STT/model changes. `renderer/` stays untouched (dead legacy code). `electron/services/phoneMirrorClient.ts` stays untouched.
- Every commit: conventional `type(scope): lowercase subject`, a hard-wrapped why-body, and the Amplifier co-author trailer (exact block shown in each commit step).
- README.md and other end-user docs are NOT modified; the only doc outputs are this plan and the Task 6 manual QA checklist under `docs/plans/verification/`.

### SUITE REGRESSION PROTOCOL (referenced by name in tasks)

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
# Indent-tolerant + sort -u: captures NESTED failing subtest names too (a failing
# describe rolls nested regressions up under its own already-failing top-level name,
# which would otherwise false-green the diff), and dedupes repeated names.
grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
# Sweep-size guard (verified: node v22 SILENTLY ignores zero-match globs AND missing
# literal paths — a rotted path shrinks the sweep invisibly and comm -13 cannot see it):
grep -E '^# tests' /tmp/sweep.tap | tail -1   # must NOT be materially below the baseline count in /tmp/test-baseline-count.txt
# If comm -13 is NON-empty: re-run the sweep once (same command) into /tmp/sweep2.tap,
# extract /tmp/sweep2-failures.txt the same way, and comm -13 against the baseline again.
# Only names present in BOTH post-change runs count as NEW failures.
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
```

Rules: never `--test-force-exit` the full sweep (it nondeterministically drops whole files' TAP output — false-green risk). The grep pipeline is only valid on REDIRECTED output (node v22 uses the spec reporter on a TTY — zero `not ok` matches interactively is meaningless). PASS = empty `comm -13` (or, after the mandated single re-run, no name in BOTH post-change runs) AND the excluded file passes alone AND the sweep's `# tests` count has not dropped materially below the baseline count.

---

### Task 1: Capture the test baseline

**Files:**
- None modified (produces `/tmp/test-baseline-failures.txt`, never committed)

**Interfaces:**
- Consumes: nothing
- Produces: `/tmp/test-baseline-failures.txt` — the baseline failing-test-name set that every later task's "no NEW failing names" check diffs against

- [ ] **Step 1: Ensure dependencies are installed**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
[ -d node_modules ] || npm install
```

Expected: `node_modules/` present (install takes a few minutes on first run; native rebuilds via prebuilts are normal; the postinstall model download needs network). Contingency if postinstall fails in WSL (pattern proven in the sibling worktrees): `npm ci --ignore-scripts && npm rebuild better-sqlite3 keytar sharp`.

- [ ] **Step 2: Capture the baseline (UNION of TWO runs — a known flaky name otherwise false-reds later diffs)**

```bash
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base1.tap 2>&1 || true
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base2.tap 2>&1 || true
grep -hE '^ *not ok' /tmp/base1.tap /tmp/base2.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt
# Baseline sweep-size count (used by every later SUITE REGRESSION PROTOCOL run's shrinkage guard)
grep -E '^# tests' /tmp/base1.tap | tail -1 | grep -oE '[0-9]+' > /tmp/test-baseline-count.txt
cat /tmp/test-baseline-count.txt
```

Expected: on the order of ~120-121 top-level failing names PLUS their nested subtest names (total line count varies and is NOT the contract — the name-diff protocol is). Do NOT commit anything from `/tmp`.

- [ ] **Step 3: Verify the excluded file passes alone**

```bash
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs
```

Expected: PASS (it hangs the runner via open handles but its tests pass).

- [ ] **Step 4: Capture the typecheck baseline**

```bash
npx tsc --noEmit > /tmp/tsc-baseline.txt 2>&1; echo "tsc exit: $?"
```

Expected: exit 0 with empty output (evidence: `dist/` in the sibling `post-rebrand-visual-qa` worktree was built from code tip `ae0587d` via the `&&`-chained `clean && tsc && vite build`, so tsc was clean there; the two commits since are docs-only). If it is NOT 0: do not stop — every later task's "npx tsc --noEmit, expected exit 0" gate is downgraded to "no NEW errors vs /tmp/tsc-baseline.txt" (compare with `diff`), and the pre-existing errors are reported in the Task 6 summary.

No commit for this task (nothing modified).

---

### Task 2: 'Start Iago' CTA renders Atkinson — `font-celeb` guard + fix

**Files:**
- Create: `electron/audio/__tests__/FontUniversalAtkinson.test.mjs`
- Modify: `src/components/Launcher.tsx:853`

**Interfaces:**
- Consumes: nothing from other tasks
- Produces: `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` with shared helpers `ROOT` (repo root path), `read(rel)` (read file relative to root), and `walkSources(dir)` (recursive `*.ts/.tsx/.css` file generator) — Task 3 appends test blocks to this same file using these helpers

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` with exactly this content:

```js
// Guards for the Atkinson font FOLLOW-UPS (docs/plans/2026-07-26-atkinson-font-followups.md).
// Policy: CelebMF (font-celeb / font-celeb-light) is reserved EXCLUSIVELY for the
// 'Iago' brand wordmark h1 in Launcher.tsx; everything else inherits the global
// Atkinson Hyperlegible stack (var(--font-system) / Tailwind font-sans).
// Sibling of FontMigrationAtkinson.test.mjs, which pins the @font-face set, the
// stack order, the CSP, and the wordmark's font-celeb-light.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function* walkSources(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walkSources(p);
        else if (/\.(ts|tsx|css)$/.test(entry.name)) yield p;
    }
}

test('font-celeb (CelebMF Medium) has zero consumers in src/ — Atkinson everywhere except the wordmark', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/font-celeb(?!-light)/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: font-celeb (CelebMF) is reserved for the brand wordmark, which uses font-celeb-light; every other element must inherit Atkinson');
});

test('font-celeb-light has exactly one consumer: the Launcher brand wordmark', () => {
    const hits = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('font-celeb-light')) {
                hits.push(`${path.relative(ROOT, file)}:${i + 1}`);
            }
        });
    }
    assert.equal(hits.length, 1,
        `BUG: font-celeb-light must have exactly one consumer (the Launcher wordmark h1), got: ${hits.join(', ') || 'none'}`);
    assert.ok(hits[0].startsWith(path.join('src', 'components', 'Launcher.tsx')),
        `BUG: the only font-celeb-light consumer must be src/components/Launcher.tsx, got: ${hits[0]}`);
});
```

- [ ] **Step 2: Run the test to verify it fails for the right reason**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs
```

Expected: 1 FAIL, 1 PASS. The first test fails with the offender `src/components/Launcher.tsx:853` (the CTA). The second test passes (the wordmark is already the sole `font-celeb-light` consumer). If the first test passes, STOP — the guard is not detecting the known bug; fix the test before touching the component.

- [ ] **Step 3: Remove `font-celeb` from the CTA button**

In `src/components/Launcher.tsx` line 853, change the className template literal:

Old:
```tsx
className={`group relative overflow-hidden ${isMeetingActive ? 'text-white' : 'text-[#1A1A1A]'} px-6 py-3 rounded-full font-celeb font-medium tracking-normal flex items-center justify-center gap-3 backdrop-blur-xl shrink-0`}
```

New:
```tsx
className={`group relative overflow-hidden ${isMeetingActive ? 'text-white' : 'text-[#1A1A1A]'} px-6 py-3 rounded-full font-medium tracking-normal flex items-center justify-center gap-3 backdrop-blur-xl shrink-0`}
```

Notes: only `font-celeb ` is removed. Keep `font-medium` (500 resolves to the real Atkinson 400 face per CSS Fonts 4 — it renders identical to regular weight; if the Task 6 rendered check finds the CTA too light, `font-semibold` — the real 700 face — is the sanctioned no-new-files remedy) and keep `tracking-normal` (explicit letter-spacing: 0; it was a CelebMF-era override but is a neutral value for Atkinson — whether the CTA wants tighter tracking is a rendered-visual judgment, covered by a Task 6 Windows checklist item, not a WSL-side code change). Do NOT touch the wordmark at line 735.

- [ ] **Step 4: Run the guard tests to verify they pass**

```bash
node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
```

Expected: all PASS (the existing FontMigrationAtkinson guard must stay green — it pins the wordmark line still containing `font-celeb-light`).

- [ ] **Step 5: Typecheck**

```bash
npx tsc --noEmit
```

Expected: exit 0 (no new errors; the edit is a string literal change).

- [ ] **Step 6: Commit**

```bash
git add electron/audio/__tests__/FontUniversalAtkinson.test.mjs src/components/Launcher.tsx
git commit -m "$(cat <<'EOF'
fix(fonts): Start Iago CTA renders Atkinson, not CelebMF

The CTA still carried font-celeb from before the Atkinson swap,
overriding the global sans. Policy: CelebMF is reserved exclusively
for the Launcher brand wordmark (font-celeb-light); a new source-text
guard (FontUniversalAtkinson.test.mjs) pins that policy repo-wide.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 3: Sweep the remaining hardcoded font stacks to the global Atkinson stack

**Files:**
- Modify: `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` (append two tests)
- Modify: `src/components/Cropper.tsx:250`
- Modify: `src/components/ProfileIntelligenceSettings.tsx:604`
- Modify: `src/components/onboarding/PermissionsToaster.tsx:22`

**Interfaces:**
- Consumes: `ROOT`, `walkSources(dir)` helpers from the test file created in Task 2
- Produces: nothing consumed by later tasks

- [ ] **Step 1: Append the failing guard tests**

Append to the END of `electron/audio/__tests__/FontUniversalAtkinson.test.mjs`:

```js
// ── Inline font-stack bypass guards (Task 3) ────────────────────────────────
// Every inline fontFamily in renderer sources must be either a deliberate
// monospace stack (code/transcript surfaces) or the global var(--font-system).
// Hardcoded system-font stacks silently bypass Atkinson.

const FORBIDDEN_FAMILY_TOKENS = ['-apple-system', 'BlinkMacSystemFont', 'SF Pro', 'Satoshi', 'Geist'];

test('no hardcoded system font families remain in src/ TS/TSX (Atkinson reachable everywhere)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        if (!/\.(ts|tsx)$/.test(file)) continue;
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            for (const tok of FORBIDDEN_FAMILY_TOKENS) {
                if (line.includes(tok)) {
                    offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
                    break;
                }
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: hardcoded system-font stacks bypass the global Atkinson stack; use var(--font-system) (or a deliberate monospace stack)');
});

test('every inline fontFamily is a monospace stack, var(--font-system), or the T.font token', () => {
    const offenders = [];
    // Matches fontFamily: <quoted string> or fontFamily: <identifier expression>
    const re = /fontFamily:\s*('([^']*)'|"([^"]*)"|`([^`]*)`|([A-Za-z_$][\w.$]*))/g;
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        if (!/\.(ts|tsx)$/.test(file)) continue;
        const text = readFileSync(file, 'utf8');
        let m;
        while ((m = re.exec(text)) !== null) {
            const quoted = m[2] ?? m[3] ?? m[4];
            const identifier = m[5];
            const value = quoted ?? identifier;
            const ok = quoted !== undefined
                ? (quoted.includes('monospace') || quoted === 'var(--font-system)')
                : identifier === 'T.font';
            if (!ok) {
                const lineNo = text.slice(0, m.index).split('\n').length;
                offenders.push(`${path.relative(ROOT, file)}:${lineNo}: fontFamily: ${value}`);
            }
        }
    }
    assert.deepEqual(offenders, [],
        'BUG: inline fontFamily must be a deliberate monospace stack, var(--font-system), or the (fixed) T.font token');
});

test('the PermissionsToaster T.font design token resolves to the global stack', () => {
    const toaster = read('src/components/onboarding/PermissionsToaster.tsx');
    assert.match(toaster, /font:\s*'var\(--font-system\)'/,
        'BUG: T.font must be var(--font-system) so both toaster fontFamily: T.font sites inherit Atkinson');
});
```

- [ ] **Step 2: Run the test file to verify the new tests fail for the right reason**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs
```

Expected: the two Task-2 tests PASS; the three new tests FAIL. The forbidden-token test must list exactly three files: `src/components/Cropper.tsx:250`, `src/components/ProfileIntelligenceSettings.tsx:604`, `src/components/onboarding/PermissionsToaster.tsx:22`. If it lists more, those are additional bypasses — fix them too in Step 3 using the same `var(--font-system)` replacement and report them in the commit body.

- [ ] **Step 3: Repoint the three bypasses to `var(--font-system)`**

In `src/components/Cropper.tsx` line 250:

Old:
```tsx
fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
```
New:
```tsx
fontFamily: 'var(--font-system)'
```

In `src/components/ProfileIntelligenceSettings.tsx` line 604 (keep the adjacent `WebkitFontSmoothing`/`MozOsxFontSmoothing` properties untouched):

Old:
```tsx
fontFamily: '-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Geist", "Satoshi", system-ui, sans-serif'
```
New:
```tsx
fontFamily: 'var(--font-system)'
```

In `src/components/onboarding/PermissionsToaster.tsx` line 22 (inside the `const T = { ... }` token object — this fixes both usage sites `:210` and `:290`; leave `fontWeight: 600` at `:290` alone, it resolves to the real Atkinson 700 face):

Old:
```tsx
  font:    '-apple-system, BlinkMacSystemFont, "SF Pro Display", system-ui, sans-serif',
```
New:
```tsx
  font:    'var(--font-system)',
```

- [ ] **Step 4: Run the guard tests to verify they pass**

```bash
node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs
node --test electron/audio/__tests__/FontMigrationAtkinson.test.mjs
```

Expected: all PASS.

- [ ] **Step 5: Verify the built CSS carries the Atkinson faces (spec item 1c)**

```bash
npm run build
grep -o "Atkinson Hyperlegible" dist/assets/*.css | wc -l
ls dist/assets/ | grep -ci "atkinson"
grep -ohE "@font-face[^{]*\{[^}]*Atkinson Hyperlegible[^}]*\}" dist/assets/*.css | grep -oE "font-weight:[^;}]+" | sort | uniq -c
```

Expected: `npm run build` exits 0 (tsc + vite build). The first grep ≥ 5 (four `@font-face` blocks + the `--font-system` var + Tailwind `font-sans`). The `ls` shows 4 hashed Atkinson `.woff2` assets (17-19 KB each; above Vite's inline threshold). The family-aware survey extracts ONLY the Atkinson `@font-face` blocks from the built CSS and shows exactly two weight values — `400` (count 2: regular + italic) and `700` (count 2: bold + bold-italic) — and nothing else. Other weights DO exist elsewhere in the built CSS (CelebMF declares 500, CelebMFLight declares 300, and Tailwind emits `.font-medium`/`.font-semibold` utilities at 500/600); they are outside the Atkinson blocks and MUST NOT appear in this output. Atkinson-at-400/700-only confirms a 500/600 request resolves within the family (family matching precedes weight matching per CSS Fonts 4; 500 → the real 400 face, 600 → the real 700 face) and cannot fall through to a different family.

- [ ] **Step 6: Commit**

```bash
git add electron/audio/__tests__/FontUniversalAtkinson.test.mjs src/components/Cropper.tsx src/components/ProfileIntelligenceSettings.tsx src/components/onboarding/PermissionsToaster.tsx
git commit -m "$(cat <<'EOF'
fix(fonts): remove hardcoded system-font stacks bypassing Atkinson

Cropper's toolbar label, the whole Profile Intelligence pane (root
div stack), and the Permissions toaster (T.font token, two sites)
carried pre-swap system stacks so Atkinson was never reachable there.
All now use var(--font-system). Guards forbid -apple-system/SF Pro/
Satoshi/Geist tokens and whitelist only monospace stacks and
var(--font-system) for inline fontFamily.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 4: Pure shortcut-chip display helper (`src/lib/shortcutDisplay.mjs`)

**Files:**
- Create: `src/lib/__tests__/shortcutDisplay.test.mjs`
- Create: `src/lib/shortcutDisplay.mjs`
- Create: `src/lib/shortcutDisplay.d.mts`

**Interfaces:**
- Consumes: nothing from other tasks
- Produces (Task 5 relies on these exact names/signatures, imported as `from '<rel>/lib/shortcutDisplay.mjs'`):
  - `SHORTCUT_FALLBACK_KEYS: { selectiveScreenshot: string[]; takeScreenshot: string[]; toggleVisibility: string[]; processScreenshots: string[]; captureAndProcess: string[] }`
  - `resolveShortcutKeys(storedKeys: string[] | null | undefined, fallbackKeys: string[]): string[]`
  - `normalizeKeysForPlatform(keys: string[], isMac: boolean): string[]`
  - `displayShortcutKeys(storedKeys: string[] | null | undefined, fallbackKeys: string[], isMac: boolean): string[]`

- [ ] **Step 1: Write the failing unit tests**

Create `src/lib/__tests__/shortcutDisplay.test.mjs` with exactly this content:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    SHORTCUT_FALLBACK_KEYS,
    resolveShortcutKeys,
    normalizeKeysForPlatform,
    displayShortcutKeys,
} from '../shortcutDisplay.mjs';

test('resolveShortcutKeys: empty stored array engages the fallback (the reported bug — [] is truthy so || never worked)', () => {
    assert.deepEqual(resolveShortcutKeys([], ['Cmd', 'Shift', 'H']), ['Cmd', 'Shift', 'H']);
});

test('resolveShortcutKeys: undefined and null engage the fallback', () => {
    assert.deepEqual(resolveShortcutKeys(undefined, ['Cmd', 'B']), ['Cmd', 'B']);
    assert.deepEqual(resolveShortcutKeys(null, ['Cmd', 'B']), ['Cmd', 'B']);
});

test('resolveShortcutKeys: populated stored keys win over the fallback', () => {
    assert.deepEqual(resolveShortcutKeys(['Ctrl', 'Alt', 'P'], ['Cmd', 'B']), ['Ctrl', 'Alt', 'P']);
});

test('normalizeKeysForPlatform: mac modifier glyphs become text labels on Windows/Linux', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌘', '⇧', 'H'], false), ['Ctrl', 'Shift', 'H']);
    assert.deepEqual(normalizeKeysForPlatform(['⌃', '⌥', 'X'], false), ['Ctrl', 'Alt', 'X']);
});

test('normalizeKeysForPlatform: arrow glyphs become words on Windows/Linux (Atkinson has no arrow glyphs)', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Ctrl', '↑'], false), ['Ctrl', 'Up']);
    assert.deepEqual(normalizeKeysForPlatform(['↓', '←', '→'], false), ['Down', 'Left', 'Right']);
});

test('normalizeKeysForPlatform: return glyph becomes Enter on Windows/Linux (↵ appears in the static Help card data and escapes the old inline normalizer)', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌃', '↵'], false), ['Ctrl', 'Enter']);
    assert.deepEqual(normalizeKeysForPlatform(['↵'], true), ['↵']);
});

test('normalizeKeysForPlatform: on macOS, glyphs and arrows pass through; word forms become glyphs', () => {
    assert.deepEqual(normalizeKeysForPlatform(['⌘', '⇧', '↑'], true), ['⌘', '⇧', '↑']);
    assert.deepEqual(normalizeKeysForPlatform(['Cmd', 'Shift', 'H'], true), ['⌘', '⇧', 'H']);
    assert.deepEqual(normalizeKeysForPlatform(['⌃'], true), ['⌃'],
        'explicit Control must stay ⌃ on mac, not collapse to ⌘');
});

test('normalizeKeysForPlatform: idempotent on already-normalized Windows labels', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Ctrl', 'Shift', 'H'], false), ['Ctrl', 'Shift', 'H']);
});

test('normalizeKeysForPlatform: non-modifier keys pass through untouched', () => {
    assert.deepEqual(normalizeKeysForPlatform(['Enter', 'F5', 'H'], false), ['Enter', 'F5', 'H']);
});

test('displayShortcutKeys: cleared shortcut on Windows renders the normalized fallback chips end-to-end', () => {
    assert.deepEqual(
        displayShortcutKeys([], SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, false),
        ['Ctrl', 'Shift', 'H']
    );
});

test('displayShortcutKeys: stored mac-glyph keys render as text labels on Windows (no tofu)', () => {
    assert.deepEqual(
        displayShortcutKeys(['⌘', '⇧', 'H'], SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, false),
        ['Ctrl', 'Shift', 'H']
    );
});

test('SHORTCUT_FALLBACK_KEYS mirror the KeybindManager DEFAULT_KEYBINDS accelerators', () => {
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, ['Cmd', 'Shift', 'H']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.takeScreenshot, ['Cmd', 'H']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.toggleVisibility, ['Cmd', 'B']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.processScreenshots, ['Cmd', 'Enter']);
    assert.deepEqual(SHORTCUT_FALLBACK_KEYS.captureAndProcess, ['Cmd', 'Shift', 'Enter']);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
node --test src/lib/__tests__/shortcutDisplay.test.mjs
```

Expected: FAIL — `Cannot find module '.../src/lib/shortcutDisplay.mjs'`.

- [ ] **Step 3: Write the implementation**

Create `src/lib/shortcutDisplay.mjs` with exactly this content:

```js
/**
 * Pure helpers for shortcut key-chip display (unit-tested).
 *
 * Fixes two classes of bug at the kbd-chip render sites:
 *  1. Falsy-empty: ShortcutConfig fields are always string[] (never
 *     undefined), so `shortcuts.x || fallback` never engages on [] —
 *     resolveShortcutKeys is length-safe instead.
 *  2. Missing glyphs: stored keys may carry mac symbols (⌘ ⇧ ⌥ ⌃),
 *     arrow glyphs (↑ ↓ ← →), or the return glyph (↵) that the shipped
 *     Atkinson Hyperlegible woff2 (a ~231-codepoint latin subset) does
 *     not cover on Windows/Linux — normalizeKeysForPlatform maps them
 *     to text labels off-mac, eliminating the missing-glyph class.
 *
 * Plain .mjs so it is importable under bare `node --test` (no bundler);
 * platform is a PARAMETER — no window/navigator access at module scope
 * (unlike src/utils/platformUtils.ts, whose getPlatformShortcut this
 * module supersedes). Types for TS consumers: shortcutDisplay.d.mts.
 */

/**
 * Canonical fallback chips per shortcut. Mirror the DEFAULT_KEYBINDS
 * accelerators in electron/services/KeybindManager.ts (word forms;
 * normalizeKeysForPlatform renders them per platform).
 */
export const SHORTCUT_FALLBACK_KEYS = {
    selectiveScreenshot: ['Cmd', 'Shift', 'H'],
    takeScreenshot: ['Cmd', 'H'],
    toggleVisibility: ['Cmd', 'B'],
    processScreenshots: ['Cmd', 'Enter'],
    captureAndProcess: ['Cmd', 'Shift', 'Enter'],
};

/** Length-safe selection: fallback engages on missing OR empty stored keys. */
export function resolveShortcutKeys(storedKeys, fallbackKeys) {
    return Array.isArray(storedKeys) && storedKeys.length > 0 ? storedKeys : fallbackKeys;
}

/**
 * Normalize display keys for the current platform.
 * Off-mac: mac glyphs and word forms → text labels (Ctrl/Alt/Shift),
 * arrows → words (Up/Down/Left/Right). On mac: word forms → glyphs,
 * glyphs/arrows pass through (system fonts cover them); an explicit
 * Control stays ⌃ (never collapsed to ⌘).
 */
export function normalizeKeysForPlatform(keys, isMac) {
    return keys.map((key) => {
        const k = String(key).toLowerCase();
        if (k === '⌘' || k === 'cmd' || k === 'command' || k === 'meta' || k === 'commandorcontrol') {
            return isMac ? '⌘' : 'Ctrl';
        }
        if (k === '⌃' || k === 'ctrl' || k === 'control') {
            return isMac ? '⌃' : 'Ctrl';
        }
        if (k === '⌥' || k === 'alt' || k === 'option') {
            return isMac ? '⌥' : 'Alt';
        }
        if (k === '⇧' || k === 'shift') {
            return isMac ? '⇧' : 'Shift';
        }
        if (!isMac) {
            if (key === '↑') return 'Up';
            if (key === '↓') return 'Down';
            if (key === '←') return 'Left';
            if (key === '→') return 'Right';
            if (key === '↵' || key === '⏎') return 'Enter';
        }
        return key;
    });
}

/** The one call render sites make: length-safe fallback + platform normalization. */
export function displayShortcutKeys(storedKeys, fallbackKeys, isMac) {
    return normalizeKeysForPlatform(resolveShortcutKeys(storedKeys, fallbackKeys), isMac);
}
```

Create `src/lib/shortcutDisplay.d.mts` with exactly this content:

```ts
export declare const SHORTCUT_FALLBACK_KEYS: {
    selectiveScreenshot: string[];
    takeScreenshot: string[];
    toggleVisibility: string[];
    processScreenshots: string[];
    captureAndProcess: string[];
};
export declare function resolveShortcutKeys(
    storedKeys: string[] | null | undefined,
    fallbackKeys: string[],
): string[];
export declare function normalizeKeysForPlatform(keys: string[], isMac: boolean): string[];
export declare function displayShortcutKeys(
    storedKeys: string[] | null | undefined,
    fallbackKeys: string[],
    isMac: boolean,
): string[];
```

- [ ] **Step 4: Run the tests to verify they pass**

```bash
node --test src/lib/__tests__/shortcutDisplay.test.mjs
```

Expected: all 12 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/shortcutDisplay.mjs src/lib/shortcutDisplay.d.mts src/lib/__tests__/shortcutDisplay.test.mjs
git commit -m "$(cat <<'EOF'
feat(shortcuts): pure length-safe, platform-normalizing chip helper

ShortcutConfig fields are always string[] so the render sites'
`|| fallback` is dead code on empty arrays; and stored mac glyphs /
arrow glyphs have no coverage in Atkinson on Windows. shortcutDisplay
takes platform as a parameter so it is unit-testable under bare
node --test, unlike platformUtils which reads window at module scope.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 5: Wire all chip render sites through the helper; delete the dead normalizer

**Files:**
- Create: `electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs`
- Modify: `src/components/IagoInterface.tsx` (import block near line 224; placeholder at ~6823)
- Modify: `src/components/SettingsPopup.tsx` (import block; sites at ~399 and ~415)
- Modify: `src/components/settings/HelpSettings.tsx` (import block; static mock at ~127-137; inline normalizer at ~1255-1260; sites at ~1422, ~1437, ~1452, ~1467)
- Modify: `src/hooks/useShortcuts.ts:3` (drop unused import)
- Modify: `src/utils/platformUtils.ts` (delete dead `getPlatformShortcut`)

**Interfaces:**
- Consumes (from Task 4, all imported with the explicit `.mjs` extension): `displayShortcutKeys(storedKeys: string[] | null | undefined, fallbackKeys: string[], isMac: boolean): string[]`, `normalizeKeysForPlatform(keys: string[], isMac: boolean): string[]`, `SHORTCUT_FALLBACK_KEYS.{selectiveScreenshot,takeScreenshot,toggleVisibility,processScreenshots,captureAndProcess}: string[]`; plus the existing `isMac: boolean` export from `src/utils/platformUtils`
- Produces: nothing consumed by later tasks

- [ ] **Step 1: Write the failing guard test**

Create `electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs` with exactly this content:

```js
// Guards for the shortcut-chip fallback fix (docs/plans/2026-07-26-atkinson-font-followups.md).
// ShortcutConfig fields are always string[] — empty arrays are truthy, so
// `shortcuts.x || fallback` NEVER engaged and cleared/unset keybinds rendered
// zero <kbd> chips ("or  for selective screenshot"). All chip render sites
// must route through the length-safe, platform-normalizing displayShortcutKeys
// helper (src/lib/shortcutDisplay.mjs), which is unit-tested separately in
// src/lib/__tests__/shortcutDisplay.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function* walkSources(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walkSources(p);
        else if (/\.(ts|tsx)$/.test(entry.name)) yield p;
    }
}

test('no shortcuts.<x> || fallback patterns remain (empty arrays are truthy — the fallback never engaged)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/shortcuts\.[A-Za-z]+\s*\|\|/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: `shortcuts.x || fallback` is dead code (ShortcutConfig fields are always arrays); use displayShortcutKeys(shortcuts.x, SHORTCUT_FALLBACK_KEYS.x, isMac)');
});

test('all three chip-rendering components import and use the shared display helper', () => {
    for (const rel of [
        'src/components/IagoInterface.tsx',
        'src/components/SettingsPopup.tsx',
        'src/components/settings/HelpSettings.tsx',
    ]) {
        const text = read(rel);
        assert.ok(text.includes("lib/shortcutDisplay.mjs"),
            `BUG: ${rel} must import from lib/shortcutDisplay.mjs`);
        assert.ok(text.includes('displayShortcutKeys('),
            `BUG: ${rel} must render chips via displayShortcutKeys(...)`);
    }
});

test('the dead getPlatformShortcut normalizer is gone (superseded by shortcutDisplay.mjs)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('getPlatformShortcut')) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: getPlatformShortcut had zero call sites and is superseded by normalizeKeysForPlatform; keeping two normalizers invites drift');
});
```

- [ ] **Step 2: Run the guard to verify it fails for the right reason**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
node --test electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs
```

Expected: 3 FAIL. The first test lists exactly the 7 offender lines (IagoInterface:6823, SettingsPopup:399, SettingsPopup:415, HelpSettings:1422, 1437, 1452, 1467). If it lists MORE than 7, those are additional falsy-empty sites — wire them through the helper too (same pattern as Step 4) and report them in the commit body.

- [ ] **Step 3: Add the imports**

In `src/components/IagoInterface.tsx`, next to the existing platformUtils import at ~line 224 (`import { getModifierSymbol, isMac } from '../utils/platformUtils';`), add:

```tsx
import { displayShortcutKeys, SHORTCUT_FALLBACK_KEYS } from '../lib/shortcutDisplay.mjs';
```

In `src/components/SettingsPopup.tsx`, add with the other imports at the top:

```tsx
import { displayShortcutKeys, SHORTCUT_FALLBACK_KEYS } from '../lib/shortcutDisplay.mjs';
```

and ensure `isMac` is imported from `'../utils/platformUtils'` (extend the existing platformUtils import if present, otherwise add `import { isMac } from '../utils/platformUtils';`).

In `src/components/settings/HelpSettings.tsx`, add with the other imports at the top (note the extra `../`):

```tsx
import { displayShortcutKeys, normalizeKeysForPlatform, SHORTCUT_FALLBACK_KEYS } from '../../lib/shortcutDisplay.mjs';
```

and ensure `isMac` is imported from `'../../utils/platformUtils'` (the file already uses `isMac` at ~line 1995, so it should already be imported — verify).

- [ ] **Step 4: Replace the seven `|| fallback` expressions**

`src/components/IagoInterface.tsx` ~line 6821-6823 (the rich placeholder). Old:

```tsx
                        {(
                          shortcuts.selectiveScreenshot || [getModifierSymbol('cmd'), 'Shift', 'H']
                        ).map((key, i) => (
```

New:

```tsx
                        {(
                          displayShortcutKeys(shortcuts.selectiveScreenshot, SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, isMac)
                        ).map((key, i) => (
```

`src/components/SettingsPopup.tsx` ~line 399. Old:

```tsx
{(shortcuts.toggleVisibility || [getModifierSymbol('cmd'), 'B']).map((key, index) => (
```

New:

```tsx
{displayShortcutKeys(shortcuts.toggleVisibility, SHORTCUT_FALLBACK_KEYS.toggleVisibility, isMac).map((key, index) => (
```

`src/components/SettingsPopup.tsx` ~line 415. Old:

```tsx
{(shortcuts.takeScreenshot || [getModifierSymbol('cmd'), 'H']).map((key, index) => (
```

New:

```tsx
{displayShortcutKeys(shortcuts.takeScreenshot, SHORTCUT_FALLBACK_KEYS.takeScreenshot, isMac).map((key, index) => (
```

`src/components/settings/HelpSettings.tsx` ~line 1422. Old:

```tsx
{(shortcuts.toggleVisibility || [getModifierSymbol('cmd'), 'B']).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

New:

```tsx
{displayShortcutKeys(shortcuts.toggleVisibility, SHORTCUT_FALLBACK_KEYS.toggleVisibility, isMac).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

`src/components/settings/HelpSettings.tsx` ~line 1437. Old:

```tsx
{(shortcuts.takeScreenshot || [getModifierSymbol('cmd'), 'H']).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

New:

```tsx
{displayShortcutKeys(shortcuts.takeScreenshot, SHORTCUT_FALLBACK_KEYS.takeScreenshot, isMac).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

`src/components/settings/HelpSettings.tsx` ~line 1452. Old:

```tsx
{(shortcuts.processScreenshots || [getModifierSymbol('cmd'), 'Enter']).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

New:

```tsx
{displayShortcutKeys(shortcuts.processScreenshots, SHORTCUT_FALLBACK_KEYS.processScreenshots, isMac).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

`src/components/settings/HelpSettings.tsx` ~line 1467. Old:

```tsx
{(shortcuts.captureAndProcess || [getModifierSymbol('cmd'), getModifierSymbol('shift'), 'Enter']).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

New:

```tsx
{displayShortcutKeys(shortcuts.captureAndProcess, SHORTCUT_FALLBACK_KEYS.captureAndProcess, isMac).map((key: string, i: number) => <span key={i} className={kbdClass}>{key}</span>)}
```

- [ ] **Step 5: Unify the static Help mock with the real placeholder**

`src/components/settings/HelpSettings.tsx` ~lines 129-136 — the Getting-Started mock of the chat input hardcodes three chips. Replace the inner chip `div` so it derives from the same helper + fallback constant (`displayShortcutKeys([], ...)` always yields the fallback; `flatMap` interleaves the `+` separators without needing a `React.Fragment` import). Old:

```tsx
                                    <div className="flex items-center gap-1 opacity-80 sm:ml-0.5">
                                        <kbd className="px-1.5 py-0.5 rounded border text-[10px] font-sans min-w-[20px] text-center bg-bg-item-surface border-border-subtle text-text-primary shadow-sm">{getModifierSymbol('cmd')}</kbd>
                                        <span className="text-[10px]">+</span>
                                        <kbd className="px-1.5 py-0.5 rounded border text-[10px] font-sans min-w-[20px] text-center bg-bg-item-surface border-border-subtle text-text-primary shadow-sm">{getModifierSymbol('shift')}</kbd>
                                        <span className="text-[10px]">+</span>
                                        <kbd className="px-1.5 py-0.5 rounded border text-[10px] font-sans min-w-[20px] text-center bg-bg-item-surface border-border-subtle text-text-primary shadow-sm">H</kbd>
                                    </div>
```

New:

```tsx
                                    <div className="flex items-center gap-1 opacity-80 sm:ml-0.5">
                                        {displayShortcutKeys([], SHORTCUT_FALLBACK_KEYS.selectiveScreenshot, isMac).flatMap((key, i) => [
                                            ...(i > 0 ? [<span key={`sep-${i}`} className="text-[10px]">+</span>] : []),
                                            <kbd key={`key-${i}`} className="px-1.5 py-0.5 rounded border text-[10px] font-sans min-w-[20px] text-center bg-bg-item-surface border-border-subtle text-text-primary shadow-sm">{key}</kbd>,
                                        ])}
                                    </div>
```

- [ ] **Step 6: Replace the third inline normalizer**

`src/components/settings/HelpSettings.tsx` ~lines 1255-1260. Old:

```tsx
                                const resolvedKbd = kbd.map(k =>
                                    k === '⌘' ? getModifierSymbol('cmd')
                                  : k === '⇧' ? getModifierSymbol('shift')
                                  : k === '⌥' ? getModifierSymbol('option')
                                  : k
                                );
```

New:

```tsx
                                const resolvedKbd = normalizeKeysForPlatform(kbd, isMac);
```

- [ ] **Step 7: Delete the dead normalizer and its unused import**

In `src/hooks/useShortcuts.ts` line 3. Old:

```ts
import { getPlatformShortcut, isMac } from '../utils/platformUtils';
```

New (`isMac` IS used in this file, by `buildRecommendedShortcuts`):

```ts
import { isMac } from '../utils/platformUtils';
```

In `src/utils/platformUtils.ts`, delete the entire `getPlatformShortcut` function (the final function in the file, ~lines 30-47):

```ts
export function getPlatformShortcut(keys: string[]): string[] {
    return keys.map(key => {
        const k = key.toLowerCase();
        if (k === '⌘' || k === 'command' || k === 'meta' || k === 'cmd') {
            return isMac ? '⌘' : 'Ctrl';
        }
        if (k === '⌃' || k === 'control' || k === 'ctrl') {
            return isMac ? '⌃' : 'Ctrl';
        }
        if (k === '⌥' || k === 'option' || k === 'alt') {
            return isMac ? '⌥' : 'Alt';
        }
        if (k === '⇧' || k === 'shift') {
            return isMac ? '⇧' : 'Shift';
        }
        return key;
    });
}
```

(Delete the whole block above; keep `normalizePlatform`, `isMac`/`isWindows`/`isLinux`, and `getModifierSymbol` untouched — `getModifierSymbol` still has live consumers elsewhere.)

- [ ] **Step 8: Typecheck and handle now-unused imports**

```bash
npx tsc --noEmit
```

Expected: exit 0. If tsc reports `getModifierSymbol` as unused in `SettingsPopup.tsx` or `HelpSettings.tsx` (both files' only uses may have been the replaced lines — HelpSettings has other uses at ~21, ~783, so it should survive there), remove it from that file's import list and re-run until clean. Do NOT remove it from `IagoInterface.tsx` without checking — it has other call sites.

- [ ] **Step 9: Run all the tests to verify they pass**

```bash
node --test electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs
node --test src/lib/__tests__/shortcutDisplay.test.mjs
npm run build
```

Expected: all guard + unit tests PASS; `npm run build` (tsc + vite build) exits 0, proving the `.mjs` import resolves under the bundler exactly like the existing `overlayActionDedup.mjs` precedent.

- [ ] **Step 10: Commit**

```bash
git add electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs src/components/IagoInterface.tsx src/components/SettingsPopup.tsx src/components/settings/HelpSettings.tsx src/hooks/useShortcuts.ts src/utils/platformUtils.ts
git commit -m "$(cat <<'EOF'
fix(shortcuts): key chips render on empty keybinds via shared helper

ShortcutConfig fields are always string[] — a fresh install (blank
opt-in baseline) or a cleared keybind yields [], which is truthy, so
the seven `shortcuts.x || fallback` sites rendered zero chips ("or
for selective screenshot"). All sites, the static Help mock, and the
inline modifier normalizer now route through displayShortcutKeys,
which also renders text labels for mac/arrow glyphs on Windows (no
tofu). Deletes the zero-call-site getPlatformShortcut.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 6: Acceptance sweep, full regression protocol, Windows manual QA checklist

**Files:**
- Create: `docs/plans/verification/2026-07-26-atkinson-font-followups-manual-checklist.md`

**Interfaces:**
- Consumes: everything from Tasks 2-5; the Task 1 baseline at `/tmp/test-baseline-failures.txt`
- Produces: the Windows-side manual QA gate document

- [ ] **Step 1: Run the spec acceptance greps**

```bash
cd /home/dan/code/iago/.worktrees/atkinson-font-followups
grep -rn "font-celeb" src/ | grep -v "font-celeb-light"
grep -rn "font-celeb-light" src/
grep -rn "fontFamily" src/components/
grep -rEn "shortcuts\.[A-Za-z]+\s*\|\|" src/
grep -rn "getPlatformShortcut" src/
```

Expected, in order: (1) empty; (2) exactly one hit — the `Launcher.tsx` wordmark h1; (3) only monospace stacks (`MeetingChatOverlay.tsx`, `IagoInterface.tsx`, `MeetingDetails.tsx`), `var(--font-system)` literals, and `fontFamily: T.font` in `PermissionsToaster.tsx` (whose token is `var(--font-system)`) — no other survivors; (4) empty; (5) empty.

- [ ] **Step 2: Run all new tests plus the two font guards**

```bash
node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs electron/audio/__tests__/ShortcutChipEmptyFallback.test.mjs
node --test src/lib/__tests__/shortcutDisplay.test.mjs
```

Expected: all PASS.

- [ ] **Step 3: Run the SUITE REGRESSION PROTOCOL** (defined in Global Constraints)

Expected: no NEW failing names vs the Task 1 baseline (empty `comm -13`, applying the mandated single re-run rule if non-empty), and the excluded `IntelligenceEngineScreenContext.test.mjs` passes alone with `--test-force-exit`.

- [ ] **Step 4: Write the Windows manual QA checklist**

Create `docs/plans/verification/2026-07-26-atkinson-font-followups-manual-checklist.md` with exactly this content:

```markdown
# Atkinson Font Follow-ups — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min; re-check `build/Release` native binaries per AGENTS.md if it fails). Where marked ×2, check dark and light themes (Settings → theme).

- [ ] Launcher "Start Iago" CTA: label renders in Atkinson Hyperlegible, not CelebMF — compare its capital I against the wordmark's CelebMF capital I (the two must look clearly different; Atkinson's I carries distinguishing feet), and letter spacing still reads balanced (tracking was tuned for CelebMF — flag if too loose/tight)
- [ ] Launcher wordmark "Iago" (hero h1): STILL CelebMF Light — unchanged brand display face
- [ ] Previously-bypassed surfaces render Atkinson ×2: Cropper toolbar ("Select area" label), the whole Profile Intelligence pane, the Permissions toaster including its CTA button
- [ ] Chat input placeholder on a fresh/blank-keybind profile: "Ask anything on screen or conversation, or Ctrl + Shift + H for selective screenshot" WITH three bordered key chips — not "or  for" with an empty gap
- [ ] Chat input placeholder after clearing the shortcut (Settings → Hotkeys → Selective Screenshot → trash icon): fallback chips Ctrl + Shift + H still shown immediately (no restart)
- [ ] All shortcut chips (chat placeholder, Settings popup footer shortcuts, Help → Global System Shortcuts): readable text labels (Ctrl/Alt/Shift), no missing-glyph tofu boxes, no mac symbols (⌘ ⇧ ⌥) on Windows
- [ ] Help → Getting Started mock chat input: its chips match the real chat placeholder exactly (same keys, same labels)
- [ ] Product ratification — chips-as-hint: with no keybind registered, the placeholder/Help chips advertise the RECOMMENDED hotkey (pressing it does nothing until the user opts in via Settings). Git history confirms the blank opt-in baseline is deliberate design, but this hint UX has no prior written sign-off — judge it in the rendered app and flag if it misleads (registration-aware chips would be a backend/IPC follow-up, out of this plan's scope)

> Known limits / deliberate behavior: fallback chips advertise the RECOMMENDED hotkey even when no keybind is registered (blank opt-in baseline) — the chips are a hint, not a registration claim. Weight mapping is expected: Atkinson ships 400/700 only, so font-medium (500) resolves to the REAL 400 face (renders identical to regular — no synthesis occurs) and font-semibold (600) uses the real 700 face — verify the FAMILY is Atkinson, and flag if the CTA reads too light (font-semibold is the no-new-files remedy).
```

- [ ] **Step 5: Commit**

```bash
git add docs/plans/verification/2026-07-26-atkinson-font-followups-manual-checklist.md
git commit -m "$(cat <<'EOF'
test(qa): manual Windows checklist for the Atkinson font follow-ups

Rendered font identity (CTA in Atkinson vs the CelebMF wordmark),
placeholder chip visibility on blank/cleared keybinds, and glyph
coverage of the chips cannot be proven in WSL — this checklist is the
Windows-side gate, paired with npm run test:fixture-smoke per
AGENTS.md.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

## Self-review notes (spec coverage)

- **1a (CTA font-celeb removal, tracking re-eval):** Task 2 (removal + policy guard; tracking-normal kept as the neutral value, rendered judgment escalated to the Task 6 checklist item).
- **1b (sweep ALL bypasses; monospace + wordmark exempt; T palette; report each):** Task 3 + the Findings section (all 26 hits classified; 4 bypasses fixed via one uniform `var(--font-system)` repoint; monospace and the 12 already-correct sites kept; guard prevents regressions and catches any site the sweep re-verification surfaces).
- **1c (weight fallback / built CSS / no family fall-through):** Findings section analysis (corrected by load-bearing validation: 500 → real 400 face, no synthesis) + Task 3 Step 5 built-CSS verification + existing FontMigrationAtkinson pins (exactly 4 faces, stack order) + Task 6 checklist weight-mapping note.
- **2 primary suspect verification:** Findings section — empty-array root cause CONFIRMED at source level with the full persistence chain; the "load-bearing" runtime confirmation on the user's Windows profile is inherently a Windows-side step and is covered by the checklist's fresh-profile and clear-shortcut items (fix is correct for both the confirmed default-blank case and the cleared case).
- **2a (length-safe fallback + audit ALL sites, shared helper):** Tasks 4-5 (all 7 sites + static mock + third normalizer unified on one helper; guard forbids the `||` pattern repo-wide).
- **2b (display normalization via getPlatformShortcut or equivalent):** Task 4's `normalizeKeysForPlatform` is the node-testable equivalent (supersedes and deletes the zero-call-site `getPlatformShortcut`; also handles arrows, which it didn't).
- **2c (backend root cause):** investigated and reported in Findings — blank baseline is intended opt-in design; shortcut is NOT registered when empty; no backend change required.
- **Verification & constraints:** exclude-and-baseline protocol (Task 1 + Task 6, evolved post-rebrand version), acceptance greps (Task 6 Step 1), checklist items for CTA font / placeholder chips default+cleared / chip readability (Task 6 Step 4), conventional commits with the Amplifier trailer (every commit step).
- **No silent deferrals:** no stubs, mocks, or fake behavior anywhere; the only non-WSL-provable outcomes are rendered-pixel checks, which use the repo's sanctioned Windows manual-checklist mechanism (same as the parent post-rebrand plan).
- **Type consistency:** `displayShortcutKeys` / `normalizeKeysForPlatform` / `SHORTCUT_FALLBACK_KEYS` names and signatures are identical in Task 4 (definition, `.d.mts`) and Task 5 (call sites); `isMac: boolean` comes from the existing `platformUtils` export in all three components.
