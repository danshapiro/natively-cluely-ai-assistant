# Window Bounds Persistence Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** The Iago launcher window durably remembers its position and size across restarts, crashes, and reinstalls — restoring to its last-known bounds instead of the default centered-top placement — unless the saved bounds are (almost) entirely off-screen, in which case it resets to the default.

**Architecture:** A single new self-contained module `electron/services/WindowBoundsStore.ts` (modeled on the house `ThemeManager` pattern: singleton, JSON in `userData`, atomic tmp+rename writes, never throws) plus a pure off-screen-guard function `isBoundsUsable()`, wired into the existing seams in `electron/WindowHelper.ts`: restore in `createWindow()`, debounced save in the existing launcher `move`/`resize` listeners, flush on `close`/`closed`/`before-quit`, and an off-screen-guarded re-center in `centerAndShowWindow()`.

**Tech Stack:** Electron 33 main process (TypeScript, CommonJS, `noImplicitAny` but not full `strict`), Node built-in `node --test` with `.mjs` behavioral tests that import compiled output from `dist-electron/`.

## Global Constraints

- **WSL edit-only environment:** never run `npm start`, `npm run dist`, or the packaged app here. Allowed verification commands (all verified WSL-runnable): `npm run typecheck:electron`, `npm run build:electron`, `node --test <file>`, `npm test`, `npm run test:services`. Real runtime behavior is verified on Windows after merge via the manual checklist (Task 5).
- **The `npm test` baseline is NOT green in this worktree** (verified 2026-08-10 by direct execution, twice, deterministic: `tests 3125, pass 2767, fail 319`; typecheck IS clean). Causes: worktree env gaps (missing Electron binary under `node_modules/electron`; untracked `premium/` overlay not propagated) plus tests genuinely red on `main` (stale `IDENTITY GUARD` prompt assertions — string removed by commit 73c6e13 — and one missing benchmark file). Task 0 repairs the env and records the residual failing-file baseline at `/home/dan/code/iago/.worktrees/.the-usual-logs/window-bounds-persistence/test-baseline-failing-files.txt`. **Every `npm test` gate in this plan therefore means: the failing-file set is a subset of that recorded baseline (no NEW failures), and all new `WindowBounds*` tests pass outright.** Evidence: `.the-usual-logs/window-bounds-persistence/reports/validator-A9-baseline.md`.
- **There is no lint script and no ESLint config in this repo.** The type checker is the lint gate. Do not invent a lint step.
- **Tests are `.mjs` files that import COMPILED output** from `dist-electron/electron/...`. Always run `npm run build:electron` before `node --test`. New test files MUST live in `electron/services/__tests__/` — `npm test`'s globs do not cover `electron/utils/__tests__/` or `electron/__tests__/`.
- **Do NOT use `electron-store`** (it is a declared but completely unused dependency) and do NOT route anything through `DatabaseManager`/SQLite. Follow the hand-rolled-JSON singleton pattern of `electron/ThemeManager.ts`: path computed in the constructor via `path.join(app.getPath('userData'), '<name>.json')` (never at module scope), synchronous `fs`, atomic write via `.tmp` + `renameSync`, validate on read, `console.error('[ModuleName] ...')` and fall back to defaults on any error, never throw.
- **Storage file:** `window-bounds.json` under `userData`. `userData` is `%APPDATA%\Iago` on Windows (rebound in `electron/appIdentity.ts`) and survives uninstall/reinstall because NSIS config has `deleteAppDataOnUninstall: false` (`package.json`, `build.nsis` block). No extra configuration is needed for reinstall survival.
- **Overlay window behavior must remain unchanged.** The overlay's centered-top placement and per-meeting reset (`resetOverlayPosition()`) are intentional, documented product decisions (`electron/WindowHelper.ts:382-387`, `:634-639`). This feature persists the LAUNCHER window only. See "Scope: window inventory" below.
- **All window coordinates in Electron are DIPs (device-independent pixels)** on Windows — `getBounds()`, `setBounds()`, constructor `x/y/width/height`, and `display.workArea` are all in the same DIP space. Never multiply or divide saved bounds by `scaleFactor`; store and compare raw `getBounds()` values against `workArea` values. (Verified against Electron 33.4.11 source: one DIP space — correct. BUT cross-DPI *placement* is known-buggy in Electron 33: windows are created at (0,0) on the primary display and repositioned via a double-`SetPosition` workaround (electron#10862), `setBounds` can apply a wrongly-scaled size across DPI boundaries (electron#51645), and `setBounds(getBounds())` is not idempotent cross-DPI (electron#27054). The defense is NOT scale math — it is the startup persistence suppression in Task 4, which guarantees a lossy startup round-trip can never overwrite the user's saved bounds, making any mixed-DPI placement error non-compounding: worst case is a small one-session offset, checked by the manual checklist's Mixed DPI item.)
- **Startup display-topology race — accepted, documented decision:** the off-screen guard runs ONCE, synchronously, in `createWindow()`. Windows can report transient wrong topologies at that moment (RDP reconnect / dock / login — electron#47016), which would spuriously reset placement FOR THAT SESSION ONLY. This is failure-soft by design: a rejected restore never writes to `window-bounds.json` (startup writes are suppressed until the window is shown — Task 4), so the saved bounds survive and the next normal launch restores them. A VS Code-style `display-added` grace-period re-apply was considered and deliberately deferred (adds lifecycle machinery unverifiable in WSL); Signal ships the same single-shot accept. Related accepted annoyances: OS-forced moves on topology change persist like user moves, and Windows 11's "Remember window locations based on monitor connection" setting can independently reposition windows.
- **Debounce interval for disk writes: 500 ms** (constant `SAVE_DEBOUNCE_MS` in `WindowBoundsStore`). The debounced write (not a quit hook) is the primary durability mechanism, because `app.exit(0)` at `electron/main.ts:1636/:1685/:7780` bypasses `before-quit` entirely.
- Branch: `window-bounds-persistence` (the current worktree branch). Small, focused, conventional-style commits, one per plan task step that says "Commit".
- Repo root for all commands in this plan: the worktree at `/home/dan/code/iago/.worktrees/window-bounds-persistence`. Run all commands from there (or use `git -C` / `npm --prefix`).

## Scope: window inventory (why the launcher, and only the launcher)

The app creates five `BrowserWindow`s:

| Window | Where created | Persist? |
|---|---|---|
| **Launcher** (normal 1200×800 resizable app window) | `electron/WindowHelper.ts:358` | **YES — this plan** |
| Overlay (Cluely-style always-on-top meeting HUD) | `electron/WindowHelper.ts:426` | NO — intentional anti-persistence: constructor comment at `WindowHelper.ts:382-387` says explicit centered x/y is "the only reliable guard against OS-level position persistence", and `resetOverlayPosition()` (`WindowHelper.ts:634-639`) is deliberately called at every meeting start (`main.ts:5874-5887`). Persisting it would reverse two documented product decisions and is NOT the same low-risk pattern. Task 3 documents this interaction in a code comment. |
| Settings popup | `electron/SettingsWindowHelper.ts:207` | NO — position always derived from parent window bounds |
| Model selector popup | `electron/ModelSelectorWindowHelper.ts:162` | NO — same, derived |
| Screenshot cropper | `electron/CropperWindowHelper.ts:436` | NO — spans all displays, geometry fully derived |

The "center top of the monitor" the user sees on every launch is the launcher's explicit placement math at `electron/WindowHelper.ts:273-284` (`x` = horizontal center of `screen.getPrimaryDisplay().workArea`, `y` = 5% of work-area height from the top). There is no `center()` call on the startup path; the only `center()` in the codebase is in `centerAndShowWindow()` (`WindowHelper.ts:799-811`) — Task 5 guards it. Verified caller inventory (exhaustive git grep): five live routes — tray "Show Iago" (`main.ts:7163`), tray double-click (`main.ts:7128`), the `second-instance` handler (`main.ts:7790`), and two calendar-notification flows (`main.ts:8259`, `:8268`) — plus one registered-but-unreachable IPC handler (`center-and-show-window`, `ipcHandlers.ts:2129-2131`: zero senders exist; `contextIsolation: true` blocks unexposed channels).

**How every reposition path funnels into persistence:** the launcher already has `move`/`resize` listeners (`WindowHelper.ts:518-532`). Any way the window moves — OS-native dragging via `-webkit-app-region` (the frameless launcher's drag region, `src/index.css:1430-1466`), the `move-window-left/right/up/down` IPC keybinds (`ipcHandlers.ts:2112-2127` → `moveActiveWindow()` → `setPosition()`), `center()`, or programmatic `setBounds()` — fires the `move`/`resize` events. Hooking those two listeners (Task 4) therefore covers requirement 6 (frameless drag + custom positioning IPC) with no per-path work. (Verified against Electron 33.4.11 source: all of these paths emit the events; note `move` fires on position change and `resize` only on size change — BOTH listeners are required, they are not redundant.) Note `moveActiveWindow` is unclamped and can walk the window off-screen; that is acceptable because the off-screen guard (Task 1/3) resets to default at next launch.

## File Structure

- **Create** `electron/services/WindowBoundsStore.ts` — the whole feature's persistence brick: types, pure `isBoundsUsable()` guard, and the `WindowBoundsStore` singleton (load/validate/debounced-save/flush). One file, matching the `ThemeManager.ts` "whole pattern in one file" style.
- **Create** `electron/services/__tests__/WindowBoundsUsable.test.mjs` — pure-function tests for the off-screen guard.
- **Create** `electron/services/__tests__/WindowBoundsPersistence.test.mjs` — behavioral tests: cold-restart round-trip, debounce, flush, corruption, write-failure.
- **Modify** `electron/WindowHelper.ts` — restore in `createWindow()` (~lines 270-363), save in the launcher `move`/`resize`/`maximize`/`unmaximize` listeners (~lines 518-552), flush in `close`/`closed` handlers, off-screen-guarded re-center in `centerAndShowWindow()` (~lines 799-811).
- **Modify** `electron/main.ts` — one import + one `flush()` call at the top of the `before-quit` handler (~line 8312), plus a comment rewrite in the `second-instance` handler (Task 5).
- **Create** `docs/plans/verification/2026-08-10-window-bounds-persistence-manual-checklist.md` — Windows manual verification checklist (repo convention; runtime behavior cannot be verified in WSL).

New `.ts` files under `electron/` are auto-included by `electron/tsconfig.json`'s `**/*.ts` glob and by the esbuild entry-point glob — no manifest edits needed.

---

### Task 0: Repair the worktree test environment + record the `npm test` baseline

**Files:** none committed — environment-only task. The baseline list lands in the logs dir, not the repo.

**Why:** validation (2026-08-10, `.the-usual-logs/window-bounds-persistence/reports/validator-A9-baseline.md`) found `npm test` fails **319/3125 deterministically** in this worktree (typecheck is clean). Buckets: (A) the worktree's `node_modules/electron` is missing `dist/` + `path.txt` (git worktrees don't carry the downloaded binary) — ~54 file-load failures; (B) the untracked `premium/` overlay was not propagated by `git worktree add` — ~20 ERR_MODULE_NOT_FOUND; (C) genuinely red on `main` too: stale `IDENTITY GUARD` prompt assertions (string removed by commit 73c6e13) plus one missing benchmark file — these stay red and are OUT OF SCOPE for this feature. This task repairs A/B and records the residual baseline that every later task's `npm test` gate compares against.

- [ ] **Step 1: Restore the Electron binary in the worktree**

```bash
cd /home/dan/code/iago/.worktrees/window-bounds-persistence && node node_modules/electron/install.js
```

If that fails (e.g. offline), copy from the main checkout instead:

```bash
cp -r /home/dan/code/iago/node_modules/electron/dist /home/dan/code/iago/.worktrees/window-bounds-persistence/node_modules/electron/dist
cp /home/dan/code/iago/node_modules/electron/path.txt /home/dan/code/iago/.worktrees/window-bounds-persistence/node_modules/electron/path.txt
```

Verify: `ls node_modules/electron/dist >/dev/null && cat node_modules/electron/path.txt` succeeds.

- [ ] **Step 2: Restore the untracked premium overlay**

The worktree ALREADY contains `premium/` as an **empty directory** (git records `premium` as a submodule entry, so the worktree has the mount point but none of the hand-populated contents; the copy will not dirty `git status`). A plain `cp -r SRC DEST` against an existing destination directory nests the source INTO it (`premium/premium/{electron,src}`), and `scripts/build-electron.js:34-37` — which only compiles premium sources `if (fs.existsSync(path.resolve(rootDir, 'premium/electron')))` — would then silently skip them, leaving the ~20 bucket-B failures in place. Use `-T` so the copy treats the destination as the target itself, immune to whether it already exists:

```bash
cp -rT /home/dan/code/iago/premium /home/dan/code/iago/.worktrees/window-bounds-persistence/premium
```

Verify (must list TypeScript sources, NOT a nested `premium/` directory):

```bash
ls /home/dan/code/iago/.worktrees/window-bounds-persistence/premium/electron
```

- [ ] **Step 3: Rebuild and run the full suite**

```bash
npm run build:electron && npm test 2>&1 | tee /home/dan/code/iago/.worktrees/.the-usual-logs/window-bounds-persistence/task0-npmtest.log
```

Expected: the failure count drops from 319 to roughly the bucket-C/D residue (the stale prompt-assertion files, `AnswerQualityJudge2026_06_08`, and `LicenseVerifyPolicy` if its source is absent even in the main checkout). Zero failures is NOT expected.

- [ ] **Step 4: Record the baseline failing-file list**

Extract the failing top-level test files from the log (one path per line, sorted, unique) and save to:

```
/home/dan/code/iago/.worktrees/.the-usual-logs/window-bounds-persistence/test-baseline-failing-files.txt
```

(Pre-repair reference sets: `reports/a9-failing-files-run1.txt` / `-run2.txt` — 70 files, identical across runs.) Re-run `npm test` once and confirm the failing set is identical (the baseline is deterministic; the suite takes ~30 s). **Every later task's `npm test` gate means: the failing-file set is a subset of this baseline, and all new `WindowBounds*` tests pass.**

No commit — nothing tracked changed.

---

### Task 1: Pure off-screen guard — `isBoundsUsable()`

**Files:**
- Create: `electron/services/WindowBoundsStore.ts` (types + pure function only in this task)
- Test: `electron/services/__tests__/WindowBoundsUsable.test.mjs`

**Interfaces:**
- Consumes: nothing (pure module, no imports).
- Produces (later tasks rely on these exact names):
  - `export interface RectangleLike { x: number; y: number; width: number; height: number }`
  - `export interface PersistedLauncherState extends RectangleLike { isMaximized: boolean }`
  - `export function isBoundsUsable(bounds: RectangleLike, workAreas: RectangleLike[]): boolean`

**Semantics being implemented:** saved bounds are "usable" iff on at least one currently-connected display's work area, a sliver of the window at least 100 px wide × 40 px tall is visible AND the window's top edge (the frameless drag region) lies within that work area vertically, so the user can still grab the window. A window on a secondary monitor (including negative coordinates for monitors left of/above the primary) is fully usable — that is the primary use case, not a reset condition. A window on a now-disconnected monitor, or hanging almost entirely off an edge, is not usable.

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/WindowBoundsUsable.test.mjs` with exactly:

```js
/**
 * Pure-function tests for the window-bounds off-screen guard.
 * Imports the COMPILED module from dist-electron; run `npm run build:electron` first.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import Module from 'node:module';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const COMPILED = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../dist-electron/electron/services/WindowBoundsStore.js',
);

// Minimal electron stub so loading the compiled module never touches the real
// `electron` package (whose export under plain node is a binary-path string).
// Needed because Task 2 adds `import { app } from 'electron'` to this module.
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') {
    return { app: { getPath: () => os.tmpdir() } };
  }
  return origLoad.apply(this, arguments);
};
test.after(() => {
  Module._load = origLoad;
});

const { isBoundsUsable } = require(COMPILED);

// 1080p primary minus a taskbar.
const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 };
// A monitor positioned to the LEFT of the primary => negative coordinates.
const LEFT_MONITOR = { x: -2560, y: -200, width: 2560, height: 1400 };

describe('isBoundsUsable', () => {
  test('bounds fully inside the primary work area are usable', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: 52, width: 1200, height: 800 }, [PRIMARY]),
      true,
    );
  });

  test('bounds on a secondary monitor with negative coordinates are usable', () => {
    assert.equal(
      isBoundsUsable({ x: -2000, y: 100, width: 1200, height: 800 }, [PRIMARY, LEFT_MONITOR]),
      true,
    );
  });

  test('bounds on a disconnected monitor are NOT usable', () => {
    // Saved while on LEFT_MONITOR, but only PRIMARY is connected now.
    assert.equal(
      isBoundsUsable({ x: -2000, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('bounds almost entirely off the right edge are NOT usable', () => {
    // Only a 50px sliver visible (< 100px minimum).
    assert.equal(
      isBoundsUsable({ x: 1870, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('a sliver of at least 100x40 with a reachable top edge IS usable', () => {
    // 150px visible on the right edge, top edge on-screen: recoverable by dragging.
    assert.equal(
      isBoundsUsable({ x: 1770, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      true,
    );
  });

  test('top edge above every work area is NOT usable (drag region unreachable)', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: -500, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('top edge below the bottom of the work area is NOT usable', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: 1030, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('non-finite or degenerate values are NOT usable', () => {
    assert.equal(isBoundsUsable({ x: NaN, y: 0, width: 1200, height: 800 }, [PRIMARY]), false);
    assert.equal(isBoundsUsable({ x: 0, y: 0, width: 0, height: 0 }, [PRIMARY]), false);
  });

  test('empty display list is never usable', () => {
    assert.equal(isBoundsUsable({ x: 360, y: 52, width: 1200, height: 800 }, []), false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
npm run build:electron && node --test electron/services/__tests__/WindowBoundsUsable.test.mjs
```

Expected: FAIL — `Cannot find module '.../dist-electron/electron/services/WindowBoundsStore.js'` (the module does not exist yet).

- [ ] **Step 3: Write minimal implementation**

Create `electron/services/WindowBoundsStore.ts` with exactly:

```ts
/**
 * WindowBoundsStore -- durable persistence for the LAUNCHER window's bounds.
 *
 * Scope note: the overlay window is deliberately EXCLUDED from persistence.
 * Its centered placement per meeting is intentional product behavior
 * (see WindowHelper.ts overlay constructor comment and resetOverlayPosition()).
 */

/** Minimum sliver of the window that must remain visible on some display
 *  for saved bounds to be considered restorable. */
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 40;

export interface RectangleLike {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface PersistedLauncherState extends RectangleLike {
    isMaximized: boolean;
}

/**
 * Off-screen guard. Saved bounds are usable iff, on at least one connected
 * display's work area, a sliver of the window at least
 * MIN_VISIBLE_WIDTH x MIN_VISIBLE_HEIGHT is visible AND the window's top
 * edge (the frameless drag region) is within that work area vertically, so
 * the user can still grab the window. All coordinates are Electron DIPs.
 *
 * A window fully on a secondary monitor (including negative coordinates) is
 * usable -- that is the primary use case, never a reset condition.
 */
export function isBoundsUsable(bounds: RectangleLike, workAreas: RectangleLike[]): boolean {
    if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height)
    ) {
        return false;
    }
    if (bounds.width < MIN_VISIBLE_WIDTH || bounds.height < MIN_VISIBLE_HEIGHT) {
        return false;
    }
    return workAreas.some((wa) => {
        const visibleWidth =
            Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x);
        const visibleHeight =
            Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y);
        if (visibleWidth < MIN_VISIBLE_WIDTH || visibleHeight < MIN_VISIBLE_HEIGHT) {
            return false;
        }
        // The top strip of the window is the frameless drag region -- it must
        // be reachable on this display or the user cannot recover the window.
        return bounds.y >= wa.y && bounds.y <= wa.y + wa.height - MIN_VISIBLE_HEIGHT;
    });
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
npm run build:electron && node --test electron/services/__tests__/WindowBoundsUsable.test.mjs
```

Expected: PASS — `# tests 9  # pass 9  # fail 0`.

- [ ] **Step 5: Typecheck**

```bash
npm run typecheck:electron
```

Expected: exits 0, no errors.

- [ ] **Step 6: Commit**

```bash
git add electron/services/WindowBoundsStore.ts electron/services/__tests__/WindowBoundsUsable.test.mjs
git commit -m "feat(window): add isBoundsUsable off-screen guard for saved window bounds"
```

---

### Task 2: `WindowBoundsStore` singleton — durable load/save with debounce

**Files:**
- Modify: `electron/services/WindowBoundsStore.ts` (append the class; keep Task 1 content unchanged)
- Test: `electron/services/__tests__/WindowBoundsPersistence.test.mjs`

**Interfaces:**
- Consumes: `PersistedLauncherState` from Task 1 (same file).
- Produces (later tasks rely on these exact names):
  - `export class WindowBoundsStore` with:
    - `static getInstance(): WindowBoundsStore`
    - `getLauncherState(): PersistedLauncherState | null` — validated state loaded from disk (or set by the last save this session)
    - `scheduleSave(state: PersistedLauncherState): void` — debounced 500 ms; repeated calls collapse, last value wins
    - `flush(): void` — write any pending state to disk NOW (synchronous); no-op if nothing pending; never throws
- Storage format on disk (`<userData>/window-bounds.json`):

```json
{
  "launcher": { "x": -1800, "y": 240, "width": 1000, "height": 700, "isMaximized": false }
}
```

(The `launcher` envelope leaves room for future keys without migration.)

- [ ] **Step 1: Write the failing test**

Create `electron/services/__tests__/WindowBoundsPersistence.test.mjs` with exactly:

```js
/**
 * Behavioral persistence tests for WindowBoundsStore.
 * Pattern copied from CredentialPersistenceBehavior.test.mjs: mock `electron`
 * via Module._load, point userData at a temp dir, simulate cold restarts by
 * clearing the require cache and resetting the singleton.
 * Imports COMPILED output from dist-electron; run `npm run build:electron` first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const COMPILED = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../dist-electron/electron/services/WindowBoundsStore.js',
);

let CURRENT = null;
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') {
    if (!CURRENT) throw new Error('no electron env active');
    return CURRENT.fakeElectron;
  }
  return origLoad.apply(this, arguments);
};
test.after(() => {
  Module._load = origLoad;
});

function makeEnv() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'window-bounds-'));
  const fakeElectron = {
    app: { getPath: () => userData, isPackaged: false },
  };
  return { fakeElectron, userData };
}

// Simulates a cold app start: reload the compiled module and reset the singleton.
function freshStore(env) {
  CURRENT = env;
  delete require.cache[require.resolve(COMPILED)];
  const mod = require(COMPILED);
  if (mod.WindowBoundsStore.instance) mod.WindowBoundsStore.instance = undefined;
  return mod.WindowBoundsStore.getInstance();
}

const STATE = { x: -1800, y: 240, width: 1000, height: 700, isMaximized: false };

test('saved launcher state survives a cold restart', () => {
  const env = makeEnv();
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null); // nothing saved yet
  store.scheduleSave(STATE);
  store.flush();
  const restarted = freshStore(env);
  assert.deepEqual(restarted.getLauncherState(), STATE);
});

test('isMaximized round-trips', () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave({ ...STATE, isMaximized: true });
  store.flush();
  const restarted = freshStore(env);
  assert.equal(restarted.getLauncherState().isMaximized, true);
});

test('debounced saves collapse to a single write with the last value', async () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave({ ...STATE, x: 1 });
  store.scheduleSave({ ...STATE, x: 2 });
  store.scheduleSave(STATE);
  const file = path.join(env.userData, 'window-bounds.json');
  assert.equal(fs.existsSync(file), false); // debounce window (500ms) still open
  await delay(700);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).launcher, STATE);
});

test('flush() writes pending state immediately', () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave(STATE);
  store.flush();
  const file = path.join(env.userData, 'window-bounds.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).launcher, STATE);
});

test('corrupt JSON on disk is ignored without throwing', () => {
  const env = makeEnv();
  fs.writeFileSync(path.join(env.userData, 'window-bounds.json'), '{not json!!!');
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null);
});

test('well-formed JSON with invalid fields is ignored', () => {
  const env = makeEnv();
  fs.writeFileSync(
    path.join(env.userData, 'window-bounds.json'),
    JSON.stringify({ launcher: { x: 'nope', y: 0, width: -5, height: 700, isMaximized: false } }),
  );
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null);
});

test('a failed disk write does not throw and keeps in-memory state', () => {
  const env = makeEnv();
  const store = freshStore(env);
  fs.chmodSync(env.userData, 0o500); // read-only dir -> writeFileSync fails
  try {
    store.scheduleSave(STATE);
    store.flush(); // must not throw
    assert.deepEqual(store.getLauncherState(), STATE);
  } finally {
    fs.chmodSync(env.userData, 0o700);
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
npm run build:electron && node --test electron/services/__tests__/WindowBoundsPersistence.test.mjs
```

Expected: FAIL — `TypeError: ... mod.WindowBoundsStore is undefined` (or similar) because the class does not exist yet. (The Task 1 pure-function tests still pass.)

- [ ] **Step 3: Write minimal implementation**

In `electron/services/WindowBoundsStore.ts`, add these imports immediately after the file's opening doc comment (before the `MIN_VISIBLE_WIDTH` constant):

```ts
import { app } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
```

Then append the class at the end of the file:

```ts
export class WindowBoundsStore {
    private static instance: WindowBoundsStore | undefined;
    private static readonly SAVE_DEBOUNCE_MS = 500;

    private configPath: string;
    private state: PersistedLauncherState | null = null;
    private pending: PersistedLauncherState | null = null;
    private saveTimer: ReturnType<typeof setTimeout> | null = null;

    private constructor() {
        // Computed in the constructor (NOT module scope) so tests can inject a
        // temp userData and so appIdentity.ts has already rebound the path.
        this.configPath = path.join(app.getPath('userData'), 'window-bounds.json');
        this.load();
    }

    public static getInstance(): WindowBoundsStore {
        if (!WindowBoundsStore.instance) {
            WindowBoundsStore.instance = new WindowBoundsStore();
        }
        return WindowBoundsStore.instance;
    }

    /** Last-known launcher state (validated on load), or null if none. */
    public getLauncherState(): PersistedLauncherState | null {
        return this.state;
    }

    /**
     * Debounced save. Called from move/resize listeners which fire at drag
     * frequency -- collapses bursts into one disk write, last value wins.
     */
    public scheduleSave(state: PersistedLauncherState): void {
        this.pending = { ...state };
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => this.flush(), WindowBoundsStore.SAVE_DEBOUNCE_MS);
    }

    /**
     * Write any pending state NOW (synchronous -- safe in before-quit, which
     * has no async continuation). No-op when nothing is pending. Never throws.
     */
    public flush(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (!this.pending) {
            return;
        }
        this.state = this.pending;
        this.pending = null;
        try {
            const tmpPath = this.configPath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify({ launcher: this.state }, null, 2));
            fs.renameSync(tmpPath, this.configPath);
        } catch (error) {
            console.error('[WindowBoundsStore] Failed to save window bounds:', error);
        }
    }

    private load(): void {
        try {
            if (!fs.existsSync(this.configPath)) {
                return;
            }
            const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as {
                launcher?: Partial<PersistedLauncherState>;
            } | null;
            const l = raw?.launcher;
            if (
                l &&
                typeof l.x === 'number' && Number.isFinite(l.x) &&
                typeof l.y === 'number' && Number.isFinite(l.y) &&
                typeof l.width === 'number' && Number.isFinite(l.width) && l.width >= 1 &&
                typeof l.height === 'number' && Number.isFinite(l.height) && l.height >= 1
            ) {
                this.state = {
                    x: Math.round(l.x),
                    y: Math.round(l.y),
                    width: Math.round(l.width),
                    height: Math.round(l.height),
                    isMaximized: l.isMaximized === true,
                };
            }
        } catch (error) {
            console.error('[WindowBoundsStore] Failed to load window bounds:', error);
            this.state = null;
        }
    }
}
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
npm run build:electron && node --test electron/services/__tests__/WindowBoundsPersistence.test.mjs electron/services/__tests__/WindowBoundsUsable.test.mjs
```

Expected: PASS — `# tests 16  # pass 16  # fail 0` (7 persistence + 9 pure).

- [ ] **Step 5: Typecheck**

```bash
npm run typecheck:electron
```

Expected: exits 0.

- [ ] **Step 6: Commit**

```bash
git add electron/services/WindowBoundsStore.ts electron/services/__tests__/WindowBoundsPersistence.test.mjs
git commit -m "feat(window): add WindowBoundsStore for durable launcher bounds persistence"
```

---

### Task 3: Restore launcher bounds at startup (`WindowHelper.createWindow`)

**Files:**
- Modify: `electron/WindowHelper.ts` (createWindow, ~lines 270-363; ready-to-show handler, ~lines 498-505; overlay comment, ~lines 382-387)

**Interfaces:**
- Consumes (from Tasks 1-2): `WindowBoundsStore.getInstance().getLauncherState(): PersistedLauncherState | null`, `isBoundsUsable(bounds: RectangleLike, workAreas: RectangleLike[]): boolean` — both from `./services/WindowBoundsStore`.
- Produces: launcher restores saved bounds at creation when usable; `restore` is a local `const restore: PersistedLauncherState | null` inside `createWindow()` (closure-captured by the `ready-to-show` handler). No new exports.

**Note:** this task has no WSL-runnable runtime test (it needs a real `BrowserWindow`). Verification = typecheck + full existing suite (regression) + reviewer reading the diff against this spec. Runtime behavior is covered by the Task 5 manual checklist.

- [ ] **Step 1: Add the import**

In `electron/WindowHelper.ts`, at the top of the file with the other imports (line 1 area, where `screen` is already imported from `electron`), add:

```ts
import { WindowBoundsStore, isBoundsUsable } from './services/WindowBoundsStore';
```

- [ ] **Step 2: Replace the default-placement computation with restore-or-default**

In `createWindow()` (`electron/WindowHelper.ts`, currently ~lines 270-284), the existing code is:

```ts
  public createWindow(): void {
    if (this.launcherWindow !== null) return; // Already created

    const primaryDisplay = screen.getPrimaryDisplay();
    const workArea = primaryDisplay.workArea;

    // Fixed dimensions per user request
    const width = 1200;
    const height = 800;

    // Calculate centered X, and top-centered Y (5% from top)
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    // Ensure y is at least workArea.y (don't go offscreen top)
    const topMargin = Math.round(workArea.height * 0.05);
    const y = Math.round(workArea.y + topMargin);
```

Replace it with:

```ts
  public createWindow(): void {
    if (this.launcherWindow !== null) return; // Already created

    const primaryDisplay = screen.getPrimaryDisplay();
    const workArea = primaryDisplay.workArea;

    // Default placement: centered X, top-centered Y (5% from top) on the
    // primary display. Used on first run and when saved bounds are unusable.
    const defaultWidth = 1200;
    const defaultHeight = 800;
    const defaultX = Math.round(workArea.x + (workArea.width - defaultWidth) / 2);
    // Ensure y is at least workArea.y (don't go offscreen top)
    const topMargin = Math.round(workArea.height * 0.05);
    const defaultY = Math.round(workArea.y + topMargin);

    // Restore the last-known launcher bounds when they are still usable on
    // the CURRENT display topology (off-screen guard). Bounds on a secondary
    // monitor are usable; bounds on a disconnected monitor or hanging almost
    // entirely off-screen fall back to the default placement.
    const savedState = WindowBoundsStore.getInstance().getLauncherState();
    const currentWorkAreas = screen.getAllDisplays().map((d) => d.workArea);
    const restore: PersistedLauncherState | null =
      savedState !== null && isBoundsUsable(savedState, currentWorkAreas) ? savedState : null;

    const width = restore ? restore.width : defaultWidth;
    const height = restore ? restore.height : defaultHeight;
    const x = restore ? restore.x : defaultX;
    const y = restore ? restore.y : defaultY;
```

And extend the import added in Step 1 to include the type:

```ts
import { WindowBoundsStore, isBoundsUsable, PersistedLauncherState } from './services/WindowBoundsStore';
```

The rest of `launcherSettings` continues to reference `width`, `height`, `x`, `y` unchanged. (Saved sizes below the window's `minWidth: 600` / `minHeight: 400` are clamped by Electron automatically; the store additionally rejects degenerate values on load.)

- [ ] **Step 3: Remove the inert `center: true` flag**

In the same `launcherSettings` object (~line 320), the existing lines are:

```ts
      focusable: true,
      resizable: true,
      movable: true,
      center: true,
```

Replace with:

```ts
      focusable: true,
      resizable: true,
      movable: true,
      // No `center` flag: x/y are always provided explicitly (restored from
      // WindowBoundsStore or computed defaults). Electron ignores `center`
      // when explicit x/y are present, so the flag was inert -- removed to
      // avoid implying centering behavior that must not fight restoration.
```

- [ ] **Step 4: Re-assert restored bounds after construction (Windows mixed-DPI guard)**

Immediately after the `try { this.launcherWindow = new BrowserWindow(launcherSettings); ... } catch ... { return; }` block (~lines 357-363), add:

```ts
    if (restore && this.launcherWindow) {
      // Windows mixed-DPI guard: creating a window on a monitor whose DPI
      // scale differs from the primary's can skew the size applied by the
      // constructor. Re-asserting the bounds after construction runs once the
      // window is associated with its target display, in that display's DIP
      // space. (Same pattern as CropperWindowHelper's post-construction
      // setBounds on Windows.) Best-effort: Electron 33 has known cross-DPI
      // placement bugs (electron#10862, #51645, #27054); Task 4's startup
      // persistence suppression guarantees any resulting skew is never
      // written back over the user's saved bounds, so errors cannot compound.
      this.launcherWindow.setBounds({ x, y, width, height });
    }
```

- [ ] **Step 5: Restore maximized state on ready-to-show**

The existing startup sequence (~lines 498-505) is:

```ts
    // --- 3. Startup Sequence ---
    this.launcherWindow.once('ready-to-show', () => {
      this.switchToLauncher();
      this.isWindowVisible = true;
    });
```

Replace with:

```ts
    // --- 3. Startup Sequence ---
    this.launcherWindow.once('ready-to-show', () => {
      if (restore?.isMaximized) {
        // maximize() on a hidden window SHOWS AND ACTIVATES it on every
        // platform (verified in Electron 33.4.11 source) -- this call IS the
        // show moment, which is why it lives here at ready-to-show, where
        // showing is imminent anyway. Win32 records the constructor-supplied
        // (re-asserted) bounds as the pre-maximize restore rect, so
        // unmaximizing returns the window to its remembered NORMAL bounds.
        this.launcherWindow?.maximize();
      }
      this.switchToLauncher();
      this.isWindowVisible = true;
    });
```

- [ ] **Step 6: Document the launcher/overlay persistence split at the overlay creation site**

The existing overlay-creation comment (~lines 382-387) is:

```ts
    // --- 2. Create Overlay Window (Hidden initially) ---
    // Always start centered on the primary display so the OS (macOS NSUserDefaults /
    // Windows DWM) cannot restore the previous session's cached window position.
    // The in-memory `overlayBounds` is already null here, so `switchToOverlay()`
    // will also fall back to centered logic — but providing explicit x/y in the
    // constructor is the only reliable guard against OS-level position persistence.
```

Append two lines to that comment (do not change the existing lines or any overlay code):

```ts
    // NOTE: this is intentional and DIFFERENT from the launcher, which persists
    // its bounds via WindowBoundsStore. Do not extend persistence to the overlay.
```

- [ ] **Step 7: Typecheck and run the full existing suite (regression)**

```bash
npm run typecheck:electron && npm test
```

Expected: typecheck exits 0; `npm test` shows no failures beyond the Task 0 baseline, and all 16 `WindowBounds*` tests pass. (No new runtime test is possible for this task in WSL — see task note.)

- [ ] **Step 8: Commit**

```bash
git add electron/WindowHelper.ts
git commit -m "feat(window): restore launcher bounds at startup with off-screen guard"
```

---

### Task 4: Durably save launcher bounds (move/resize debounce + close/quit flush)

**Files:**
- Modify: `electron/WindowHelper.ts` (fields ~lines 40-41; `setupWindowListeners()` launcher section, ~lines 507-562)
- Modify: `electron/main.ts` (import cluster at ~lines 515-524; `before-quit` handler ~lines 8312-8314)

**Interfaces:**
- Consumes (from Task 2): `WindowBoundsStore.getInstance().scheduleSave(state: PersistedLauncherState): void`, `.flush(): void`.
- Produces: `private persistLauncherState(): void`, `private lastNormalLauncherBounds: Electron.Rectangle | null`, and `private windowBoundsPersistenceArmed: boolean` on `WindowHelper` (internal only; no exports). After this task, EVERY reposition path persists: OS-native drag (frameless `-webkit-app-region` drag region), `move-window-left/right/up/down` IPC keybinds, `center()`, and any programmatic `setBounds`/`setPosition` — all of them fire the `move`/`resize` events hooked here.

**Durability strategy (why both debounce AND flush):** the 500 ms debounced write on move/resize is the primary mechanism — it survives crashes, kills, and the `app.exit(0)` calls (`main.ts:1636/:1685/:7780`) that bypass `before-quit`. The flushes on `close`/`closed`/`before-quit` close the residual 500 ms window on graceful paths, including the macOS case where closing the launcher destroys the windows while the app stays alive. Persistence is ARMED only after startup completes (end of `ready-to-show`): constructor placement and the mixed-DPI re-assert fire `move`/`resize` with potentially lossy bounds (see Global Constraints), and those must never overwrite the saved state — this also keeps a topology-race-rejected restore failure-soft (the saved file survives untouched).

**Note:** like Task 3, no WSL-runnable runtime test exists for real window events; verification = typecheck + full suite + diff review + Task 5 manual checklist.

- [ ] **Step 1: Add the tracking field**

In `electron/WindowHelper.ts`, next to the existing declarations of `launcherPosition` / `launcherSize` (~lines 40-41), add:

```ts
  // Last launcher bounds observed in the NORMAL state (not maximized /
  // minimized / fullscreen). Persisting only normal bounds means maximizing
  // never overwrites the remembered position/size the user chose.
  private lastNormalLauncherBounds: Electron.Rectangle | null = null;
  // Gate: persistence stays OFF until createWindow()'s startup sequence
  // completes (set true at the end of the ready-to-show handler). Startup
  // placement events must never overwrite the user's saved bounds.
  private windowBoundsPersistenceArmed = false;
```

- [ ] **Step 2: Add the persist helper method**

Add this private method to the `WindowHelper` class (place it directly above `setupWindowListeners()`):

```ts
  /**
   * Capture the launcher's current bounds and schedule a debounced durable
   * save. Bounds are only captured while the window is in its normal state;
   * while maximized/minimized/fullscreen we keep the last normal bounds and
   * only update the isMaximized flag.
   */
  private persistLauncherState(): void {
    if (!this.windowBoundsPersistenceArmed) return;
    const win = this.launcherWindow;
    if (!win || win.isDestroyed()) return;
    if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
      this.lastNormalLauncherBounds = win.getBounds();
    }
    const normal = this.lastNormalLauncherBounds ?? win.getBounds();
    WindowBoundsStore.getInstance().scheduleSave({
      x: normal.x,
      y: normal.y,
      width: normal.width,
      height: normal.height,
      isMaximized: win.isMaximized(),
    });
  }
```

- [ ] **Step 3: Seed the normal bounds and arm persistence at startup (`createWindow`)**

Two edits in `createWindow()` (both anchors are post-Task-3 code; trust content anchors over line numbers):

(a) Immediately AFTER the Task 3 Step 4 re-assert block (`if (restore && this.launcherWindow) { ... this.launcherWindow.setBounds({ x, y, width, height }); }`), add:

```ts
    // Persistence stays suppressed until this (re)creation's startup
    // sequence completes: constructor placement and the mixed-DPI re-assert
    // above fire move/resize with potentially lossy bounds (known Electron 33
    // cross-DPI bugs) -- they must never overwrite the user's saved bounds.
    this.windowBoundsPersistenceArmed = false;
    // Seed the last-known NORMAL bounds with the intended startup bounds
    // (restored or default), so a maximize-only session never persists a
    // maximized rect as the "normal" bounds.
    this.lastNormalLauncherBounds = { x, y, width, height };
```

(b) In the `ready-to-show` handler (as rewritten by Task 3 Step 5), arm persistence at the END of the handler. The final block is:

```ts
    // --- 3. Startup Sequence ---
    this.launcherWindow.once('ready-to-show', () => {
      if (restore?.isMaximized) {
        // maximize() on a hidden window SHOWS AND ACTIVATES it on every
        // platform (verified in Electron 33.4.11 source) -- this call IS the
        // show moment, which is why it lives here at ready-to-show, where
        // showing is imminent anyway. Win32 records the constructor-supplied
        // (re-asserted) bounds as the pre-maximize restore rect, so
        // unmaximizing returns the window to its remembered NORMAL bounds.
        this.launcherWindow?.maximize();
      }
      this.switchToLauncher();
      this.isWindowVisible = true;
      // Startup settled: from here on, move/resize events reflect real
      // user/system repositioning and are safe to persist.
      this.windowBoundsPersistenceArmed = true;
    });
```

(Whether the `resize` fired by `maximize()` lands before or after arming, the persisted state stays correct: before → suppressed; after → `isMaximized` is already true (verified) and the seeded normal bounds are used, never the maximized rect.)

- [ ] **Step 4: Hook the existing launcher move/resize listeners**

In `setupWindowListeners()` (~lines 518-532), the existing code is:

```ts
    this.launcherWindow.on('move', () => {
      if (this.launcherWindow) {
        const bounds = this.launcherWindow.getBounds();
        this.launcherPosition = { x: bounds.x, y: bounds.y };
        this.appState.settingsWindowHelper.reposition(bounds);
      }
    });

    this.launcherWindow.on('resize', () => {
      if (this.launcherWindow) {
        const bounds = this.launcherWindow.getBounds();
        this.launcherSize = { width: bounds.width, height: bounds.height };
        this.appState.settingsWindowHelper.reposition(bounds);
      }
    });
```

Replace with:

```ts
    this.launcherWindow.on('move', () => {
      if (this.launcherWindow) {
        const bounds = this.launcherWindow.getBounds();
        this.launcherPosition = { x: bounds.x, y: bounds.y };
        this.appState.settingsWindowHelper.reposition(bounds);
        this.persistLauncherState();
      }
    });

    this.launcherWindow.on('resize', () => {
      if (this.launcherWindow) {
        const bounds = this.launcherWindow.getBounds();
        this.launcherSize = { width: bounds.width, height: bounds.height };
        this.appState.settingsWindowHelper.reposition(bounds);
        this.persistLauncherState();
      }
    });
```

Do NOT touch the overlay's `move`/`resize` listeners (~lines 566-577) — overlay bounds remain in-memory only, by design.

- [ ] **Step 5: Persist the maximize flag on maximize/unmaximize**

In the same method's Windows/Linux block (~lines 545-551, inside the `if (process.platform !== 'darwin')` block), the existing code is:

```ts
      // Sync maximize state to renderer so WindowControls stays in sync (Windows/Linux only)
      this.launcherWindow.on('maximize', () => {
        this.launcherWindow?.webContents.send('window-maximized-changed', true);
      });
      this.launcherWindow.on('unmaximize', () => {
        this.launcherWindow?.webContents.send('window-maximized-changed', false);
      });
```

Replace with:

```ts
      // Sync maximize state to renderer so WindowControls stays in sync (Windows/Linux only)
      this.launcherWindow.on('maximize', () => {
        this.launcherWindow?.webContents.send('window-maximized-changed', true);
        this.persistLauncherState();
      });
      this.launcherWindow.on('unmaximize', () => {
        this.launcherWindow?.webContents.send('window-maximized-changed', false);
        this.persistLauncherState();
      });
```

- [ ] **Step 6: Flush pending saves on close (hide-to-tray) and closed**

In the same method, the existing Windows/Linux close-interception (~lines 537-543, inside the `if (process.platform !== 'darwin')` block) is:

```ts
      this.launcherWindow.on('close', (e) => {
        if (!this.appState.isQuitting()) {
          e.preventDefault();
          this.launcherWindow?.hide();
          this.isWindowVisible = false;
        }
      });
```

Replace with:

```ts
      this.launcherWindow.on('close', (e) => {
        // Persist any pending bounds now -- runs both for hide-to-tray and
        // for a real quit-driven close.
        WindowBoundsStore.getInstance().flush();
        if (!this.appState.isQuitting()) {
          e.preventDefault();
          this.launcherWindow?.hide();
          this.isWindowVisible = false;
        }
      });
```

And the existing `closed` handler (~lines 554-562, runs on ALL platforms — on macOS this is the only close-path hook, since the app stays alive after the window closes):

```ts
    this.launcherWindow.on('closed', () => {
      this.launcherWindow = null;
```

Replace those two lines with:

```ts
    this.launcherWindow.on('closed', () => {
      // macOS: the launcher can close while the app stays alive; make sure
      // the last bounds are on disk before the window object goes away.
      WindowBoundsStore.getInstance().flush();
      this.launcherWindow = null;
```

(Keep the rest of the `closed` handler body unchanged.)

- [ ] **Step 7: Flush at the top of before-quit in main.ts**

In `electron/main.ts`, add next to `import { SettingsManager } from "./services/SettingsManager"` (which lives in the import cluster at ~lines 515-524 — content anchor beats line numbers):

```ts
import { WindowBoundsStore } from "./services/WindowBoundsStore"
```

Then in the `before-quit` handler (~line 8312), the existing opening is:

```ts
  app.on("before-quit", (event) => {
    console.log("App is quitting, cleaning up resources...");
    appState.setQuitting(true);
```

Insert the flush immediately after `appState.setQuitting(true);`:

```ts
  app.on("before-quit", (event) => {
    console.log("App is quitting, cleaning up resources...");
    appState.setQuitting(true);
    // Flush pending window-bounds before teardown (sync; app.exit() paths
    // bypass before-quit -- debounced saves cover those).
    WindowBoundsStore.getInstance().flush();
```

Rationale for the flush (kept out of the code comment on purpose — see the size constraint below): before-quit has no async continuation, so the flush must be synchronous, and it must run before the native teardown below, which can be slow or throw. `app.exit()` paths (`main.ts:1636`, `:1685`, `:7780`) bypass before-quit entirely; the debounced move/resize saves cover those.

**Size constraint — do NOT expand this insertion:** `electron/audio/__tests__/BeforeQuitShutdownRace.test.mjs:99` slices a FIXED 1200-character window from the `app.on("before-quit"` anchor and asserts the full match `appState.stopDefaultOutputWatcherForShutdown?.()` (which currently ends at char offset 906 from the anchor) still falls inside it. That test is green today and NOT in the Task 0 baseline. Everything inserted above that call must total ≤ 250 characters (hard limit 294, measured 2026-08-10; the 3 lines above total ~180). If a longer comment is ever wanted, widen the test's window in the same change instead of growing the insertion.

- [ ] **Step 8: Typecheck and run the full suite (regression)**

```bash
npm run typecheck:electron && npm test
```

Expected: typecheck exits 0; `npm test` shows no failures beyond the Task 0 baseline, and all `WindowBounds*` tests pass.

- [ ] **Step 9: Commit**

```bash
git add electron/WindowHelper.ts electron/main.ts
git commit -m "feat(window): durably save launcher bounds on move/resize/close/quit"
```

---

### Task 5: Guard the tray re-center + Windows manual verification checklist

**Files:**
- Modify: `electron/WindowHelper.ts` (`centerAndShowWindow()`, ~lines 799-811)
- Modify: `electron/main.ts` (stale `second-instance` comment, ~lines 7784-7786)
- Create: `docs/plans/verification/2026-08-10-window-bounds-persistence-manual-checklist.md`

**Interfaces:**
- Consumes (from Task 1): `isBoundsUsable(bounds, workAreas)` (already imported into `WindowHelper.ts` in Task 3).
- Produces: every `centerAndShowWindow()` route (tray "Show Iago", tray double-click, `second-instance`, both calendar-notification flows, and the dead `center-and-show-window` IPC handler) no longer unconditionally re-centers the launcher; it re-centers ONLY when the current bounds fail the off-screen guard. No new exports.

**Why:** `centerAndShowWindow()` contains the codebase's only `center()` call. Verified caller inventory (exhaustive git grep, see Scope section): FIVE live routes — tray "Show Iago" (`main.ts:7163`), tray double-click (`main.ts:7128`), the `second-instance` handler (`main.ts:7790`), and two calendar-notification flows (`main.ts:8259`, `:8268`) — plus a registered-but-unreachable IPC handler (`center-and-show-window`, `ipcHandlers.ts:2129-2131`: zero senders anywhere; leave the handler in place, it simply inherits the guarded behavior). Authored intent at four of the five live sites is explicitly "show/open the window" (their own comments/labels), and the method ALREADY never centers in overlay mode, so no caller holds an unconditional-centering contract today. The one ambiguous site — `second-instance`, whose comment says "focus and recenter … so the launch is visibly handled" — was adjudicated during plan validation: its purpose (visible acknowledgment of the duplicate launch) is satisfied by show+focus, and the guard still centers in the one case where show-in-place would genuinely fail the user (off-screen window). Decision: uniform guarded behavior for ALL callers, no per-caller API split; Step 2 rewrites that stale comment. Unconditional re-centering would defeat persistence on every show — the exact "closes and reopens, pops back into the center" behavior the user wants gone. Keeping the re-center behind the off-screen guard preserves its purpose as a lost-window escape hatch. (After a guard-triggered `center()`, the resulting `move` event persists the new centered bounds automatically via the Task 4 listener.)

- [ ] **Step 1: Guard the center() call**

The existing method (~lines 799-811) is:

```ts
  public centerAndShowWindow(): void {
    // If a meeting is active (overlay mode), bring the overlay up instead of the
    // launcher — switching to the launcher during a meeting would expose it in the
    // taskbar/dock and break stealth.
    const stealthShow = this.appState.getUndetectable();
    if (this.currentWindowMode === 'overlay') {
      // In undetectable mode, show without stealing focus from the foreground app.
      this.switchToOverlay(stealthShow ? true : undefined);
    } else {
      this.switchToLauncher(stealthShow ? true : undefined);
      this.launcherWindow?.center();
    }
  }
```

(Note: the four comment lines above are real, existing comments — preserve them.)

Replace with:

```ts
  public centerAndShowWindow(): void {
    // If a meeting is active (overlay mode), bring the overlay up instead of the
    // launcher — switching to the launcher during a meeting would expose it in the
    // taskbar/dock and break stealth.
    const stealthShow = this.appState.getUndetectable();
    if (this.currentWindowMode === 'overlay') {
      // In undetectable mode, show without stealing focus from the foreground app.
      this.switchToOverlay(stealthShow ? true : undefined);
    } else {
      this.switchToLauncher(stealthShow ? true : undefined);
      // Re-center only as an off-screen escape hatch. Unconditional
      // re-centering here (tray show/double-click, second-instance, calendar
      // notifications) would defeat window-position persistence on every show.
      if (this.launcherWindow && !this.launcherWindow.isDestroyed()) {
        const bounds = this.launcherWindow.getBounds();
        const workAreas = screen.getAllDisplays().map((d) => d.workArea);
        if (!isBoundsUsable(bounds, workAreas)) {
          this.launcherWindow.center();
        }
      }
    }
  }
```

- [ ] **Step 2: Rewrite the now-stale `second-instance` comment in main.ts**

The guard makes centering conditional, so the comment above the handler (~`main.ts:7784-7786`) must stop promising it. The existing comment is:

```ts
  // When a duplicate launch is attempted (e.g. user invokes Spotlight again
  // while Iago is running), focus and recenter the existing window so the
  // launch is visibly handled instead of silently absorbed.
```

Replace with:

```ts
  // When a duplicate launch is attempted (e.g. user invokes Spotlight again
  // while Iago is running), focus and show the existing window in place so
  // the launch is visibly handled instead of silently absorbed. (It re-centers
  // only if the window is off-screen -- centerAndShowWindow's guard;
  // unconditional recentering would defeat window-bounds persistence.)
```

(Do not change the handler body.)

- [ ] **Step 3: Write the Windows manual verification checklist**

Create `docs/plans/verification/2026-08-10-window-bounds-persistence-manual-checklist.md` with exactly:

```markdown
# Window Bounds Persistence — Manual Verification Checklist (Windows)

Feature: the launcher window durably remembers position + size across
restarts, kills, and reinstalls; resets to default centered-top only when the
saved bounds are (almost) entirely off-screen. Overlay behavior is unchanged.

Build: commit + push, then in the Windows checkout (`%TEMP%\iago-build`):
`git fetch origin && git reset --hard origin/main`, `npm run dist`, install
`release\Iago-Setup-<version>.exe /S`. Saved state lives at
`%APPDATA%\Iago\window-bounds.json` (delete it to simulate a fresh install).

Note: Windows 11's "Remember window locations based on monitor connection"
OS setting can independently reposition windows on monitor changes; if
placements fight during multi-monitor tests, record that setting's state.

## Core persistence
- [ ] Fresh state (no `window-bounds.json`): launcher opens centered near the
      top of the primary monitor (unchanged default behavior).
- [ ] Move the launcher to a secondary monitor and resize it; quit via tray
      "Quit"; relaunch: it opens on the same monitor at the same position/size.
- [ ] Move the window; close it with the X button (hides to tray); reopen via
      tray "Show Iago": it appears where it was — it does NOT re-center.
- [ ] Move the window; kill the process via Task Manager (no graceful quit);
      relaunch: last position restored (debounced save survived the kill).
- [ ] Move the window with the move-window keybinds (arrow-key window
      movement); quit; relaunch: the keybind-moved position is restored.

## Show paths (guarded re-center)
- [ ] Move the window; tray **double-click**: it appears where it was — no
      re-center.
- [ ] With the window visible on a secondary monitor, launch the app again
      (second instance, e.g. Start menu while running): the existing window
      is shown/focused in place — it does NOT jump to the primary's center.
- [ ] Click a calendar reminder notification body: the window opens where it
      was — no re-center.

## Maximize
- [ ] Maximize; quit; relaunch: opens maximized; unmaximize returns the window
      to its last NORMAL (pre-maximize) bounds, not to the default placement.

## Off-screen guard
- [ ] Move the launcher to a secondary monitor; quit; disconnect that monitor;
      relaunch: window opens at the default centered position on the primary
      monitor (reset), not off-screen.
- [ ] Being on a secondary monitor is NOT treated as off-screen: with all
      monitors connected, a window on any monitor restores in place.
- [ ] Drag the launcher so only a ~150 px sliver stays visible at the right
      edge; quit; relaunch: it restores in place (NOT reset) and the visible
      top-bar sliver can still be grabbed to drag it back.

## Reinstall survival
- [ ] Move the window; quit; uninstall Iago (default uninstall — app data is
      kept); reinstall; launch: position restored across the reinstall.

## Mixed DPI
- [ ] With mixed-DPI monitors (e.g. 100% primary + 150% secondary): move the
      launcher to the non-primary-DPI monitor; quit; relaunch: window restores
      at the same visual position and size (no drift, growth, or shrink).

## Overlay unchanged
- [ ] Start a meeting: overlay appears centered near the top, as before.
- [ ] Drag the overlay elsewhere; end the meeting; start a new meeting: the
      overlay opens re-centered (per-meeting reset preserved).
```

- [ ] **Step 4: Typecheck and run the full suite one final time**

```bash
npm run typecheck:electron && npm test
```

Expected: typecheck exits 0; `npm test` shows no failures beyond the Task 0 baseline, and all `WindowBounds*` tests pass.

- [ ] **Step 5: Commit**

```bash
git add electron/WindowHelper.ts electron/main.ts docs/plans/verification/2026-08-10-window-bounds-persistence-manual-checklist.md
git commit -m "feat(window): guard tray re-center behind off-screen check; add manual verification checklist"
```

---

## Requirement traceability (spec → tasks)

1. **Restore last-known bounds on launch, across restarts AND reinstalls, persisted in userData** → Tasks 2 (userData JSON store; NSIS `deleteAppDataOnUninstall: false` already preserves it — verified, no config change needed) + 3 (restore at creation). Proven by: `WindowBoundsPersistence.test.mjs` cold-restart round-trip + manual checklist "Core persistence" / "Reinstall survival".
2. **Durable save on move/resize (crash/kill-safe)** → Task 2 (debounce + flush) + Task 4 (listener wiring; debounce chosen as primary because `app.exit(0)` bypasses `before-quit`). Startup persistence suppression + normal-bounds seeding (Task 4 Steps 1-3) prevent lossy restore round-trips (known Electron 33 cross-DPI bugs) and maximize-only sessions from corrupting the saved state. Proven by: debounce/flush tests + manual checklist Task-Manager-kill item.
3. **Off-screen guard: reset only when (almost) entirely off-screen/disconnected; secondary monitor is NOT a reset condition** → Task 1 (pure guard + tests, including negative-coordinate secondary monitor) + Task 3 (applied at restore). Proven by: `WindowBoundsUsable.test.mjs` + manual checklist "Off-screen guard".
4. **Multi-monitor Windows correctness incl. mixed DPI** → DIP-space comparison throughout (Global Constraints), post-construction `setBounds` re-assert (Task 3 Step 4), manual checklist "Mixed DPI".
5. **Window inventory + overlay positioning must not break** → "Scope: window inventory" section; overlay code untouched; interaction documented in code (Task 3 Step 6) and re-verified manually (checklist "Overlay unchanged"). Other windows are derived-position popups — same-pattern treatment does not apply, noted above.
6. **Frameless drag + custom positioning IPC paths persist too** → Task 4 (all paths funnel through `move`/`resize` events — emission verified against Electron 33.4.11 source) + Task 5 (every `centerAndShowWindow()` route that fought persistence — tray show/double-click, second-instance, calendar notifications — now guarded). Proven by: manual checklist keybind-move, tray-show/double-click, second-instance, and calendar-notification items.
