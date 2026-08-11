# AGENTS.md — Natively personal downstream

This repo is a **personal customized fork** of [Natively](https://github.com/Natively-AI-assistant/natively-cluely-ai-assistant), maintained as a simple personal-downstream workflow. This is *not* a normal collaborative Git flow — do not "improve" it into a more complex one.

## Environment (important)

- **opencode/agent runs in WSL** at `/home/dan/code/iago` — this is the **editing copy** only.
- **The app is built, run, and installed on Windows.** Do not build/run in WSL.
- Windows build checkout: `%TEMP%\iago-build` (native FS; usually `C:\Users\dan\AppData\Local\Temp\iago-build`, accessed from WSL as `/mnt/c/Users/dan/AppData/Local/Temp/iago-build`).
- Treat the Windows build checkout as disposable cache: if `%TEMP%\iago-build` exists, reuse it with `git fetch/reset` or `git pull`; if Windows cleanup removed it, reclone it. Do not keep long-lived build clones under `C:\src`.
- Two checkouts, synced via git: edit in WSL → commit → update/reclone the Windows temp checkout → rebuild.

## Repository model

```text
upstream/main = official Natively repository (source of truth)
origin/main   = my GitHub fork (danshapiro/natively-cluely-ai-assistant), backup + my customizations
main          = local working branch, also containing my customizations
```

- I intentionally make my own changes directly on `main`.
- I intentionally do **not** keep a separate clean local `main` or other long-lived branches.

## Working with Dan

- When presenting any decision, review verdict, or open question, ALWAYS include a concrete recommendation with reasoning — never present options without saying which one to pick and why.

## First actions in this repo

Before making changes:

1. Read this `AGENTS.md`.
2. Inspect the Git state and **confirm the branch is `main` before editing**. If it is not `main`, stop and ask:
   ```bash
   git remote -v
   git branch --show-current
   git status --short
   git log --oneline --decorate -5
   ```
3. Confirm remotes are shaped: `origin` = my fork, `upstream` = official Natively. If `upstream` is missing:
   ```bash
   git remote add upstream https://github.com/Natively-AI-assistant/natively-cluely-ai-assistant.git
   ```

Do **not** change remotes, reset branches, rebase, force-push, or delete anything without following the rules below.

## Normal development loop

```bash
git status
# edit files
git diff
git add <files>
git commit -m "Describe the local change"
```

- Prefer small, clear commits.
- **Do not commit unless asked.**
- **Do not push unless asked.**
- When asked to push the customized build to the fork: `git push origin main`.

## Updating from upstream

Use **rebase, not merge**. Before rebasing the working tree must be clean (`git status --short`). If there are uncommitted changes, **stop and ask** whether to commit, discard, or stash — do not choose for the user.

```bash
# safety backup before rebasing
git branch "backup/main-before-rebase-$(date +%Y%m%d-%H%M)"

git fetch upstream
git switch main
git rebase upstream/main
```

After a successful rebase, reinstall/rebuild/run on Windows (see below).

Only when asked to update the fork afterward:

```bash
git push --force-with-lease origin main
```

**Never use plain `--force`.**

### Rebase conflicts

```bash
git status                       # see conflicted files
# resolve carefully, preserving my local customizations unless told otherwise
git add <resolved-files>
git rebase --continue
```

If the rebase is going badly: `git rebase --abort` (only works while a rebase is in progress). After a *completed* bad rebase, recover via the backup branch or `git reflog`. Do not run destructive recovery commands without explicit approval of the exact command.

## Useful checks

```bash
git log --oneline upstream/main..main        # my local commits not in upstream
git diff upstream/main...main                # my diff vs upstream
git log --oneline --graph --decorate --all   # commit graph
git status --ignored --short                  # ignored files
git check-ignore -v .env                      # confirm .env is ignored
```

## Upstream pull requests

Most local commits are for the personal customized build. To contribute a change upstream, **do not** open a PR from customized `main`. Instead, branch from `upstream/main` and cherry-pick only the relevant commits:

```bash
git fetch upstream
git switch -c upstream-pr/<short-description> upstream/main
git cherry-pick <relevant-commit-or-commits>
```

Use a temporary clean branch, test, prepare the PR from it. Do not keep it long-term unless asked.

## Shortest path: build, run, install on Windows (what worked)

All commands run in **Windows** (PowerShell). Prereqs: Node 22+, npm, git, Rust (`rustup`). No MSVC needed — the native Electron modules rebuild via prebuilts.

```powershell
# one-time: Rust must be >=1.88 for the native module (build:native fails on older rustc)
rustup update stable

# clone/reuse temp build checkout
$buildDir = Join-Path $env:TEMP 'iago-build'
if (!(Test-Path $buildDir)) {
  git clone --branch main "\\wsl.localhost\Ubuntu\home\dan\code\iago" $buildDir
}
cd $buildDir
git fetch origin
git reset --hard origin/main

npm install            # installs deps + rebuilds better-sqlite3/keytar for Electron via prebuilts
npm run dist           # -> release\Iago-Setup-<ver>.exe  (+ portable "Iago <ver>.exe")

# install (silent, per-user, no UAC)
release\Iago-Setup-<ver>.exe /S
#   -> %LOCALAPPDATA%\Programs\Iago\Iago.exe  (+ Start Menu shortcut)

# run
Start-Process "$env:LOCALAPPDATA\Programs\Iago\Iago.exe"
```

**Rebuild after editing in WSL:** commit in WSL, then in the Windows checkout:
```powershell
$buildDir = Join-Path $env:TEMP 'iago-build'
if (!(Test-Path $buildDir)) {
  git clone --branch main "\\wsl.localhost\Ubuntu\home\dan\code\iago" $buildDir
}
cd $buildDir
git fetch origin
git reset --hard origin/main
npm run dist
release\Iago-Setup-<ver>.exe /S   # reinstall
```
After `npm run dist` (or instead of it, for audio/STT/mode pipeline changes), run `npm run test:fixture-smoke` in the Windows checkout to verify the audio→STT→mode pipeline end-to-end (~2-4 min; see tools/audio-fixtures/README.md "Smoke test").

### Known pitfall: stale native binary shadows the Electron-ABI prebuilt

`npm install`'s `"install": "prebuild-install || node-gyp rebuild"` script for
`better-sqlite3`/`keytar` fetches a correctly-ABI-matched binary into
`node_modules/<pkg>/bin/win32-x64-<abi>/` and is *supposed* to copy it into
`node_modules/<pkg>/build/Release/<name>.node` (the conventional path the
`bindings` package resolves first). In the long-lived, reused `%TEMP%\iago-build`
checkout, that copy step can silently fail (e.g. a leftover Iago/Electron
process still has the old DLL loaded), leaving a stale/wrong-arch binary in
`build/Release/` that shadows the fresh one forever — `npm install` never
detects or fixes this because `prebuild-install` itself still reports success.
**`npm run dist` breaks this deterministically** (observed 2026-08-09):
electron-builder packages x64 first, then ia32 (`build.win.target`), and its
per-arch "installing native dependencies" step leaves the LAST arch's binaries
— 32-bit `PE32 ... Intel 80386` — in `build/Release/` after every single dist.
The packaged installer itself is unaffected (electron-builder packages its own
correctly-rebuilt copies into `app.asar.unpacked`); only the build checkout's
`node_modules` used by `npm start`/fixture-smoke gets broken.

**Automated guard:** `scripts/fix-native-prebuilts.js` byte-compares
`build/Release/` against the Electron-ABI prebuilt in `bin/win32-x64-<abi>/`
and re-copies on mismatch, failing loudly if the file is locked. It runs
automatically via the `postdist` / `postdist:signed` / `pretest:fixture-smoke`
npm hooks, so `npm run dist` self-repairs and `test:fixture-smoke` never runs
against a poisoned checkout. It can also be run manually:
`node scripts/fix-native-prebuilts.js`.

**Symptom:** `npm run test:fixture-smoke` fails; dev console log shows
`[DatabaseManager] Failed to initialize database: ... not a valid Win32
application` followed by `FATAL: native module (better-sqlite3) failed to
load`. DatabaseManager then no-ops every read/write, so `ModesManager` can't
resolve an active mode at meeting start (`dynamic_action_context_unbound
reason=no_active_mode` in the fixture JSONL), and dynamic-action detection is
silently disabled for the whole run — the smoke test fails on
`--expect-actions` with **zero** actions ever recorded.

**Fix:** compare `node_modules/better-sqlite3/build/Release/better_sqlite3.node`
against `node_modules/better-sqlite3/bin/win32-x64-*/better-sqlite3.node`
(and the same for `keytar`) with `file` — if the `build/Release` copy isn't
`PE32+ ... x86-64`, or its timestamp predates the last `npm install`, copy the
`bin/win32-x64-*/` file over it (same trick `prebuild-install` was supposed to
do) or delete `node_modules` and reinstall clean. Kill any stray
`Iago.exe`/`electron.exe` processes first so the copy isn't blocked again.

**Dev run** (optional, uses `.env`): `copy .env.example .env`, add API keys, then `npm start`. The packaged/installed app does **not** use `.env`. Never commit `.env` or secrets.

## Eval audio

`D:\Users\Dan\GoogleDrivePersonal\code\summarize-dnd\transcripts` (from WSL:
`/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`) holds many
real audio files locally that can be used for STT/audio evals. Local-only:
reference them by absolute path; do not copy them into the repo.
