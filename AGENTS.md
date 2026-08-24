# AGENTS.md — Iago

Iago is an **independent app**. It originated as a fork of Natively, but it has permanently diverged: we **never** sync, rebase, or exchange PRs with the original Natively repository, and no `upstream` remote should exist. This is a simple personal single-branch workflow — do not "improve" it into a more complex one.

## Environment (important)

- **opencode/agent runs in WSL** at `/home/dan/code/iago` — this is the **editing copy** only.
- **The app is built, run, and installed on Windows.** Do not build/run in WSL.
- Windows build checkout: `%TEMP%\iago-build` (native FS; usually `C:\Users\dan\AppData\Local\Temp\iago-build`, accessed from WSL as `/mnt/c/Users/dan/AppData/Local/Temp/iago-build`).
- Treat the Windows build checkout as disposable cache: if `%TEMP%\iago-build` exists, reuse it with `git fetch/reset` or `git pull`; if Windows cleanup removed it, reclone it. Do not keep long-lived build clones under `C:\src`.
- Two checkouts, synced via git: edit in WSL → commit → update/reclone the Windows temp checkout → rebuild.

## Repository model

```text
origin/main = my GitHub repo (danshapiro/natively-cluely-ai-assistant), backup of my work
main        = local working branch (source of truth)
```

- I intentionally make my own changes directly on `main`.
- I intentionally do **not** keep a separate clean local `main` or other long-lived branches.
- There is intentionally **no** `upstream` remote. Never add one, never fetch from or push to the original Natively repository.

## Working with Dan

- When presenting any decision, review verdict, or open question, ALWAYS include a concrete recommendation with reasoning — never present options without saying which one to pick and why.
- For any real decision or choice question, explain the context, meaningful alternatives, and pros/cons of each, then recommend one with reasoning. Do not ask for confirmation on obvious correctness decisions with no material tradeoff; exercise engineering judgment and proceed. Reserve questions for genuine ambiguity, consequential tradeoffs, or irreversible choices.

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
3. Confirm the only remote is `origin` (my GitHub repo). If an `upstream` remote exists, remove it: `git remote remove upstream`.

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

## Useful checks

```bash
git log --oneline --graph --decorate --all   # commit graph
git status --ignored --short                  # ignored files
git check-ignore -v .env                      # confirm .env is ignored
```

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

### Package-build integrity guard

- One build owns one checkout; use a unique checkout or cross-process lock.
- Pin HEAD and hash key tracked inputs before and after packaging; abort on change.
- A successful `npm run dist` does not prove the package is valid.
- `npm run test:fixture-smoke` tests the development checkout, not the packaged app.
- Before installation, verify ASAR integrity, intended packaged code, native architecture, and unpacked startup/logging.
- Exiting before the first persistent log indicates packaging/bootstrap failure, not normal app logic.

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

<!-- BEGIN KATA (managed by `kata init --with-agents`) -->
Kata is the system of record for intent.

- Never `kata delete` or `kata purge` without explicit user authorization.

~~~dot
digraph kata {
  rankdir=TB; node [shape=box];

  arrive   [shape=diamond label="Work arrives"];
  search   [label="Search first; reuse an open issue\nor create one"];
  route    [shape=diamond label="Work it, or delegate it?"];

  subgraph cluster_work {
    label="Working a kata-tracked issue";
    claim  [label="On claim or start, mark it actively tracked:\nkata meta set <ref> work.attention ok\nIn-flight work becomes visible to coordinators\nand dashboards from the moment it is grabbed."];
    branch [label="If the work happens on a dedicated branch, stamp it once:\nkata meta set <ref> work.branch <branch>\nor bind at creation:\nkata create ... --meta work.branch=<branch> --idempotency-key <key>"];
    live   [label="Keep your live state truthful on the issue:\nkata meta set <ref> work.attention stuck|needs-human|ok\nwith a one-line kata meta set <ref> work.attention_msg \"<why>\"\nRaise stuck when you cannot proceed, needs-human when you want\ninput or review (you may keep working), and clear back to ok\nwhen unblocked."];
    claim -> branch -> live;
  }

  subgraph cluster_delegate {
    label="Delegating work as separate issues (fan-out/join)";
    fanout [label="Create each delegated child with\n--parent <epic-or-coordinating-issue>,\n--meta work.branch=..., and an idempotency key;\ncapture refs from --json (.issue.short_id).\nAdd dependency links only for actual prerequisites."];
    join   [label="Join with kata wait <refs> --until attention --any\nMatches needs-human or stuck; a close also completes the wait,\nand the reported reason distinguishes which. Use --timeout so a\nwrapper can tell timeout from satisfaction."];
    coord  [label="As coordinator you read work.* —\nyou never write it on issues you delegated."];
    fanout -> join -> coord;
  }

  done     [shape=diamond label="Verified complete?"];
  close    [label="kata close <ref> --done\nwith a message and evidence"];
  review   [label="kata label add <ref> needs-review\nplus a comment on what remains"];
  park     [shape=diamond label="Park it?"];
  schedule [label="kata schedule <ref> <date-or-time>\nsets scheduled_on; clear with -"];
  someday  [label="kata meta set <ref> someday true --json-value\nclear with kata meta unset <ref> someday"];

  arrive -> search -> route;
  route -> claim   [label="work it"];
  route -> fanout  [label="delegate it"];
  route -> park    [label="record only"];
  live  -> done;
  coord -> done;
  done -> close    [label="yes"];
  done -> park     [label="no, stopping"];
  park -> schedule [label="start date known"];
  park -> someday  [label="no date"];
  park -> review   [label="no"];

  always [shape=note label="Always: one writer per key. work.* on closed issues is meaningless —\nnever write it there, ignore it when reading. Never end a session with\nthe signal stale: before stopping, either close the issue or set the\nattention pair to reflect the hand-off."];

  relationships [shape=note label="Relationships: Parent links express containment and roll-up only;\nthey do not gate readiness, and a parent cannot close with open children.\nUse --blocks <dependent> / --blocked-by <prerequisite>\nonly for real prerequisites; those links gate kata ready.\nUse --related <ref> for context only.\nkata wait observes state; it does not require a dependency edge."];

  gate [shape=note label="A future scheduled_on or someday=true keeps an issue\nout of ready and next. kata deadline <ref> <date-or-time>\nsets deadline_on, which never gates either."];
}
~~~
<!-- END KATA -->
