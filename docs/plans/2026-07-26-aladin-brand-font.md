# Aladin Brand Font (Iago Wordmark) Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** The brand word "Iago" renders in a 4-glyph woff2 subset of Aladin (Google Fonts, OFL) served under our own CSS family name 'Iago Brand', and CelebMF is deleted entirely (font-face declarations, .otf binaries, Tailwind utilities).

**Architecture:** Self-hosted font asset in `src/font/aladin/` (mirroring the Atkinson pattern: family subdir + license + woff2), one `@font-face` in `src/index.css`, one Tailwind utility `font-brand` whose stack degrades to Atkinson Hyperlegible. Exactly two consumers, both in `Launcher.tsx`: the wordmark h1 and a new span wrapping ONLY the word "Iago" inside the "Start Iago" CTA label. All of it is pinned by the repo's sanctioned source-text guard tests in `electron/audio/__tests__/`.

**Tech Stack:** Electron + React + TypeScript (Vite), Tailwind, Node built-in `node --test` runner over `.mjs` files (no vitest/jest/jsdom/@testing-library in the app).

## Global Constraints

- Work in the WSL worktree `/home/dan/code/iago/.worktrees/aladin-brand-font` (branch `aladin-brand-font`). Windows-only steps (installed-app QA) go in the manual checklist, not in tasks.
- FORBIDDEN in WSL: plain `npm test` (never terminates — `IntelligenceEngineScreenContext.test.mjs` leaks handles), `npm run test:ci` (runs `npm test` transitively), `npm run dist`, `npm start`, `npm run test:fixture-smoke` (PowerShell/Windows-only). Allowed: `npm install`, `npm run build:electron`, `npm run build`, `node --test <files>`, `npx tsc`.
- Spike artifacts live at `/home/dan/aladin-spike/`: `Aladin-Regular.ttf` (~42 kB full source font — do NOT commit; only the subset ships), `OFL.txt` (SIL OFL 1.1, Reserved Font Name 'Aladin'), and `aladin-iago-subset.woff2` (996 bytes; cmap verified = exactly I/a/g/o; render-verified 2026-07-26 in headless Chromium 148 AND this repo's Electron 33.4.11 via the FontFace API — OTS accepts the fontTools `--no-hinting` output). The spike woff2 is a render-proof REFERENCE ONLY and must NOT ship: its internal name table still says 'Aladin' (see the OFL bullet below). Task 1 regenerates the shipped subset from the TTF with the name table renamed.
- The CSS family name is **'Iago Brand'**, never 'Aladin' — the OFL reserves the name 'Aladin' for the unmodified font; our subset is a Modified Version.
- The subset has ONLY I/a/g/o glyphs. The brand family may only ever be applied to the exact word "Iago" (per-word span), and no `text-transform` (`uppercase`/`lowercase`/`capitalize`) may apply to a brand-word element (transformed characters like 'IAGO' have no glyphs and fall back per-character). Verified during planning: no text-transform currently applies to the wordmark or CTA (0 matches in `Launcher.tsx` and `src/index.css`); a guard test added in Task 3 enforces this permanently.
- OFL name-table requirement (verified 2026-07-26 against the SIL OFL-FAQ 1.1-update7, FAQ 2.6 / 3.1 / 3.8 / 5.3 — https://openfontlicense.org/ofl-faq/): a subset IS a Modified Version, and a Modified Version of an RFN font must NOT identify itself as 'Aladin' in its internal name table — CSS `font-family` aliasing alone does NOT satisfy the license (anyone downloading the woff2 would install it as "Aladin"). Task 1's regeneration therefore renames nameIDs 1/16 → 'Iago Brand', 4 → 'Iago Brand Regular', 6/3 → 'IagoBrand-Regular…'. nameID 0 (the original copyright, which mentions the RFN) MUST be preserved and `OFL.txt` ships alongside — both OFL condition-2 requirements. 'Iago Brand' remains OFL 1.1 licensed (a Modified Version cannot be relicensed).
- Vite WILL inline a ~1 kB woff2 as a base64 `data:` URI by default: vite 5.4.21's `DEFAULT_ASSETS_INLINE_LIMIT = 4096` applies to CSS `url()` refs and `vite.config.mts` sets no override (verified in the installed Vite source), and the CSP `font-src 'self'` (`index.html:27`) blocks `data:` fonts — silently breaking the brand font in production while every source-text guard stays green. Task 2 adds an `assetsInlineLimit` exclusion for `.woff2` to `vite.config.mts`. (The Atkinson woff2s never hit this: at 17–18.5 kB they clear the limit on size alone — the precedent does not transfer.)
- New renderer guard tests go in `electron/audio/__tests__/*.test.mjs` (inside the `npm test` sweep globs; repo convention for renderer source-text guards — precedent: `FontMigrationAtkinson.test.mjs`, `FontUniversalAtkinson.test.mjs`, `AccentGoldCrimson.test.mjs`). Idiom: `ROOT = path.resolve(dirname(fileURLToPath(import.meta.url)), '..','..','..')`, `walkSources` generator, `assert.deepEqual(offenders, [], 'BUG: ...')`.
- Fast inner loop for font work (pure source-text, no build needed):

  ```bash
  node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs electron/audio/__tests__/BrandFontAladin.test.mjs
  ```

- Out of scope: the Atkinson UI font setup, colors, shortcuts, and anything else from previous batches. `HelpSettings.tsx` / onboarding "Iago" text spans stay in the UI font (body text, not brand-styled — previous user-approved standardization; pinned by `FontMigrationAtkinson.test.mjs`).
- Conventional commits; every commit message ends with the Amplifier co-author trailer:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```

### SUITE REGRESSION PROTOCOL (referenced by name in tasks)

```bash
cd /home/dan/code/iago/.worktrees/aladin-brand-font
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
# Indent-tolerant + sort -u: captures NESTED failing subtest names too (a failing
# describe rolls nested regressions up under its own already-failing top-level name,
# which would otherwise false-green the diff), and dedupes repeated names.
grep -E '^ *not ok' /tmp/sweep.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/sweep-failures.txt
comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
# Sweep-size guard (node v22 SILENTLY ignores zero-match globs AND missing literal
# paths — a rotted path shrinks the sweep invisibly and comm -13 cannot see it):
grep -E '^# tests' /tmp/sweep.tap | tail -1   # must NOT be materially below the baseline count in /tmp/test-baseline-count.txt
# If comm -13 is NON-empty: re-run the sweep once (same command) into /tmp/sweep2.tap,
# extract /tmp/sweep2-failures.txt the same way, and comm -13 against the baseline again.
# Only names present in BOTH post-change runs count as NEW failures.
node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
```

Rules: never `--test-force-exit` the full sweep (it nondeterministically drops whole files' TAP output — false-green risk). The grep pipeline is only valid on REDIRECTED output (node v22 uses the spec reporter on a TTY — zero `not ok` matches interactively is meaningless). PASS = empty `comm -13` (or, after the mandated single re-run, no name in BOTH post-change runs) AND the excluded file passes alone AND the sweep's `# tests` count has not dropped materially below the baseline count. (TAP-on-redirect, in-process expansion of quoted globs, SILENT skipping of zero-match globs AND missing literal paths — exit 0, no warning — and the `# tests` leaf-count line were all verified on this machine's node v22.21.1, 2026-07-26; a failing describe also emits its own `not ok` suite-name line, which the union + `sort -u` handling tolerates.)

---

## Current state (verified 2026-07-26)

- `src/index.css:1-15` — two CelebMF `@font-face` blocks (family `CelebMF` at :1-7, `CelebMFLight` at :9-15), both `url('./font/Masterfont - Celeb MF <Weight>.otf') format('opentype')`.
- `src/index.css:17-21` — the Atkinson comment block; line :20 says "the CelebMF .otf files above" (must be reworded when the blocks are deleted).
- `src/font/Masterfont - Celeb MF Light.otf` + `src/font/Masterfont - Celeb MF Medium.otf` — flat vendor files, no license.
- `tailwind.config.js:53-57` — `fontFamily: { sans: [...], celeb: ["CelebMF", "sans-serif"], "celeb-light": ["CelebMFLight", "sans-serif"] }`.
- `src/components/Launcher.tsx:735` — the ONLY `font-celeb*` consumer in all of `src/`:
  `<h1 className="text-3xl font-celeb-light font-medium text-text-primary tracking-wide drop-shadow-sm">Iago</h1>`
- `src/components/Launcher.tsx:835-910` — the launcher CTA `<motion.button>`. Exactly TWO label states, driven only by `isMeetingActive`: `<span ...>Meeting ongoing</span>` (:894 — no "Iago", untouched) and `<span className="drop-shadow-[0_1px_1px_rgba(0,0,0,0.1)] text-[20px] leading-none">Start Iago</span>` (:905 — the only CTA label containing "Iago"). No loading/disabled third label exists.
- Guard tests: `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` (celeb-exclusivity + inline-fontFamily sweeps) and `FontMigrationAtkinson.test.mjs` (Atkinson faces/stacks/CSP + the wordmark's `font-celeb-light` assertion at its final test).
- Vite treats `.woff2` as a built-in asset type: `url()` resolves relative to `src/index.css`, output lands in `dist/assets/<basename>-<hash>.woff2` — BUT only for assets ≥ 4096 bytes. `vite.config.mts` (which has a `build` section with `chunkSizeWarningLimit` + `rollupOptions` and NO `assetsInlineLimit`) would inline our ~1 kB subset as a `data:` URI, which the CSP blocks — the original "no config change" claim was falsified during load-bearing validation; Task 2 adds the exclusion. CSP `index.html:27` is `font-src 'self';` (satisfied by a real emitted file; blocks `data:` fonts). `.gitattributes` already covers `.woff2`.

## File Structure

| File | Action | Responsibility |
|---|---|---|
| `src/font/aladin/aladin-iago-subset.woff2` | Create (regenerate: subset the spike TTF + rename the RFN name table) | the 4-glyph brand font binary |
| `src/font/aladin/OFL.txt` | Create (copy from spike) | SIL OFL 1.1 license (Reserved Font Name 'Aladin') |
| `src/font/aladin/README.md` | Create | provenance, license note, subset nature, regeneration command |
| `src/index.css` | Modify | delete CelebMF `@font-face` (:1-15), reword Atkinson comment (:20), add 'Iago Brand' `@font-face` |
| `tailwind.config.js` | Modify | delete `celeb`/`celeb-light` keys, add `brand` stack |
| `vite.config.mts` | Modify | exclude `.woff2` from asset inlining (`data:` fonts are CSP-blocked) |
| `src/components/Launcher.tsx` | Modify | wordmark h1 → `font-brand`; CTA "Start Iago" → per-word `font-brand` span |
| `src/font/Masterfont - Celeb MF Light.otf`, `src/font/Masterfont - Celeb MF Medium.otf` | Delete | CelebMF binaries gone |
| `electron/audio/__tests__/BrandFontAladin.test.mjs` | Create | new-setup guards: assets on disk, README content, @font-face, Tailwind stack, CelebMF-is-deleted |
| `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` | Modify | celeb tests → "no font-celeb ANYWHERE" + "font-brand only on the two brand-word sites"; inline-fontFamily sweeps kept intact |
| `electron/audio/__tests__/FontMigrationAtkinson.test.mjs` | Modify | wordmark assertion `font-celeb-light` → `font-brand`; comments de-celebed |
| `docs/plans/verification/2026-07-26-aladin-brand-font-manual-checklist.md` | Create | Windows manual QA checklist |

---

### Task 1: Baseline capture + brand font assets in `src/font/aladin/`

**Files:**
- Create: `src/font/aladin/aladin-iago-subset.woff2` (regenerated from `/home/dan/aladin-spike/Aladin-Regular.ttf`: 4-glyph subset + OFL name-table rename — the pre-built spike woff2 still says 'Aladin' internally and must NOT ship)
- Create: `src/font/aladin/OFL.txt` (copy of `/home/dan/aladin-spike/OFL.txt`)
- Create: `src/font/aladin/README.md`
- Test: `electron/audio/__tests__/BrandFontAladin.test.mjs` (new file)

**Interfaces:**
- Consumes: spike artifacts at `/home/dan/aladin-spike/`.
- Produces: on-disk font asset path `src/font/aladin/aladin-iago-subset.woff2` (Task 2's `@font-face` url), and the guard-test file `electron/audio/__tests__/BrandFontAladin.test.mjs` that Tasks 2 and 4 extend with more tests.

- [ ] **Step 0: Setup + capture the pre-existing failure baseline** (used by every later SUITE REGRESSION PROTOCOL run; main carries ~120 failing top-level tests unrelated to this work — the PASS criterion is "no NEW failing names")

```bash
cd /home/dan/code/iago/.worktrees/aladin-brand-font
git branch --show-current   # must print: aladin-brand-font
ls node_modules >/dev/null 2>&1 || npm install
npm run build:electron
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base1.tap 2>&1 || true
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/base2.tap 2>&1 || true
# Baseline = UNION of TWO runs (filters flakes), indent-tolerant, deduped:
grep -hE '^ *not ok' /tmp/base1.tap /tmp/base2.tap | sed -E 's/^ *not ok [0-9]+ - //' | sort -u > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt
# Baseline sweep-size count (shrinkage guard for later runs):
grep -E '^# tests' /tmp/base1.tap | tail -1 | grep -oE '[0-9]+' > /tmp/test-baseline-count.txt
cat /tmp/test-baseline-count.txt
```

Expected: on the order of ~120 failing names (exact count varies — the name-diff protocol is the contract, not the count). Do NOT commit anything from `/tmp`.

- [ ] **Step 1: Verify the spike source artifacts and the fontTools toolchain**

```bash
ls -l /home/dan/aladin-spike/Aladin-Regular.ttf /home/dan/aladin-spike/OFL.txt
python3 -c "import fontTools, brotli; print(fontTools.version)"
```

Expected: `Aladin-Regular.ttf` is ~42 kB; `OFL.txt` is non-empty; fontTools (4.x) and brotli import cleanly. If the spike directory is missing, download `https://github.com/google/fonts/raw/main/ofl/aladin/Aladin-Regular.ttf` and its sibling `OFL.txt` from the same directory first. (The spike's pre-built `aladin-iago-subset.woff2` is a render-verified reference only — its name table still says 'Aladin', so Step 4 regenerates the shipped subset with the name table renamed.)

- [ ] **Step 2: Write the failing guard test**

Create `electron/audio/__tests__/BrandFontAladin.test.mjs` with exactly:

```js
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
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs`
Expected: FAIL — both tests, `missing src/font/aladin/aladin-iago-subset.woff2` and ENOENT on the README.

- [ ] **Step 4: Generate the renamed subset, copy the license, and write the README**

```bash
mkdir -p src/font/aladin
cp /home/dan/aladin-spike/OFL.txt src/font/aladin/
python3 -m fontTools.subset /home/dan/aladin-spike/Aladin-Regular.ttf --text="Iago" --flavor=woff2 --output-file=src/font/aladin/aladin-iago-subset.woff2 --no-hinting
python3 - <<'EOF'
from fontTools.ttLib import TTFont
p = 'src/font/aladin/aladin-iago-subset.woff2'
f = TTFont(p)
# OFL: 'Aladin' is a Reserved Font Name. A subset is a Modified Version and
# must not identify itself by the RFN (OFL-FAQ 2.6/3.1/3.8/5.3). Rename the
# name table; keep nameID 0 (copyright) intact per OFL condition 2.
for rec in f['name'].names:
    if rec.nameID in (1, 16): rec.string = 'Iago Brand'
    elif rec.nameID == 4: rec.string = 'Iago Brand Regular'
    elif rec.nameID == 6: rec.string = 'IagoBrand-Regular'
    elif rec.nameID == 3: rec.string = 'IagoBrand-Regular: 4-glyph subset of Aladin Regular (OFL 1.1)'
f.save(p)
EOF
```

Create `src/font/aladin/README.md` with exactly:

```markdown
# Iago Brand font (Aladin subset)

`aladin-iago-subset.woff2` (~1 kB) is a 4-glyph subset — exactly the
characters `I`, `a`, `g`, `o` — of **Aladin Regular** from Google Fonts,
licensed under the SIL Open Font License 1.1 (see `OFL.txt`).

The OFL declares "Aladin" a Reserved Font Name and a subset is a Modified
Version, so this font must not identify itself as "Aladin" (OFL-FAQ
2.6/3.1/3.8/5.3): its internal name table (nameIDs 1/3/4/6) is renamed to
**'Iago Brand'** during regeneration, matching the CSS family name declared
in `src/index.css`. The original copyright notice (nameID 0) and `OFL.txt`
are preserved — 'Iago Brand' is a Modified Version of Aladin and remains
licensed under the OFL 1.1 (it cannot be relicensed).

'Iago Brand' is used ONLY for the brand word "Iago" (the launcher wordmark
h1 and the "Start Iago" CTA span). No other characters have glyphs; the
Tailwind `font-brand` stack falls back to Atkinson Hyperlegible for missing
glyphs and load failures.

## Regeneration

Source: https://github.com/google/fonts/raw/main/ofl/aladin/Aladin-Regular.ttf
(do NOT commit the full TTF; only the subset ships)

    python3 -m fontTools.subset Aladin-Regular.ttf --text="Iago" --flavor=woff2 --output-file=aladin-iago-subset.woff2 --no-hinting

Then rename the internal name table (RFN compliance — see above):

    python3 - <<'EOF'
    from fontTools.ttLib import TTFont
    f = TTFont('aladin-iago-subset.woff2')
    for rec in f['name'].names:
        if rec.nameID in (1, 16): rec.string = 'Iago Brand'
        elif rec.nameID == 4: rec.string = 'Iago Brand Regular'
        elif rec.nameID == 6: rec.string = 'IagoBrand-Regular'
        elif rec.nameID == 3: rec.string = 'IagoBrand-Regular: 4-glyph subset of Aladin Regular (OFL 1.1)'
    f.save('aladin-iago-subset.woff2')
    EOF

Verify exactly 4 glyphs and that no identifying name record says 'Aladin':

    python3 -c "from fontTools.ttLib import TTFont; f = TTFont('aladin-iago-subset.woff2'); print(sorted(chr(c) for c in f.getBestCmap())); print([(r.nameID, r.toUnicode()) for r in f['name'].names if r.nameID in (1,3,4,6,16,17)])"
    # expected: ['I', 'a', 'g', 'o']; nameID 3 keeps its "subset of Aladin
    # Regular" provenance mention (that does not identify the font as
    # 'Aladin'), and every OTHER printed record (1/4/6/16/17) is 'Aladin'-free
```

- [ ] **Step 5: Verify the shipped subset (glyphs + renamed name table) and re-run the test**

```bash
ls -l src/font/aladin/aladin-iago-subset.woff2   # expect ~1 kB (must stay well under 4096 regardless — see the Vite bullet in Global Constraints)
python3 - <<'EOF'
from fontTools.ttLib import TTFont
f = TTFont('src/font/aladin/aladin-iago-subset.woff2')
cm = sorted(chr(c) for c in f.getBestCmap())
names = [(r.nameID, r.toUnicode()) for r in f['name'].names if r.nameID in (1, 3, 4, 6, 16, 17)]
print(cm); print(names)
assert cm == ['I', 'a', 'g', 'o'], cm
# nameID 3 (unique font identifier) deliberately keeps a "subset of Aladin
# Regular" provenance mention (Step 4's rename) — a provenance mention does
# not IDENTIFY the font as 'Aladin'. Every identifying record (1/4/6/16/17)
# must be 'Aladin'-free, and nameID 3 must carry the renamed prefix.
assert not any('Aladin' in s for nid, s in names if nid != 3), names
assert any(nid == 3 and s.startswith('IagoBrand-Regular') for nid, s in names), names
print('NAME-TABLE-CLEAN')
EOF
node --test electron/audio/__tests__/BrandFontAladin.test.mjs
```

Expected: `['I', 'a', 'g', 'o']`, `NAME-TABLE-CLEAN`, then both tests PASS.

- [ ] **Step 6: Commit**

```bash
git add src/font/aladin/ electron/audio/__tests__/BrandFontAladin.test.mjs
git commit -m "feat(fonts): add Iago Brand — 4-glyph Aladin subset with OFL + provenance README

The 'Iago' brand word will render in a ~1 kB woff2 subset of Aladin
(Google Fonts, OFL 1.1) containing exactly the glyphs I, a, g, o. The
subset is a Modified Version, so its internal name table is renamed to
'Iago Brand' ('Aladin' is an OFL Reserved Font Name); the CSS family
name matches. Guard test pins assets + README content.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: Declare the 'Iago Brand' @font-face and the Tailwind `font-brand` utility

**Files:**
- Modify: `src/index.css` (insert one `@font-face` after the last Atkinson block, immediately before the `@tailwind base;` line — currently line 54)
- Modify: `tailwind.config.js:53-57` (add `brand` key to `theme.extend.fontFamily`)
- Modify: `vite.config.mts` (exclude `.woff2` from `assetsInlineLimit` inlining — see Global Constraints)
- Test: `electron/audio/__tests__/BrandFontAladin.test.mjs` (extend)

**Interfaces:**
- Consumes: `src/font/aladin/aladin-iago-subset.woff2` from Task 1.
- Produces: CSS family name `'Iago Brand'` and the Tailwind utility class `font-brand` (stack: `["Iago Brand", "Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"]`) — Task 3 applies `font-brand` in `Launcher.tsx`.

- [ ] **Step 1: Extend the guard test with failing declaration checks**

Append to `electron/audio/__tests__/BrandFontAladin.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the test to verify the new tests fail**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs`
Expected: the 2 Task-1 tests PASS; the 3 new tests FAIL (no `'Iago Brand'` in `index.css`, no `brand:` in `tailwind.config.js`, no `assetsInlineLimit` in `vite.config.mts`).

- [ ] **Step 3: Add the @font-face**

In `src/index.css`, insert immediately AFTER the last Atkinson `@font-face` block (the bold-italic one ending around line 52) and BEFORE the `@tailwind base;` line:

```css
/* Iago Brand — the brand wordmark display face: a 4-glyph (I, a, g, o)
   woff2 subset of Aladin (Google Fonts, OFL — see src/font/aladin/OFL.txt
   and src/font/aladin/README.md). The CSS family name is deliberately NOT
   'Aladin': the OFL reserves that name for the unmodified font. Only the
   exact word 'Iago' may use this family — no other characters have glyphs
   (the Tailwind `brand` utility's stack degrades to Atkinson). */
@font-face {
  font-family: 'Iago Brand';
  src: url('./font/aladin/aladin-iago-subset.woff2') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
```

(The comment deliberately avoids the literal token `font-brand`: FontUniversalAtkinson's `walkSources` scans `src/**/*.{ts,tsx,css}` — including `index.css` — and Task 3's exclusivity test counts every line containing that literal; the two Launcher sites must be the ONLY hits.)

- [ ] **Step 4: Add the Tailwind utility**

In `tailwind.config.js`, change the `fontFamily` block (currently lines 53-57):

```js
      fontFamily: {
        sans: ["Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
        brand: ["Iago Brand", "Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
        celeb: ["CelebMF", "sans-serif"],
        "celeb-light": ["CelebMFLight", "sans-serif"]
      },
```

(The `celeb`/`celeb-light` keys are deleted in Task 4, not here — each task stays independently green.)

- [ ] **Step 5: Exclude woff2 from Vite asset inlining**

In `vite.config.mts`, add to the existing `build: { ... }` section (which currently holds `chunkSizeWarningLimit` and `rollupOptions`):

```ts
    // Never inline fonts: Vite's default assetsInlineLimit (4096) would turn
    // the ~1 kB brand subset into a data: URI in the built CSS, and the CSP
    // font-src 'self' (index.html) blocks data: fonts. Returning undefined
    // keeps the default behavior for every other asset.
    assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
```

- [ ] **Step 6: Run all font guards to verify green**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs`
Expected: ALL PASS (the Atkinson "exactly 4 @font-face blocks" test counts only `font-family: 'Atkinson Hyperlegible'` declarations — a different family's block does not trip it; the existing celeb pins are untouched so far).

- [ ] **Step 7: Commit**

```bash
git add src/index.css tailwind.config.js vite.config.mts electron/audio/__tests__/BrandFontAladin.test.mjs
git commit -m "feat(fonts): declare 'Iago Brand' @font-face and Tailwind font-brand stack

Weight 400, woff2, font-display: swap; stack degrades to Atkinson
Hyperlegible for missing glyphs (subset has only I/a/g/o) and load
failures. vite.config.mts excludes woff2 from asset inlining (the ~1 kB
subset is under the 4096-byte default; a data: font is CSP-blocked).
Guard tests pin the declaration, the stack order, and the vite exclusion.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: Brand-word styling — wordmark h1 + CTA "Iago" span, guard tests updated in lockstep

**Files:**
- Modify: `electron/audio/__tests__/FontUniversalAtkinson.test.mjs` (header comment + the two celeb tests → the new policy tests; the two inline-fontFamily sweep tests and the T.font test stay VERBATIM untouched)
- Modify: `electron/audio/__tests__/FontMigrationAtkinson.test.mjs` (final test's wordmark assertion)
- Modify: `src/components/Launcher.tsx:735` (wordmark h1) and `src/components/Launcher.tsx:905` (CTA label span)

**Interfaces:**
- Consumes: Tailwind utility `font-brand` from Task 2.
- Produces: the two permanent brand-word sites — the line containing `>Iago</h1>` and a line containing `>Iago</span>` with `font-brand`, both in `src/components/Launcher.tsx` — which the guard tests pin from here on.

- [ ] **Step 1: Update the guard tests first (they will fail until the source changes)**

In `electron/audio/__tests__/FontUniversalAtkinson.test.mjs`, replace the header comment (the block of `//` lines at the very top, before the imports) with:

```js
// Guards for the app font policy (docs/plans/2026-07-26-aladin-brand-font.md).
// Policy: the 'Iago' brand word renders in 'Iago Brand' (Tailwind font-brand —
// a 4-glyph Aladin woff2 subset) in exactly two places in Launcher.tsx: the
// wordmark h1 and the 'Start Iago' CTA span. CelebMF is deleted; everything
// else inherits the global Atkinson Hyperlegible stack (var(--font-system) /
// Tailwind font-sans).
// Siblings: FontMigrationAtkinson.test.mjs (Atkinson faces, stack order, CSP)
// and BrandFontAladin.test.mjs (brand font assets + declarations).
```

Then replace the first two tests — `test('font-celeb (CelebMF Medium) has zero consumers in src/ — Atkinson everywhere except the wordmark', ...)` and `test('font-celeb-light has exactly one consumer: the Launcher brand wordmark', ...)` — with exactly:

```js
test('font-celeb utilities have zero consumers anywhere in src/ (CelebMF is deleted)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/font-celeb/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: font-celeb utilities no longer exist; the brand word uses font-brand (Iago Brand / Aladin subset)');
});

test('font-brand is reserved for the two brand-word sites in Launcher.tsx (wordmark h1 + CTA Iago span)', () => {
    const hits = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('font-brand')) {
                hits.push({ where: `${path.relative(ROOT, file)}:${i + 1}`, line });
            }
        });
    }
    assert.equal(hits.length, 2,
        `BUG: font-brand must have exactly two consumers (wordmark h1 + CTA Iago span), got: ${hits.map((h) => h.where).join(', ') || 'none'}`);
    for (const h of hits) {
        assert.ok(h.where.startsWith(path.join('src', 'components', 'Launcher.tsx')),
            `BUG: font-brand consumers must be in src/components/Launcher.tsx, got: ${h.where}`);
        assert.ok(!/\b(uppercase|lowercase|capitalize)\b/.test(h.line),
            `BUG: text-transform on a brand-word element requests characters outside the 4-glyph (I/a/g/o) subset — per-character fallback soup: ${h.where}`);
    }
    assert.ok(hits.some((h) => h.line.includes('>Iago</h1>')),
        'BUG: the brand wordmark h1 must use font-brand');
    assert.ok(hits.some((h) => h.line.includes('>Iago</span>')),
        'BUG: the CTA must wrap ONLY the word Iago in a font-brand span (the subset has just I/a/g/o glyphs — applying the family to "Start Iago" would render the a in Start in Aladin while S/t/r fall back)');
});
```

In `electron/audio/__tests__/FontMigrationAtkinson.test.mjs`, inside the final test (`'the two non-brand Iago labels use the standard UI font at a real Atkinson weight (700)'`), keep the two HelpSettings/onboarding assertions VERBATIM and replace only the trailing wordmark block — the comment `// Brand wordmark untouched:` and the FOUR physical lines after it (two `const` lines plus the two-line `assert.ok(...)` call; replacing fewer lines would orphan the assert's second line and break the file) — with:

```js
  // Brand wordmark renders in the brand face (pinned in detail by
  // FontUniversalAtkinson.test.mjs and BrandFontAladin.test.mjs):
  const launcher = read('src/components/Launcher.tsx');
  const wordmark = launcher.split('\n').find((l) => l.includes('>Iago</h1>'));
  assert.ok(wordmark && wordmark.includes('font-brand'),
    'BUG: the Launcher brand wordmark must render in Iago Brand (the Aladin subset)');
```

- [ ] **Step 2: Run the guards to verify they fail for the right reason**

Run: `node --test electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs`
Expected: FAIL — 'font-celeb utilities have zero consumers' reports the offender `src/components/Launcher.tsx:735`; 'font-brand is reserved...' reports `got: none`; the FontMigration wordmark assertion reports the wordmark must render in Iago Brand. Everything else PASSES.

- [ ] **Step 3: Edit the wordmark h1**

In `src/components/Launcher.tsx:735`, change (preserving the existing leading indentation exactly):

```tsx
<h1 className="text-3xl font-celeb-light font-medium text-text-primary tracking-wide drop-shadow-sm">Iago</h1>
```

to:

```tsx
<h1 className="text-3xl font-brand text-text-primary tracking-wide drop-shadow-sm">Iago</h1>
```

Rationale: `font-celeb-light` → `font-brand`; `font-medium` (500) is dropped — Aladin ships a single 400 face and faux-bolding a display face is exactly the artifact we're removing. `text-3xl` + `tracking-wide` are kept as the starting visual footprint; final size/tracking judgment happens in Windows manual QA (Task 6 checklist flags it) since Aladin's metrics differ from CelebMF.

- [ ] **Step 4: Edit the CTA label span**

In `src/components/Launcher.tsx:905` (the `isMeetingActive === false` branch of the CTA — the ONLY CTA label containing "Iago"; the `Meeting ongoing` span at :894 contains no brand word and stays untouched), change:

```tsx
<span className="drop-shadow-[0_1px_1px_rgba(0,0,0,0.1)] text-[20px] leading-none">Start Iago</span>
```

to:

```tsx
<span className="drop-shadow-[0_1px_1px_rgba(0,0,0,0.1)] text-[20px] leading-none">Start <span className="font-brand">Iago</span></span>
```

Only the word "Iago" gets the brand family — "Start " stays Atkinson. The subset contains ONLY I/a/g/o: applying the family to the whole label would render the 'a' in "Start" in Aladin while S/t/r fall back — mixed-glyph soup.

- [ ] **Step 5: Run all font guards to verify green**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs`
Expected: ALL PASS (font-brand: exactly 2 hits, both Launcher.tsx, one `>Iago</h1>` + one `>Iago</span>`, no text-transform; font-celeb: zero consumers in src/).

- [ ] **Step 6: Commit**

```bash
git add src/components/Launcher.tsx electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs
git commit -m "feat(brand): wordmark + Start-Iago CTA render the brand word in Iago Brand

The h1 wordmark swaps font-celeb-light for font-brand (real weight 400 —
faux-bold font-medium dropped). The CTA wraps ONLY the word 'Iago' in a
font-brand span: the subset has just I/a/g/o glyphs, so styling the whole
label would mix families mid-word in 'Start'. Guard tests updated in
lockstep: zero font-celeb consumers; font-brand pinned to exactly these
two sites with a text-transform ban.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Delete CelebMF entirely (@font-face, Tailwind utilities, .otf binaries) with deletion guards

**Files:**
- Modify: `src/index.css:1-21` (delete the two CelebMF `@font-face` blocks; reword the Atkinson comment that references them)
- Modify: `tailwind.config.js` (delete the `celeb` and `celeb-light` keys)
- Delete: `src/font/Masterfont - Celeb MF Light.otf`, `src/font/Masterfont - Celeb MF Medium.otf`
- Modify: `electron/audio/__tests__/FontMigrationAtkinson.test.mjs` (header comment only — it references "the CelebMF .otf files")
- Test: `electron/audio/__tests__/BrandFontAladin.test.mjs` (extend)

**Interfaces:**
- Consumes: nothing new — Tasks 2-3 already made CelebMF unreferenced (zero `font-celeb` consumers in `src/`).
- Produces: a repo with zero live CelebMF/Masterfont references; the deletion guard test that keeps it that way.

- [ ] **Step 1: Extend the guard test with failing deletion checks**

Append to `electron/audio/__tests__/BrandFontAladin.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs`
Expected: the new test FAILS on the first assertion (index.css still declares CelebMF); all earlier tests PASS.

- [ ] **Step 3: Delete the CelebMF declarations and reword the stale comment**

In `src/index.css`, delete lines 1-15 entirely (both blocks plus the blank line between them):

```css
@font-face {
  font-family: 'CelebMF';
  src: url('./font/Masterfont - Celeb MF Medium.otf') format('opentype');
  font-weight: 500;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: 'CelebMFLight';
  src: url('./font/Masterfont - Celeb MF Light.otf') format('opentype');
  font-weight: 300;
  font-style: normal;
  font-display: swap;
}
```

Then reword the Atkinson comment (previously lines 17-21, which says "Bundled by Vite like the CelebMF .otf files above") to:

```css
/* Atkinson Hyperlegible — the app UI font (self-hosted, OFL; see
   src/font/atkinson-hyperlegible/OFL.txt). Chosen for character
   disambiguation: 'Iago' must not read as 'lago'. Self-hosted and
   bundled by Vite — no remote font origin (CSP: font-src 'self'). */
```

- [ ] **Step 4: Delete the Tailwind utilities and the binaries; de-celeb the FontMigration header comment**

In `tailwind.config.js`, change the `fontFamily` block to exactly:

```js
      fontFamily: {
        sans: ["Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"],
        brand: ["Iago Brand", "Atkinson Hyperlegible", "-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "sans-serif"]
      },
```

Delete the binaries:

```bash
git rm "src/font/Masterfont - Celeb MF Light.otf" "src/font/Masterfont - Celeb MF Medium.otf"
```

In `electron/audio/__tests__/FontMigrationAtkinson.test.mjs`, replace the header comment (the `//` block at the very top, which says "bundled by Vite exactly like the CelebMF .otf files") with:

```js
// Structural guards for the Inter -> Atkinson Hyperlegible migration.
// Atkinson is self-hosted (OFL) and bundled by Vite; the UI font must
// load with no remote origin (no Google Fonts link, no Inter references,
// CSP tightened).
```

- [ ] **Step 5: Run all font guards and the lingering-reference acceptance greps**

```bash
node --test electron/audio/__tests__/BrandFontAladin.test.mjs electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs
grep -rniE 'celebmf|masterfont|font-celeb' src tailwind.config.js index.html package.json ; echo "src-scope exit=$?"
grep -rniE 'celebmf|masterfont|font-celeb' electron | grep -vE 'audio/__tests__/(FontUniversalAtkinson|BrandFontAladin)\.test\.mjs' ; echo "electron-scope exit=$?"
```

Expected: all tests PASS; both greps print NO match lines and `exit=1` (no matches). The pattern is deliberately `celebmf|masterfont|font-celeb`, NOT bare `celeb`: unrelated English words match bare `celeb` — `electron/llm/prompts.ts:810` "over-celebrate" and `electron/services/__tests__/TranscriptAwareIntentRouting.test.mjs:107` "celebrate" are pre-existing and stay. The only permitted survivors of the banned tokens in live code are the two guard-test files that enforce the ban (`FontUniversalAtkinson.test.mjs` and `BrandFontAladin.test.mjs` — the enforcement mechanism must name the banned tokens), hence the `grep -vE`. Historical `docs/plans/` files and `.trycycle-artifacts/` build logs are exempt (leave those).

- [ ] **Step 6: Commit**

```bash
git add src/index.css tailwind.config.js electron/audio/__tests__/BrandFontAladin.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs
git commit -m "refactor(fonts): delete CelebMF entirely — font-face, tailwind utilities, otf binaries

The brand word now renders in Iago Brand (Aladin subset); CelebMF has zero
consumers. Removes both @font-face blocks, the celeb/celeb-light Tailwind
keys, and both unlicensed Masterfont .otf files (~90 kB). Deletion guard
test keeps css/config/binaries celeb-free.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: Build verification + suite regression protocol

**Files:**
- Create: none (verification only — no repo changes, no commit)

**Interfaces:**
- Consumes: everything from Tasks 1-4; the baseline files `/tmp/test-baseline-failures.txt` + `/tmp/test-baseline-count.txt` from Task 1 Step 0 (if missing — e.g. machine rebooted, /tmp cleared — re-run Task 1 Step 0's baseline capture BEFORE the sweep; a baseline captured after the changes is still valid because the protocol diffs failing NAMES, and the font guards passing is asserted directly in Step 2 below).
- Produces: evidence that Vite emits the subset woff2, that no CelebMF asset ships, and that no test regressions were introduced.

- [ ] **Step 1: Production build — verify the aladin woff2 is emitted and Masterfont is gone**

```bash
cd /home/dan/code/iago/.worktrees/aladin-brand-font
npm run build > /tmp/aladin-build.log 2>&1; echo "build exit=$?"
grep -i 'aladin' /tmp/aladin-build.log
grep -icE 'celeb|masterfont' /tmp/aladin-build.log
ls dist/assets | grep -i aladin
ls dist/assets | grep -ic masterfont
cat dist/assets/*.css | grep -cE 'data:font/|data:application/font'
```

Expected: `build exit=0`; the build log lists `dist/assets/aladin-iago-subset-<hash>.woff2` at ~1 kB (emitted as a real file because Task 2's `assetsInlineLimit` exclusion opts `.woff2` out of inlining — without it Vite's 4096-byte default would inline the subset as a `data:` URI that CSP `font-src 'self'` blocks; the Atkinson woff2s clear the limit on size alone); the celeb/masterfont grep prints `0`; `ls dist/assets` shows one `aladin-iago-subset-*.woff2` and zero Masterfont files; the final `data:` font grep prints `0` (no inlined fonts in built CSS).

- [ ] **Step 2: Fast font-guard pass (fresh, full output)**

Run: `node --test electron/audio/__tests__/BrandFontAladin.test.mjs electron/audio/__tests__/FontUniversalAtkinson.test.mjs electron/audio/__tests__/FontMigrationAtkinson.test.mjs`
Expected: ALL PASS.

- [ ] **Step 3: Run the SUITE REGRESSION PROTOCOL** (Global Constraints — the exact command block)

Expected: `comm -13` output empty (no NEW failing names vs baseline; if non-empty, apply the mandated single re-run rule); `# tests` count not materially below `/tmp/test-baseline-count.txt`; the excluded `IntelligenceEngineScreenContext.test.mjs` passes alone.

- [ ] **Step 4: No commit** — this task changes nothing in the repo. If any step FAILS, fix within the task that owns the broken artifact and re-run this task from Step 1.

---

### Task 6: Windows manual QA checklist

**Files:**
- Create: `docs/plans/verification/2026-07-26-aladin-brand-font-manual-checklist.md`

**Interfaces:**
- Consumes: the shipped behavior from Tasks 1-4.
- Produces: the manual QA checklist the user runs on the Windows build (this repo's established post-plan verification artifact; format matches `docs/plans/verification/2026-07-26-atkinson-font-followups-manual-checklist.md`).

- [ ] **Step 1: Write the checklist**

Create `docs/plans/verification/2026-07-26-aladin-brand-font-manual-checklist.md` with exactly:

```markdown
# Aladin Brand Font — Manual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset `%TEMP%\iago-build` → `npm run dist` → install). First run `npm run test:fixture-smoke` in the Windows checkout (audio→STT→mode pipeline, ~2-4 min; re-check `build/Release` native binaries per AGENTS.md if it fails). Where marked ×2, check dark and light themes (Settings → theme).

- [ ] Launcher wordmark "Iago" (hero h1) ×2: renders in Aladin — a distinctive rounded display face, clearly DIFFERENT from the body text and from the old CelebMF Light; all four letters in the same face (no mid-word family switch — a mixed face means the subset glyphs failed)
- [ ] Launcher header layout ×2: the wordmark's visual footprint is comparable to before (Aladin's metrics differ from CelebMF and faux-bolding was dropped to real weight 400) — flag if it reads too small/large or tracking looks off; size/tracking utilities on the h1 are the tuning knobs
- [ ] Launcher "Start Iago" CTA: "Start " renders in Atkinson Hyperlegible and ONLY the word "Iago" renders in Aladin — compare the two a's ("Start" vs "Iago": they must look clearly different); "Meeting ongoing" state (during an active meeting) is plain Atkinson, no brand styling
- [ ] Brand font degrades gracefully: in the installed app open DevTools on the launcher (if available in this build; otherwise verify in the Windows checkout via `npm start`), inspect the wordmark h1 → computed font-family must be "Iago Brand", Atkinson Hyperlegible, ... — then in the Network tab block/simulate a failed `aladin-iago-subset` request and reload: the wordmark must render in Atkinson (readable, no tofu boxes)
- [ ] Non-brand "Iago" mentions unchanged: Help → About/Getting Started body text and onboarding copy render "Iago" in the UI font (Atkinson), NOT in Aladin

> Known limits / deliberate behavior: the brand face has glyphs for EXACTLY the four characters I, a, g, o — any other character styled font-brand falls back to Atkinson by design (that is why only the exact word "Iago" is ever wrapped). The subset's internal name table says "Iago Brand" — the OFL reserves "Aladin" for the unmodified font, so the Modified Version is renamed inside the file too; the original Aladin copyright line (nameID 0) and OFL.txt ship alongside, so inspectors showing an "Iago Brand" family with an Aladin/Sudtipos copyright are expected. Wordmark weight is a real 400 (faux-bold font-medium was removed) — a slightly lighter header than the old CelebMF+font-medium composite is expected; flag only if it breaks the layout.
```

- [ ] **Step 2: Verify the file matches the established checklist format**

Run: `head -3 docs/plans/verification/2026-07-26-aladin-brand-font-manual-checklist.md`
Expected: the H1 `# Aladin Brand Font — Manual Checklist (Windows build)` followed by a blank line and the build preamble paragraph (same shape as `2026-07-26-atkinson-font-followups-manual-checklist.md`).

- [ ] **Step 3: Commit**

```bash
git add docs/plans/verification/2026-07-26-aladin-brand-font-manual-checklist.md
git commit -m "test(qa): manual Windows checklist for the Aladin brand font

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```
