# STT Evaluation Harness Implementation Plan (v2 — final user-approved scope)

> **STATUS: EXECUTED — HISTORICAL RECORD. DO NOT RESUME AS A RUNBOOK.**
> All 12 tasks below were implemented, reviewed, and shipped on this branch.
> The authoritative implementation is the code under `tools/stt-eval/` at
> HEAD; the embedded code blocks below are kept byte-identical to the shipped
> files as a spec record. The step checkboxes were not maintained during
> execution and deliberately remain unchecked — treat every step below as a
> record of work already done, NOT as pending work. Executing this plan from
> the top WILL fail and would damage the shipped work: Task 1 Step 1 `git rm`s
> files that were already deleted (the command errors with `pathspec did not
> match`), Task 1 Step 2's "2 tests" gate now runs 8 tests, and every TDD
> "Expected: FAIL — Cannot find module" gate now PASSES because the modules
> exist. Any future change starts from the shipped code, not from this plan.

> **For agentic workers:** This plan WAS executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking; per the STATUS note above, the boxes were not ticked
> during execution and this document is now read-only history.

> **Supersedes** `docs/plans/2026-07-27-stt-eval-harness.md` (old scope: 3 cloud
> providers incl. gpt-4o-transcribe, no local models, no LLM-adjudicated gold, no
> in-recipe eval run). The user re-scoped the task; parameters in THIS plan are FINAL.
> The branch already carries commits from the old plan (Tasks 1-6 of it). Task 1 below
> prunes that work down to the modules the new scope reuses.

**Goal:** Build a harness at `tools/stt-eval/` that transcribes 3×15-min real meeting-audio excerpts with four STT providers (gpt-realtime-whisper via the OneCLI gateway, Deepgram nova-3, local parakeet-tdt-0.6b-v3, local nemotron-speech-streaming-en), builds an LLM-adjudicated gold transcript, and RUNS the eval to produce a WER/latency/cost report with a recommendation — all private outputs in `/tmp/stt-eval/`, hard budget cap $5.

**Architecture:** Node `.mjs` scripts (reusing repo `node_modules`: `ws`, `https-proxy-agent`) handle audio extraction and the two cloud providers (streaming WS + batch HTTP); a Python venv in `/tmp/stt-eval/venv` handles local ONNX models (`onnx-asr`), gold adjudication (gpt-5.6-sol via the gateway's Chat Completions), WER (`jiwer`), and report generation. Every stage reads/writes a fixed file contract under `/tmp/stt-eval/` so stages are independently re-runnable and idempotent. A shared append-only spend ledger enforces the budget cap before every paid call.

**Tech Stack:** Node 22 ESM (`.mjs` — repo has no `"type":"module"`), `ws@^8.19`, `https-proxy-agent@^7.0.6` (both already installed in the worktree's `node_modules`), `node --test`, ffmpeg/ffprobe (`/usr/bin/ffmpeg`), Python 3 venv with `onnx-asr[cpu,hub]`, `jiwer`, `requests`.

## Global Constraints

- **PRIVACY (hard rules):** the corpus audio and everything derived from it (transcripts, gold, excerpt lists with quotes, speaker names) is PRIVATE. ALL eval outputs live under `/tmp/stt-eval/` — NEVER inside the repo. No transcript text, speaker names, or key material in committed files or commit messages. Committed harness docs may contain counts/metrics methodology only.
- **Corpus:** `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts` (~40 session MP3s, 44–443MB, mono; sibling `*_Transcript_Named.txt`/`*_Transcript_Raw.txt` references in format `Speaker A (48s - 49s):\ntext`). Referenced via env var `STT_EVAL_AUDIO_DIR` defaulting to that path. Filenames contain `&`, spaces, parens, en-dashes — **never** build shell strings from them; always `execFile` with array args. The mount is slow: copy the 3 MP3 excerpts to `/tmp/stt-eval/audio/` ONCE (stream-copy) and work from there.
- **Reference transcripts are Google-Meet-era machine ASR** — one adjudication voice, NOT ground truth.
- **Providers under test (exactly these four):** `gpt-realtime-whisper` (gateway WS), Deepgram `nova-3` (batch for accuracy, streaming for latency), `parakeet-tdt-0.6b-v3` (local onnx-asr), `nemotron-speech-streaming-en` (local onnx-asr; documented N/A allowed if onnx-asr can't load it — do not sink hours). EXCLUDED: gpt-4o-transcribe (any variant), whisper-1, local Whisper.
- **OpenAI auth is via the OneCLI gateway ONLY.** There is deliberately NO `OPENAI_API_KEY` in the env. Dashboard `http://127.0.0.1:10254`: `GET /v1/agents` → default agent's `accessToken` (`aoc_...`); `GET /v1/container-config` → `caCertificate` PEM. Proxy `http://x:<token>@127.0.0.1:10255`. Authorization header value the repo actually uses is **`Bearer onecli-managed`** (repo-verified in `electron/audio/`; the spec's `placeholder-onecli` is a stale name — the gateway proxy injects real auth, the header just must be present). Never print/log `aoc_` tokens — scrub all errors/logs.
- **Deepgram key:** `DEEPGRAM_API_KEY` inside `~/.iago-stt-eval-keys.env` (0600, exists). Read at runtime; never print or copy it.
- **BUDGET: hard cap $5.00 total.** Prices (validated 2026-07-28): gpt-realtime-whisper $0.017/audio-min; nova-3 $0.0077/audio-min (English Monolingual LIST rate, used cap-safe for batch and streaming — a $0.0048/min limited-time promo exists but the ledger must never rely on promos); locals $0; judge (gpt-5.6-sol standard tier: $5/M input, $30/M output, reasoning tokens billed as output and INCLUDED in `usage.completion_tokens`) estimated at env-overridable `STT_EVAL_JUDGE_USD_PER_MTOK_IN=5.00` / `..._OUT=30.00`. Every paid script MUST call the spend ledger's `assertBudget()` before spending and `addSpend()` after. Actual spend is printed in the report.
- **FORBIDDEN:** `npm run dist`, `npm start`, plain `npm test` (never terminates in WSL), committing anything derived from the private audio, printing key material or `aoc_` tokens.
- **Tests:** unit-ish sanity ONLY (this is tooling, not product code): `node --test "tools/stt-eval/__tests__/*.test.mjs"` for pure Node helpers, and `--selftest` flags on the two Python scripts (WER normalization + gold-adjudication prompt assembly on tiny synthetic strings). NO repo guard-test ceremony; the exclude-and-baseline npm-test protocol is NOT required. No repo TS files may be touched (then `tsc` is moot; final task verifies none were).
- **Commits:** conventional commits, each with the Amplifier co-author trailer:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- **`docs/` is gitignored** in this repo — this plan file itself needs `git add -f`. The harness README lives at `tools/stt-eval/README.md` and is the only end-user markdown doc for this feature.
- **Output-dir env override:** every script computes its output root as `process.env.STT_EVAL_OUT || '/tmp/stt-eval'` (Node) / `os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval")` (Python) so tests can point at a temp dir. Referred to below as `$OUT`.

### The `/tmp/stt-eval` file contract (single source of truth)

```
$OUT/
├── audio/
│   ├── manifest.json                     # see schema below
│   ├── clip{1,2,3}.mp3                   # 15-min stream-copied excerpts (source minutes 10-25)
│   ├── clip{1,2,3}.o0.d900.r24000.pcm    # raw s16le mono 24kHz (GRW + DG streaming)
│   └── clip{1,2,3}.16k.wav               # mono 16kHz WAV (local models)
├── reference/clip{1,2,3}.source.txt      # copied Google reference transcript (full session)
├── transcripts/<provider>/<clipId>.segments.jsonl   # lines: {"startS":n,"endS":n,"text":s}  (clip-local seconds)
├── transcripts/<provider>/<clipId>.txt              # full text, segments joined with "\n"
├── transcripts/<provider>/<clipId>.meta.json        # {"audioSeconds":n,"wallSeconds":n,"rtf"?:n,"na"?:"reason"}
├── traces/<provider>-<mode>-<clipId>.jsonl          # latency event traces (schema in Tasks 5/6)
├── gold/<clipId>.windows.jsonl           # {"window":k,"startS":n,"endS":n,"text":s}
├── gold/<clipId>.gold.txt
├── gold/cache/<sha256>.json              # {"text":s,"promptTokens":n,"completionTokens":n}
├── smoke/...                             # smoke-run outputs (never read by real stages)
└── report.md
```

**Spend ledger location (durability rule):** the ledger enforcing the hard $5 cap does
NOT live under /tmp — a /tmp wipe (WSL restart with stock tmpfiles config) must never
reset the cap or destroy the spend history. Canonical path:
`~/.local/state/stt-eval/spend.jsonl` (`{"tWall":ms,"leg":s,"estUsd":n,...}` lines).
When `STT_EVAL_OUT` is set (tests), the ledger moves to `$OUT/spend.jsonl` so tests stay
sandboxed. Node (`lib/spend.mjs`) and Python (adjudicate.py / make_report.py) implement
the same rule.

`manifest.json` schema (written by `extract-clips.mjs`, read by everything else):

```json
{
  "createdAt": "ISO8601",
  "clips": [
    {
      "clipId": "clip1",
      "sourceMp3": "/mnt/d/.../<name>.mp3",
      "sourceOffsetS": 600,
      "durationS": 900,
      "mp3": "/tmp/stt-eval/audio/clip1.mp3",
      "pcm24k": "/tmp/stt-eval/audio/clip1.o0.d900.r24000.pcm",
      "wav16k": "/tmp/stt-eval/audio/clip1.16k.wav",
      "referenceTxt": "/tmp/stt-eval/reference/clip1.source.txt"
    }
  ]
}
```

Provider directory names (fixed): `grw`, `deepgram`, `parakeet`, `nemotron`. Modes: `accuracy`, `latency` (GRW), `batch`, `stream` (Deepgram). Adjudication window size: **180 s** (5 windows per clip — divides evenly by GRW's 9 s commits, Deepgram's 30 s buckets, and locals' 30 s chunks).

## File Structure

```
tools/stt-eval/
├── .gitignore                # "results/" (pre-existing; kept as belt-and-braces)
├── README.md                 # Task 10
├── setup.sh                  # Task 7: venv + env sanity checks
├── extract-clips.mjs         # Task 4: select 3 era-spread sessions, extract excerpts, manifest
├── run-grw.mjs               # Task 5: gpt-realtime-whisper WS provider (accuracy + latency)
├── run-deepgram.mjs          # Task 6: nova-3 batch + streaming
├── lib/
│   ├── audio.mjs             # PRE-EXISTING, reused as-is (ffmpeg mp3→PCM w/ param-keyed cache)
│   ├── pacer.mjs             # PRE-EXISTING, reused as-is (real-time paced PCM chunk delivery)
│   ├── gateway.mjs           # Task 3: OneCLI gateway token/CA/proxy + scrubbing + --probe
│   └── spend.mjs             # Task 2: budget ledger
├── py/
│   ├── run_locals.py         # Task 7: parakeet + nemotron via onnx-asr (30s chunking, RTF)
│   ├── adjudicate.py         # Task 8: reference parse, windows, judge calls, cache, --selftest
│   └── make_report.py        # Task 9: jiwer WER, proper-noun recall, latency, cost, report.md, --selftest
└── __tests__/
    ├── pacer.test.mjs        # PRE-EXISTING, kept
    ├── spend.test.mjs        # Task 2
    ├── gateway.test.mjs      # Task 3 (scrub() only — no network in tests)
    ├── clips.test.mjs        # Task 4 (pure selection fns)
    └── committer.test.mjs    # Task 5 (periodic commit guard)
```

**Pre-existing modules being reused (exact interfaces — do not modify):**

```js
// lib/audio.mjs — ffmpeg extraction with file cache. Cache hit = non-empty file at
// cachePath (metadata-blind), so cachePath MUST encode offset/duration/rate (ours do).
export async function extractClipPcm({ mp3Path, offsetS, durationS, rate, cachePath }) // -> Promise<Buffer> raw s16le mono

// lib/pacer.mjs — absolute-deadline pacing, 100ms chunks of rate*chunkMs/1000*2 bytes.
// pace is a speed multiplier (pace=8 → 8x faster than real time). onChunk is awaited
// (back-pressure). audioMs is the AUDIO timeline, not wall clock.
export async function streamPcm(pcm, { rate, pace = 1.0, chunkMs = 100, onChunk }) // onChunk(chunkBuf, audioMs)
```

---

### Task 1: Prune old-scope modules; keep the reused core

The branch carries old-scope code. Keep `lib/audio.mjs`, `lib/pacer.mjs`, `__tests__/pacer.test.mjs`, `.gitignore`. Remove the rest (the new scope replaces WER with jiwer, corpus selection with era-spread selection, silence endpointing with the user-approved periodic ~9 s committer, and the reference parser moves to Python).

**Files:**
- Delete: `tools/stt-eval/lib/args.mjs`, `tools/stt-eval/lib/corpus.mjs`, `tools/stt-eval/lib/referenceParser.mjs`, `tools/stt-eval/lib/wer.mjs`, `tools/stt-eval/lib/commitGuard.mjs`
- Delete: `tools/stt-eval/__tests__/args.test.mjs`, `tools/stt-eval/__tests__/corpus.test.mjs`, `tools/stt-eval/__tests__/referenceParser.test.mjs`, `tools/stt-eval/__tests__/wer.test.mjs`, `tools/stt-eval/__tests__/commitGuard.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: a tree containing only `lib/audio.mjs`, `lib/pacer.mjs`, `__tests__/pacer.test.mjs`, `.gitignore` (interfaces quoted above), for all later tasks.

- [ ] **Step 1: Remove the old-scope files**

```bash
cd /home/dan/code/iago/.worktrees/stt-eval-harness
git rm tools/stt-eval/lib/args.mjs tools/stt-eval/lib/corpus.mjs \
       tools/stt-eval/lib/referenceParser.mjs tools/stt-eval/lib/wer.mjs \
       tools/stt-eval/lib/commitGuard.mjs \
       tools/stt-eval/__tests__/args.test.mjs tools/stt-eval/__tests__/corpus.test.mjs \
       tools/stt-eval/__tests__/referenceParser.test.mjs tools/stt-eval/__tests__/wer.test.mjs \
       tools/stt-eval/__tests__/commitGuard.test.mjs
```

- [ ] **Step 2: Verify the kept tests still pass**

Run: `node --test "tools/stt-eval/__tests__/*.test.mjs"`
Expected: PASS — 2 tests (pacer), 0 failures. (One pacer test is wall-clock-based; if it flakes, rerun once before investigating.)

- [ ] **Step 3: Verify `ws` and `https-proxy-agent` resolve from the worktree**

Run: `node -e "import('ws').then(()=>import('https-proxy-agent')).then(()=>console.log('deps OK'))"`
Expected: `deps OK` (the worktree has its own `node_modules`). If it fails: `ln -s /home/dan/code/iago/node_modules node_modules` in the worktree root (gitignored) and re-run.

- [ ] **Step 4: Commit**

```bash
git commit -m "refactor(stt-eval): prune old-scope modules, keep audio+pacer core

The eval was re-scoped (4 providers incl. local ONNX models, LLM-adjudicated
gold, jiwer WER, in-recipe run). args/corpus/referenceParser/wer/commitGuard
belonged to the old scope and are replaced by new modules in follow-up commits.

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 2: Budget ledger (`lib/spend.mjs`)

**Files:**
- Create: `tools/stt-eval/lib/spend.mjs`
- Test: `tools/stt-eval/__tests__/spend.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces (used by Tasks 5, 6, 8):
  - `outRoot(): string` — `$STT_EVAL_OUT || '/tmp/stt-eval'`
  - `totalSpendUsd(): number`
  - `assertBudget(nextUsd: number, leg: string): void` — throws `Error("BUDGET STOP: ...")` if total+next > 5.00
  - `addSpend(entry: object): void` — appends `{tWall, ...entry}` JSON line to the ledger (durable `~/.local/state/stt-eval/spend.jsonl`, or `$OUT/spend.jsonl` when `STT_EVAL_OUT` is set — see the durability rule in Global Constraints)
  - constants `BUDGET_USD = 5.0`, `GRW_USD_PER_MIN = 0.017`, `DG_USD_PER_MIN = 0.0077`

- [ ] **Step 1: Write the failing test**

```js
// tools/stt-eval/__tests__/spend.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('spend ledger accumulates and enforces the $5 cap', async () => {
  process.env.STT_EVAL_OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-eval-test-'));
  const { totalSpendUsd, addSpend, assertBudget, BUDGET_USD } = await import('../lib/spend.mjs');
  assert.equal(totalSpendUsd(), 0);
  addSpend({ leg: 'a', estUsd: 2.0 });
  addSpend({ leg: 'b', estUsd: 2.5 });
  assert.equal(totalSpendUsd(), 4.5);
  assertBudget(0.4, 'ok-leg'); // 4.9 <= 5.0 — must not throw
  assert.throws(() => assertBudget(0.6, 'too-much'), /BUDGET STOP/);
  assert.equal(BUDGET_USD, 5.0);
  delete process.env.STT_EVAL_OUT;
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/spend.test.mjs`
Expected: FAIL — `Cannot find module .../lib/spend.mjs`

- [ ] **Step 3: Write the implementation**

```js
// tools/stt-eval/lib/spend.mjs
// Append-only budget ledger. Every paid leg MUST assertBudget() before and addSpend() after.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUDGET_USD = 5.0;
export const GRW_USD_PER_MIN = 0.017;
export const DG_USD_PER_MIN = 0.0077; // nova-3 English LIST rate (cap-safe; promo rates exist but are limited-time)

export function outRoot() {
  return process.env.STT_EVAL_OUT || '/tmp/stt-eval';
}

// Durable-ledger rule: the $5-cap ledger lives OFF /tmp (a /tmp wipe must never reset
// the cap or the spend history); STT_EVAL_OUT (tests) sandboxes it instead.
function spendPath() {
  if (process.env.STT_EVAL_OUT) return path.join(process.env.STT_EVAL_OUT, 'spend.jsonl');
  return path.join(os.homedir(), '.local', 'state', 'stt-eval', 'spend.jsonl');
}

export function totalSpendUsd() {
  if (!fs.existsSync(spendPath())) return 0;
  return fs.readFileSync(spendPath(), 'utf8')
    .split('\n').filter(Boolean)
    .map((l) => JSON.parse(l).estUsd || 0)
    .reduce((a, b) => a + b, 0);
}

export function assertBudget(nextUsd, leg) {
  const total = totalSpendUsd();
  if (total + nextUsd > BUDGET_USD) {
    throw new Error(
      `BUDGET STOP: leg "${leg}" would cost ~$${nextUsd.toFixed(2)} on top of ` +
      `$${total.toFixed(2)} already spent (cap $${BUDGET_USD.toFixed(2)}). Leg skipped.`);
  }
}

export function addSpend(entry) {
  fs.mkdirSync(path.dirname(spendPath()), { recursive: true });
  fs.appendFileSync(spendPath(), JSON.stringify({ tWall: Date.now(), ...entry }) + '\n');
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/spend.test.mjs`
Expected: PASS — 1 test, 0 failures.

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/spend.mjs tools/stt-eval/__tests__/spend.test.mjs
git commit -m "feat(stt-eval): append-only spend ledger with hard \$5 budget cap

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 3: OneCLI gateway client (`lib/gateway.mjs`) + live probe

**Files:**
- Create: `tools/stt-eval/lib/gateway.mjs`
- Test: `tools/stt-eval/__tests__/gateway.test.mjs` (pure `scrub()` only — no network in tests)

**Interfaces:**
- Consumes: `ws`, `https-proxy-agent` from `node_modules`.
- Produces (used by Task 5; the Python side re-implements the same two GETs itself):
  - `scrub(s: any): string` — replaces `aoc_...` tokens with `aoc_***`
  - `getGatewayContext(): Promise<{token: string, ca: string, proxyUrl: string}>`
  - `buildWsOptions(ctx): object` — ws options `{agent, family:4, handshakeTimeout:15000, headers:{Authorization:'Bearer onecli-managed'}}` with `agent.options.ca` set post-construction (**load-bearing** — HttpsProxyAgent ignores a `ca` constructor option for the tunneled TLS)
  - CLI: `node tools/stt-eval/lib/gateway.mjs --probe` — fetches context, opens the transcription WS, waits for `session.created`, prints `GATEWAY PROBE OK`, exits 0.

- [ ] **Step 1: Write the failing test**

```js
// tools/stt-eval/__tests__/gateway.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub } from '../lib/gateway.mjs';

test('scrub removes aoc_ tokens from strings and Errors', () => {
  assert.equal(scrub('proxy http://x:aoc_AbC-12_x9@host'), 'proxy http://x:aoc_***@host');
  assert.equal(scrub(new Error('bad token aoc_ZZZZ99 rejected').message), 'bad token aoc_*** rejected');
  assert.equal(scrub('no secrets here'), 'no secrets here');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/gateway.test.mjs`
Expected: FAIL — `Cannot find module .../lib/gateway.mjs`

- [ ] **Step 3: Write the implementation**

```js
// tools/stt-eval/lib/gateway.mjs
// OneCLI gateway plumbing for OpenAI access. There is deliberately NO
// OPENAI_API_KEY in this environment — if the gateway is down, FAIL LOUDLY.
// Never log aoc_ tokens: pass every error/message through scrub().
import { HttpsProxyAgent } from 'https-proxy-agent';

const DASHBOARD = process.env.STT_EVAL_GATEWAY_URL || 'http://127.0.0.1:10254';
const PROXY = process.env.STT_EVAL_GATEWAY_PROXY || 'http://127.0.0.1:10255';

export function scrub(s) {
  return String(s).replace(/aoc_[A-Za-z0-9._-]+/g, 'aoc_***');
}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`OneCLI gateway unreachable at ${url} (is OneCLI running?): ${scrub(e.message)}`);
  }
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  return res.json();
}

export async function getGatewayContext() {
  const agents = await getJson(`${DASHBOARD}/v1/agents`);
  const agent = (Array.isArray(agents) ? agents : []).find((a) => a.isDefault) ?? agents[0];
  if (!agent?.accessToken?.startsWith('aoc_')) {
    throw new Error('OneCLI gateway: /v1/agents returned no usable accessToken');
  }
  const cfg = await getJson(`${DASHBOARD}/v1/container-config`);
  if (!cfg?.caCertificate) {
    throw new Error('OneCLI gateway: /v1/container-config returned no caCertificate');
  }
  return { token: agent.accessToken, ca: cfg.caCertificate, proxyUrl: PROXY };
}

export function buildWsOptions(ctx) {
  const u = new URL(ctx.proxyUrl);
  u.username = 'x';
  u.password = ctx.token;
  const agent = new HttpsProxyAgent(u.toString());
  agent.options.ca = ctx.ca; // load-bearing: must be set post-construction
  return {
    agent,
    family: 4,
    handshakeTimeout: 15000,
    headers: { Authorization: 'Bearer onecli-managed' },
  };
}

// --- CLI probe -------------------------------------------------------------
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href
    && process.argv.includes('--probe')) {
  const { default: WebSocket } = await import('ws');
  try {
    const ctx = await getGatewayContext();
    console.log(`gateway context OK (token ${scrub(ctx.token)}, CA ${ctx.ca.length} bytes)`);
    const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', buildWsOptions(ctx));
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for session.created')), 20000);
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString());
        if (msg.type === 'session.created') { clearTimeout(t); resolve(); }
        if (msg.type === 'error') { clearTimeout(t); reject(new Error(scrub(JSON.stringify(msg.error)))); }
      });
      ws.on('error', (e) => { clearTimeout(t); reject(new Error(scrub(e.message))); });
    });
    ws.close();
    console.log('GATEWAY PROBE OK');
  } catch (e) {
    console.error(`GATEWAY PROBE FAILED: ${scrub(e.message)}`);
    process.exit(1);
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/gateway.test.mjs`
Expected: PASS — 1 test, 0 failures.

- [ ] **Step 5: Live probe against the running gateway**

Run: `node tools/stt-eval/lib/gateway.mjs --probe`
Expected output (exactly two lines, no raw token):
```
gateway context OK (token aoc_***, CA <n> bytes)
GATEWAY PROBE OK
```
If it fails with "gateway unreachable": OneCLI isn't running — STOP and report (do not hunt for API keys; there are none).

- [ ] **Step 6: Commit**

```bash
git add tools/stt-eval/lib/gateway.mjs tools/stt-eval/__tests__/gateway.test.mjs
git commit -m "feat(stt-eval): OneCLI gateway client with token scrubbing and live probe

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 4: Clip selection + extraction (`extract-clips.mjs`) — includes the LIVE extraction run

Selects 3 era-spread sessions deterministically (first / middle / last of the date-sorted paired corpus), stream-copies the minute-10-to-25 excerpt of each to `/tmp` ONCE (slow mount), transcodes locally, copies the reference transcripts, writes `manifest.json`.

**Files:**
- Create: `tools/stt-eval/extract-clips.mjs`
- Test: `tools/stt-eval/__tests__/clips.test.mjs`

**Interfaces:**
- Consumes: `extractClipPcm` from `lib/audio.mjs` (signature in File Structure section).
- Produces:
  - pure fns (tested): `extractDateKey(name): string|null`, `pairSessions(fileNames): Array<{dateKey, mp3, transcript}>` (sorted by dateKey; transcript preference `_Transcript_Named.txt` > `_Transcript_Raw.txt`), `candidateOrder(n): [number[], number[], number[]]` (per-slot preference orders: ascending, from-middle, descending)
  - CLI: `node tools/stt-eval/extract-clips.mjs` — idempotent; skips work whose output file already exists.
  - `$OUT/audio/manifest.json` + audio files + `$OUT/reference/clipN.source.txt` per the file contract.

- [ ] **Step 1: Write the failing test**

```js
// tools/stt-eval/__tests__/clips.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractDateKey, pairSessions, candidateOrder } from '../extract-clips.mjs';

test('extractDateKey normalizes separators, tolerates hyphen dates', () => {
  assert.equal(extractDateKey('D&D 2023_04_15 19_02 – Session.mp3'), '2023_04_15_19_02');
  assert.equal(extractDateKey('D&D 2023-04-15 19_02 Session_Transcript_Named.txt'), '2023_04_15_19_02');
  assert.equal(extractDateKey('no date here.mp3'), null);
});

test('pairSessions pairs mp3s with preferred transcript variant, sorted by date', () => {
  const pairs = pairSessions([
    'B 2024_01_05 18_00.mp3',
    'B 2024_01_05 18_00_Transcript_Raw.txt',
    'A 2023_04_15 19_02.mp3',
    'A 2023_04_15 19_02_Transcript_Raw.txt',
    'A 2023_04_15 19_02_Transcript_Named.txt',
    'orphan 2022_02_02 20_00.mp3',
  ]);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].dateKey, '2023_04_15_19_02');
  assert.equal(pairs[0].transcript, 'A 2023_04_15 19_02_Transcript_Named.txt');
  assert.equal(pairs[1].transcript, 'B 2024_01_05 18_00_Transcript_Raw.txt');
});

test('candidateOrder spreads slots across eras: first, middle, last', () => {
  const [a, b, c] = candidateOrder(7);
  assert.equal(a[0], 0);
  assert.equal(b[0], 3);
  assert.equal(c[0], 6);
  assert.deepEqual(c, [6, 5, 4, 3, 2, 1, 0]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/clips.test.mjs`
Expected: FAIL — `Cannot find module .../extract-clips.mjs`

- [ ] **Step 3: Write the implementation**

```js
// tools/stt-eval/extract-clips.mjs
// Deterministic 3-clip selection + one-time extraction to $OUT/audio.
// PRIVACY: source paths/filenames may contain private names — they go only to
// $OUT (never into the repo or commit messages).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { extractClipPcm } from './lib/audio.mjs';
import { outRoot } from './lib/spend.mjs';

const pExecFile = promisify(execFile);
const OFFSET_S = 600;   // skip first 10 min (joining noise buffer, per approved design)
const DURATION_S = 900; // 15-minute excerpts
const MIN_SOURCE_S = OFFSET_S + DURATION_S + 60; // need >= 26 min of audio

export function extractDateKey(name) {
  const m = name.match(/(\d{4})[_-](\d{2})[_-](\d{2})[ _](\d{2})[_-](\d{2})/);
  return m ? `${m[1]}_${m[2]}_${m[3]}_${m[4]}_${m[5]}` : null;
}

const TRANSCRIPT_PREFERENCE = ['_Transcript_Named.txt', '_Transcript_Raw.txt'];

export function pairSessions(fileNames) {
  const byKey = new Map();
  for (const name of fileNames) {
    const key = extractDateKey(name);
    if (!key) continue;
    const entry = byKey.get(key) ?? { dateKey: key };
    if (name.toLowerCase().endsWith('.mp3')) entry.mp3 = name;
    else {
      const rank = TRANSCRIPT_PREFERENCE.findIndex((s) => name.endsWith(s));
      if (rank !== -1 && (entry.tRank === undefined || rank < entry.tRank)) {
        entry.transcript = name;
        entry.tRank = rank;
      }
    }
    byKey.set(key, entry);
  }
  return [...byKey.values()]
    .filter((e) => e.mp3 && e.transcript)
    .sort((x, y) => x.dateKey.localeCompare(y.dateKey))
    .map(({ dateKey, mp3, transcript }) => ({ dateKey, mp3, transcript }));
}

export function candidateOrder(n) {
  const asc = Array.from({ length: n }, (_, i) => i);
  const mid = Math.floor(n / 2);
  const fromMid = asc.map((i) => (mid + i) % n);
  const desc = [...asc].reverse();
  return [asc, fromMid, desc];
}

async function probeDurationS(file) {
  const { stdout } = await pExecFile('ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return parseFloat(stdout.trim());
}

async function main() {
  const corpusDir = process.env.STT_EVAL_AUDIO_DIR
    || '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts';
  const OUT = outRoot();
  const audioDir = path.join(OUT, 'audio');
  const refDir = path.join(OUT, 'reference');
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });

  const pairs = pairSessions(fs.readdirSync(corpusDir));
  if (pairs.length < 3) throw new Error(`corpus at ${corpusDir}: only ${pairs.length} paired sessions`);

  // Pick one session per era slot, first candidate long enough, all distinct.
  const slots = candidateOrder(pairs.length);
  const chosen = [];
  for (const order of slots) {
    let picked = null;
    for (const idx of order) {
      if (chosen.some((c) => c.idx === idx)) continue;
      const p = pairs[idx];
      const dur = await probeDurationS(path.join(corpusDir, p.mp3));
      if (dur >= MIN_SOURCE_S) { picked = { idx, ...p, sourceDurationS: dur }; break; }
      console.log(`skip (too short: ${Math.round(dur)}s): index ${idx}`);
    }
    if (!picked) throw new Error('no eligible session for a slot (need >=26 min of audio)');
    chosen.push(picked);
  }

  const clips = [];
  for (let i = 0; i < 3; i++) {
    const clipId = `clip${i + 1}`;
    const src = path.join(corpusDir, chosen[i].mp3);
    const mp3 = path.join(audioDir, `${clipId}.mp3`);
    const pcm24k = path.join(audioDir, `${clipId}.o0.d${DURATION_S}.r24000.pcm`);
    const wav16k = path.join(audioDir, `${clipId}.16k.wav`);
    const referenceTxt = path.join(refDir, `${clipId}.source.txt`);

    if (!fs.existsSync(mp3) || fs.statSync(mp3).size === 0) {
      console.log(`${clipId}: stream-copying ${DURATION_S}s @ ${OFFSET_S}s from slow mount...`);
      await pExecFile('ffmpeg', ['-nostdin', '-v', 'error', '-ss', String(OFFSET_S),
        '-t', String(DURATION_S), '-i', src, '-c', 'copy', '-y', mp3]);
    }
    // 24kHz raw PCM (GRW + Deepgram streaming). Cache path encodes offset/dur/rate.
    await extractClipPcm({ mp3Path: mp3, offsetS: 0, durationS: DURATION_S, rate: 24000, cachePath: pcm24k });
    if (!fs.existsSync(wav16k) || fs.statSync(wav16k).size === 0) {
      await pExecFile('ffmpeg', ['-nostdin', '-v', 'error', '-i', mp3,
        '-ac', '1', '-ar', '16000', '-y', wav16k]);
    }
    if (!fs.existsSync(referenceTxt)) {
      fs.copyFileSync(path.join(corpusDir, chosen[i].transcript), referenceTxt);
    }
    clips.push({ clipId, sourceMp3: src, sourceOffsetS: OFFSET_S, durationS: DURATION_S,
                 mp3, pcm24k, wav16k, referenceTxt });
    console.log(`${clipId}: ready (source era ${chosen[i].dateKey})`);
  }
  fs.writeFileSync(path.join(audioDir, 'manifest.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), clips }, null, 2));
  console.log(`manifest written: ${path.join(audioDir, 'manifest.json')}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/clips.test.mjs`
Expected: PASS — 3 tests, 0 failures.

- [ ] **Step 5: Run the LIVE extraction (the once-at-start corpus copy)**

Run: `node tools/stt-eval/extract-clips.mjs` (allow several minutes — Google Drive mount is slow; if it exceeds a shell timeout, re-run: it is idempotent and resumes from cached files)
Expected: three `clipN: ready (source era ...)` lines + `manifest written: /tmp/stt-eval/audio/manifest.json`.

- [ ] **Step 6: Sanity-check the extracted audio**

Run: `ls -l /tmp/stt-eval/audio/ && python3 -c "import json;m=json.load(open('/tmp/stt-eval/audio/manifest.json'));print(len(m['clips']),'clips');import os;[print(c['clipId'],os.path.getsize(c['pcm24k'])) for c in m['clips']]"`
Expected: 3 clips; each `.pcm` file ≈ 43,200,000 bytes (900 s × 24000 Hz × 2 B). Each `.16k.wav` ≈ 28.8 MB. If a `.pcm` is far smaller, the source excerpt was short — delete that clip's files, investigate the source with ffprobe, and re-run.

- [ ] **Step 7: Verify nothing under /tmp leaked into the repo, then commit**

Run: `git status --porcelain` — expect ONLY `extract-clips.mjs` and `clips.test.mjs` changes.

```bash
git add tools/stt-eval/extract-clips.mjs tools/stt-eval/__tests__/clips.test.mjs
git commit -m "feat(stt-eval): era-spread clip selection and one-time excerpt extraction

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 5: gpt-realtime-whisper provider (`run-grw.mjs`) + live 60 s smoke

Standalone minimal WS client with the SAME session shape as `electron/audio/OpenAIStreamingSTT.ts` (repo-verified): `session.update` with `type:'transcription'`, `audio/pcm` rate 24000, `delay:'low'`, `language:'en'`, `noise_reduction:{type:'near_field'}`, NO `turn_detection`; manual `input_audio_buffer.commit` every 9 s of audio (user-approved ~8–10 s VAD-cadence emulation) with a ≥100 ms commit guard.

**Files:**
- Create: `tools/stt-eval/run-grw.mjs`
- Test: `tools/stt-eval/__tests__/committer.test.mjs`

**Interfaces:**
- Consumes: `getGatewayContext`, `buildWsOptions`, `scrub` (Task 3); `streamPcm` (lib/pacer.mjs); `assertBudget`, `addSpend`, `outRoot`, `GRW_USD_PER_MIN` (Task 2); `$OUT/audio/manifest.json` (Task 4).
- Produces:
  - `makeCommitter({intervalMs=9000, minCommitMs=100}): {onAppend(chunkMs): 'commit'|null, flush(): 'commit'|null}` (exported, tested)
  - CLI: `node tools/stt-eval/run-grw.mjs --clip clip1 --mode accuracy [--pace 8] [--maxSeconds 60] [--force]`
    - mode `accuracy`: default pace 8; mode `latency`: forces pace 1
    - `--maxSeconds N` = smoke: slices the PCM and writes under `$OUT/smoke/` instead
    - idempotent (BOTH modes): skips if that mode's `segments.jsonl` exists unless `--force`
  - Outputs: accuracy -> `$OUT/transcripts/grw/<clipId>.{segments.jsonl,txt,meta.json}`; latency -> `$OUT/transcripts/grw-latency/<clipId>.{...}` (mode-scoped so the pace-1 latency leg never overwrites the pace-8 accuracy artifacts consumed by Task 8 and the pace guard); traces -> `$OUT/traces/grw-<mode>-<clipId>.jsonl`
  - Trace line schema (consumed by Task 9): `{"tWall":ms,"type":"send","audioMs":n}` | `{"tWall","type":"commit","audioMs":n}` | `{"tWall","type":"delta","itemId":s}` | `{"tWall","type":"committed","itemId":s}` | `{"tWall","type":"completed","itemId":s}` | `{"tWall","type":"failed","itemId":s}` | `{"tWall","type":"nack","audioMs":n}` (Task 9's latency stats read only the first five types; `failed`/`nack` are additive diagnostics)

- [ ] **Step 1: Write the failing test**

```js
// tools/stt-eval/__tests__/committer.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCommitter } from '../run-grw.mjs';

test('committer fires every 9s of audio and guards the 100ms floor on flush', () => {
  const c = makeCommitter();
  let commits = 0;
  for (let i = 0; i < 270; i++) if (c.onAppend(100) === 'commit') commits++; // 27s audio
  assert.equal(commits, 3); // at 9s, 18s, 27s
  assert.equal(c.flush(), null); // 0ms since last commit — below the 100ms guard
  c.onAppend(100);
  assert.equal(c.flush(), 'commit'); // 100ms appended — at the guard floor
  const d = makeCommitter();
  d.onAppend(90);
  assert.equal(d.flush(), null); // 90ms < 100ms guard — never commit
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/committer.test.mjs`
Expected: FAIL — `Cannot find module .../run-grw.mjs`

- [ ] **Step 3: Write the implementation**

```js
// tools/stt-eval/run-grw.mjs
// gpt-realtime-whisper via the OneCLI gateway. Session shape mirrors
// electron/audio/OpenAIStreamingSTT.ts exactly (repo-verified). Manual commits
// every ~9s of audio emulate iago's VAD cadence; >=100ms commit guard.
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { getGatewayContext, buildWsOptions, scrub } from './lib/gateway.mjs';
import { streamPcm } from './lib/pacer.mjs';
import { outRoot, assertBudget, addSpend, GRW_USD_PER_MIN } from './lib/spend.mjs';

const RATE = 24000;

export function makeCommitter({ intervalMs = 9000, minCommitMs = 100 } = {}) {
  let sinceCommit = 0;
  return {
    onAppend(chunkMs) {
      sinceCommit += chunkMs;
      if (sinceCommit >= intervalMs) { sinceCommit = 0; return 'commit'; }
      return null;
    },
    flush() {
      if (sinceCommit >= minCommitMs) { sinceCommit = 0; return 'commit'; }
      return null;
    },
  };
}

function parseArgs(argv) {
  const a = { clip: null, mode: 'accuracy', pace: null, maxSeconds: null, force: false };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--clip') a.clip = argv[++i];
    else if (v === '--mode') a.mode = argv[++i];
    else if (v === '--pace') a.pace = Number(argv[++i]);
    else if (v === '--maxSeconds') a.maxSeconds = Number(argv[++i]);
    else if (v === '--force') a.force = true;
    else throw new Error(`unknown flag ${v}`);
  }
  if (!a.clip) throw new Error('--clip required (e.g. --clip clip1)');
  if (!['accuracy', 'latency'].includes(a.mode)) throw new Error('--mode accuracy|latency');
  if (a.pace === null) a.pace = a.mode === 'latency' ? 1 : 8;
  if (a.mode === 'latency') a.pace = 1; // latency leg is always real-time
  return a;
}

async function main() {
  const args = parseArgs(process.argv);
  const OUT = outRoot();
  const smoke = args.maxSeconds !== null;
  // Mode-scoped output dirs: the latency leg must NEVER overwrite the accuracy
  // artifacts (Task 8 adjudication and the Step 2b pace guard read transcripts/grw/,
  // which stays pace-8 accuracy output only).
  const grwDir = args.mode === 'latency' ? 'grw-latency' : 'grw';
  const outDir = path.join(smoke ? path.join(OUT, 'smoke') : OUT, 'transcripts', grwDir);
  const traceDir = path.join(smoke ? path.join(OUT, 'smoke') : OUT, 'traces');
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(traceDir, { recursive: true });
  const segPath = path.join(outDir, `${args.clip}.segments.jsonl`);
  if (fs.existsSync(segPath) && !args.force) {
    console.log(`grw ${args.clip}: output exists, skipping (use --force to redo)`);
    return;
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'audio', 'manifest.json'), 'utf8'));
  const clip = manifest.clips.find((c) => c.clipId === args.clip);
  if (!clip) throw new Error(`clip ${args.clip} not in manifest`);
  let pcm = fs.readFileSync(clip.pcm24k);
  if (smoke) pcm = pcm.subarray(0, RATE * 2 * args.maxSeconds);
  const audioMin = pcm.length / (RATE * 2) / 60;
  const estUsd = audioMin * GRW_USD_PER_MIN;
  const leg = `grw-${args.mode}-${args.clip}${smoke ? '-smoke' : ''}`;
  assertBudget(estUsd, leg);

  const ctx = await getGatewayContext();
  const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', buildWsOptions(ctx));
  const tracePath = path.join(traceDir, `grw-${args.mode}-${args.clip}.jsonl`);
  // Trace goes to a .partial temp path and is renamed to the final path only on full
  // success (same pattern as run-deepgram.mjs): idempotency is keyed on segments.jsonl,
  // not the trace, so a failed run must never leave a truncated trace at the final path
  // for make_report.py's latency_stats() to consume as real data.
  const partialPath = `${tracePath}.partial`;
  const trace = fs.createWriteStream(partialPath);
  const tr = (o) => trace.write(JSON.stringify({ tWall: Date.now(), ...o }) + '\n');

  // Commit/segment bookkeeping (validated against the realtime spec + a live probe):
  // - transcription completions arrive OUT of order across items -> key text strictly
  //   by item_id, NEVER by arrival order (matches production OpenAIStreamingSTT.ts)
  // - a rejected commit produces an error event echoing our event_id and NO committed
  //   ack -> reconcile NACKs by event_id; never assume commits and acks pair 1:1
  // - a segment can terminate as completed | failed | missing-at-drain; anything but
  //   completed HARD-FAILS the run before any output is written
  const pendingCommits = [];   // {eventId, audioMs, tWall} awaiting committed ack (FIFO)
  const ackedCommits = [];     // {audioMs, tWall, itemId} in committed-ack order
  const nacked = [];           // rejected commits {eventId, audioMs}
  const textForItem = new Map();   // item_id -> transcript (completed only, never deltas)
  const failedItems = new Map();   // item_id -> scrubbed error
  let commitSeq = 0;
  let fatal = null;

  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'conversation.item.input_audio_transcription.delta') {
      tr({ type: 'delta', itemId: msg.item_id });
    } else if (msg.type === 'conversation.item.input_audio_transcription.completed') {
      tr({ type: 'completed', itemId: msg.item_id });
      textForItem.set(msg.item_id, msg.transcript ?? '');
    } else if (msg.type === 'conversation.item.input_audio_transcription.failed') {
      tr({ type: 'failed', itemId: msg.item_id });
      failedItems.set(msg.item_id, scrub(JSON.stringify(msg.error ?? {})));
    } else if (msg.type === 'input_audio_buffer.committed') {
      tr({ type: 'committed', itemId: msg.item_id });
      const c = pendingCommits.shift(); // committed acks arrive in commit order
      if (c) ackedCommits.push({ audioMs: c.audioMs, tWall: c.tWall, itemId: msg.item_id });
    } else if (msg.type === 'session.updated') {
      // Defensive assertion only: we OMIT turn_detection in session.update (see below),
      // and repo ground truth says manual commit is the ONLY finalization path for this
      // model. If the server ever echoes turn_detection enabled anyway, auto-commits
      // would corrupt segment boundaries - refuse to run.
      const td = msg.session?.audio?.input?.turn_detection;
      if (td != null) {
        fatal = new Error(`GRW session came back with turn_detection ENABLED (${scrub(JSON.stringify(td))}) - refusing to run`);
      }
    } else if (msg.type === 'error') {
      // A commit rejection echoes the client event_id: NACK that commit, keep going.
      const idx = pendingCommits.findIndex((c) => c.eventId === msg.error?.event_id);
      if (idx !== -1) {
        const [c] = pendingCommits.splice(idx, 1);
        nacked.push(c);
        tr({ type: 'nack', audioMs: c.audioMs });
      } else {
        fatal = new Error(`GRW server error: ${scrub(JSON.stringify(msg.error))}`);
      }
    }
  });
  ws.on('error', (e) => { fatal = new Error(scrub(e.message)); });

  const sendCommit = (audioMs) => {
    const eventId = `commit_${++commitSeq}`;
    ws.send(JSON.stringify({ type: 'input_audio_buffer.commit', event_id: eventId }));
    pendingCommits.push({ eventId, audioMs, tWall: Date.now() });
    tr({ type: 'commit', audioMs });
  };

  const committer = makeCommitter();
  // The ledger must reflect money ACTUALLY spent: once any audio has streamed to the
  // WS, real OpenAI cost was incurred whether or not the run later fails (integrity
  // gate, late fatal). Record spend exactly once on EVERY exit path for the audio
  // actually sent; failed runs are marked "failed": true so --force retries stay
  // visible against the hard $5 cap. Nothing streamed (early failure / skip) = no entry.
  let audioMsStreamed = 0;
  let spendRecorded = false;
  const recordSpend = (failed) => {
    if (spendRecorded || audioMsStreamed <= 0) return;
    spendRecorded = true;
    const streamedMin = audioMsStreamed / 60000;
    addSpend({
      leg,
      audioMin: Number(streamedMin.toFixed(2)),
      estUsd: Number((streamedMin * GRW_USD_PER_MIN).toFixed(4)),
      ...(failed ? { failed: true } : {}),
    });
  };
  try {
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: RATE },
            transcription: { model: 'gpt-realtime-whisper', language: 'en', delay: 'low' },
            noise_reduction: { type: 'near_field' },
            // turn_detection is deliberately ABSENT - NOT null. LIVE-VERIFIED ground truth
            // (docs/plans/2026-07-27-stt-gpt-realtime-whisper.md:29,258-264): sending the
            // key in ANY form (even null) is rejected with code:'invalid_value' on
            // 'session.audio.input.turn_detection' and NO session.updated ack; the key
            // must be OMITTED. Production OpenAIStreamingSTT.ts omits it too. With it
            // omitted there is no server VAD for this model; manual commit is the only
            // finalization path (which is exactly what this harness emulates).
          },
        },
      },
    }));

    const tStart = Date.now();
    await streamPcm(pcm, {
      rate: RATE, pace: args.pace, chunkMs: 100,
      onChunk: (chunk, audioMs) => {
        if (fatal) throw fatal;
        ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: chunk.toString('base64') }));
        audioMsStreamed += (chunk.length / (RATE * 2)) * 1000;
        tr({ type: 'send', audioMs });
        if (committer.onAppend(100) === 'commit') sendCommit(audioMs + 100);
      },
    });
    if (committer.flush() === 'commit') sendCommit((pcm.length / (RATE * 2)) * 1000);

    // Drain: wait until every commit is acked/nacked AND every acked item reached a
    // terminal state (completed or failed).
    const deadline = Date.now() + 90000;
    const unresolved = () =>
      pendingCommits.length > 0 ||
      ackedCommits.some((c) => !textForItem.has(c.itemId) && !failedItems.has(c.itemId));
    while (unresolved() && Date.now() < deadline) {
      if (fatal) throw fatal;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (fatal) throw fatal;
    ws.close();
    await new Promise((res, rej) => { trace.on('finish', res); trace.on('error', rej); trace.end(); });
    const wallSeconds = (Date.now() - tStart) / 1000;

    // HARD integrity gate: on ANY mismatch write NO transcript output (idempotent reruns
    // must never lock in silently-corrupt segments) and exit non-zero.
    const missing = ackedCommits.filter((c) => !textForItem.has(c.itemId) && !failedItems.has(c.itemId));
    const problems = [];
    if (commitSeq !== ackedCommits.length + nacked.length + pendingCommits.length) {
      problems.push(`commit accounting broken: ${commitSeq} sent != ${ackedCommits.length} acked + ${nacked.length} nacked + ${pendingCommits.length} pending`);
    }
    if (pendingCommits.length) problems.push(`${pendingCommits.length} commits never acked`);
    if (nacked.length) problems.push(`${nacked.length} commits rejected by the server`);
    if (failedItems.size) problems.push(`${failedItems.size} segments FAILED: ${[...failedItems.values()].slice(0, 2).join('; ')}`);
    if (missing.length) problems.push(`${missing.length} segments never completed within the 90s drain`);
    if (problems.length) {
      throw new Error(`GRW ${args.clip} integrity failure - no output written: ${problems.join(' | ')} ` +
        `(retry with --force and a lower --pace, e.g. 4)`);
    }

    // Segments: acked commit k covers (audioMs of acked commit k-1, audioMs of commit k].
    const segments = ackedCommits.map((c, k) => ({
      startS: (k === 0 ? 0 : ackedCommits[k - 1].audioMs) / 1000,
      endS: c.audioMs / 1000,
      text: textForItem.get(c.itemId),
    }));
    fs.writeFileSync(segPath, segments.map((s) => JSON.stringify(s)).join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, `${args.clip}.txt`), segments.map((s) => s.text).join('\n') + '\n');
    fs.writeFileSync(path.join(outDir, `${args.clip}.meta.json`), JSON.stringify({
      audioSeconds: pcm.length / (RATE * 2), wallSeconds, pace: args.pace, mode: args.mode,
    }, null, 2));
    fs.renameSync(partialPath, tracePath);
    recordSpend(false);
    console.log(`grw ${args.mode} ${args.clip}: ${segments.length} segments, ` +
      `${segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0)} words, ` +
      `$${estUsd.toFixed(3)}, wall ${wallSeconds.toFixed(0)}s`);
  } catch (e) {
    trace.destroy();
    try { fs.rmSync(partialPath, { force: true }); } catch {} // best-effort cleanup
    throw e;
  } finally {
    recordSpend(true); // no-op on success (already recorded) or if nothing streamed
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(scrub(e.message)); process.exit(1); });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/committer.test.mjs`
Expected: PASS — 1 test, 0 failures.

- [ ] **Step 5: Live 60 s smoke (~$0.017)**

Run: `node tools/stt-eval/run-grw.mjs --clip clip1 --mode accuracy --pace 4 --maxSeconds 60` (timeout ≥120 s)
Expected: `grw accuracy clip1: 7 segments, <n> words, $0.017, wall ~20s` — word count MUST be > 50 (15-min meeting audio talks). Inspect `/tmp/stt-eval/smoke/transcripts/grw/clip1.txt` — it must contain plausible English speech (do NOT paste its contents into any committed file or commit message).
If the WS errors at pace 4: retry with `--pace 2`. If `input_audio_buffer.commit` errors with "buffer too small": the commit guard is broken — fix before proceeding.

- [ ] **Step 6: Commit**

```bash
git add tools/stt-eval/run-grw.mjs tools/stt-eval/__tests__/committer.test.mjs
git commit -m "feat(stt-eval): gpt-realtime-whisper provider with 9s manual-commit cadence

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 6: Deepgram nova-3 provider (`run-deepgram.mjs`, batch + stream) + live smokes

Raw HTTPS/WS (no SDK — the repo's SDK lives in Electron deps; the harness stays standalone). Key read at runtime from `~/.iago-stt-eval-keys.env`; never printed.

**Files:**
- Create: `tools/stt-eval/run-deepgram.mjs`

**Interfaces:**
- Consumes: `streamPcm` (lib/pacer.mjs); spend ledger (Task 2); manifest (Task 4).
- Produces:
  - CLI: `node tools/stt-eval/run-deepgram.mjs --mode batch|stream --clip clipN [--force]`
  - batch → `$OUT/transcripts/deepgram/<clipId>.{segments.jsonl,txt,meta.json}` (segments = 30 s word-timestamp buckets)
  - stream → `$OUT/traces/deepgram-stream-<clipId>.jsonl` with lines `{"tWall","type":"send","audioMs":n}` | `{"tWall","type":"result","startS":n,"durS":n,"isFinal":bool,"speechFinal":bool,"words":n}`

- [ ] **Step 1: Write the implementation** (I/O script — no unit test per Global Constraints; verified live in Steps 2–3)

```js
// tools/stt-eval/run-deepgram.mjs
// Deepgram nova-3: batch (accuracy) + streaming WS (latency leg).
// DEEPGRAM_API_KEY is read from ~/.iago-stt-eval-keys.env at runtime. NEVER print it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { streamPcm } from './lib/pacer.mjs';
import { outRoot, assertBudget, addSpend, DG_USD_PER_MIN } from './lib/spend.mjs';

const RATE = 24000;
const BUCKET_S = 30;

function readKey() {
  const p = process.env.STT_EVAL_KEYS_FILE || path.join(os.homedir(), '.iago-stt-eval-keys.env');
  const m = fs.readFileSync(p, 'utf8').match(/^DEEPGRAM_API_KEY=(\S+)\s*$/m);
  if (!m) throw new Error(`DEEPGRAM_API_KEY not found in ${p}`);
  return m[1];
}

function parseArgs(argv) {
  const a = { mode: null, clip: null, force: false };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--mode') a.mode = argv[++i];
    else if (v === '--clip') a.clip = argv[++i];
    else if (v === '--force') a.force = true;
    else throw new Error(`unknown flag ${v}`);
  }
  if (!['batch', 'stream'].includes(a.mode)) throw new Error('--mode batch|stream');
  if (!a.clip) throw new Error('--clip required');
  return a;
}

function loadClip(args) {
  const OUT = outRoot();
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'audio', 'manifest.json'), 'utf8'));
  const clip = manifest.clips.find((c) => c.clipId === args.clip);
  if (!clip) throw new Error(`clip ${args.clip} not in manifest`);
  return { OUT, clip };
}

async function runBatch(args, key) {
  const { OUT, clip } = loadClip(args);
  const outDir = path.join(OUT, 'transcripts', 'deepgram');
  fs.mkdirSync(outDir, { recursive: true });
  const segPath = path.join(outDir, `${args.clip}.segments.jsonl`);
  if (fs.existsSync(segPath) && !args.force) {
    console.log(`deepgram batch ${args.clip}: output exists, skipping`);
    return;
  }
  const body = fs.readFileSync(clip.mp3);
  const audioMin = clip.durationS / 60;
  const estUsd = audioMin * DG_USD_PER_MIN;
  assertBudget(estUsd, `deepgram-batch-${args.clip}`);

  const t0 = Date.now();
  const res = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&language=en&smart_format=true', {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/mpeg' },
    body,
  });
  if (!res.ok) throw new Error(`Deepgram batch HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  // Ledger must reflect money ACTUALLY spent (same principle as run-grw.mjs): once the
  // POST succeeded the audio is billed, so record spend BEFORE response parsing/writes -
  // a failure past this point must not lose the ledger entry.
  addSpend({ leg: `deepgram-batch-${args.clip}`, audioMin, estUsd: Number(estUsd.toFixed(4)) });
  const json = await res.json();
  const alt = json.results.channels[0].alternatives[0];
  const words = alt.words ?? [];

  // Bucket words into 30s segments by word start time.
  const nBuckets = Math.ceil(clip.durationS / BUCKET_S);
  const buckets = Array.from({ length: nBuckets }, () => []);
  for (const w of words) {
    const b = Math.min(nBuckets - 1, Math.floor(w.start / BUCKET_S));
    buckets[b].push(w.punctuated_word ?? w.word);
  }
  const segments = buckets.map((ws_, i) => ({
    startS: i * BUCKET_S, endS: Math.min((i + 1) * BUCKET_S, clip.durationS), text: ws_.join(' '),
  }));
  fs.writeFileSync(segPath, segments.map((s) => JSON.stringify(s)).join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, `${args.clip}.txt`), alt.transcript + '\n');
  fs.writeFileSync(path.join(outDir, `${args.clip}.meta.json`), JSON.stringify({
    audioSeconds: clip.durationS, wallSeconds: (Date.now() - t0) / 1000,
  }, null, 2));
  console.log(`deepgram batch ${args.clip}: ${words.length} words, $${estUsd.toFixed(3)}`);
}

async function runStream(args, key) {
  const { OUT, clip } = loadClip(args);
  const traceDir = path.join(OUT, 'traces');
  fs.mkdirSync(traceDir, { recursive: true });
  const tracePath = path.join(traceDir, `deepgram-stream-${args.clip}.jsonl`);
  if (fs.existsSync(tracePath) && !args.force) {
    console.log(`deepgram stream ${args.clip}: trace exists, skipping (use --force to redo)`);
    return;
  }
  const pcm = fs.readFileSync(clip.pcm24k);
  const audioMin = pcm.length / (RATE * 2) / 60;
  const estUsd = audioMin * DG_USD_PER_MIN;
  assertBudget(estUsd, `deepgram-stream-${args.clip}`);

  const url = 'wss://api.deepgram.com/v1/listen?model=nova-3&language=en&encoding=linear16'
    + `&sample_rate=${RATE}&channels=1&smart_format=true&interim_results=true`
    + '&endpointing=300&utterance_end_ms=1000&vad_events=true';
  const ws = new WebSocket(url, { headers: { Authorization: `Token ${key}` } });
  // Trace goes to a .partial temp path and is renamed to the final path only on full
  // success: a failed run must never leave a file that the existsSync idempotency
  // guard above would treat as a completed leg.
  const partialPath = `${tracePath}.partial`;
  const trace = fs.createWriteStream(partialPath);
  const tr = (o) => trace.write(JSON.stringify({ tWall: Date.now(), ...o }) + '\n');
  let fatal = null;
  let closed = false;
  ws.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'Results') {
      const alt = msg.channel?.alternatives?.[0];
      tr({ type: 'result', startS: msg.start, durS: msg.duration,
           isFinal: !!msg.is_final, speechFinal: !!msg.speech_final,
           words: alt?.transcript ? alt.transcript.split(/\s+/).filter(Boolean).length : 0 });
    }
  });
  ws.on('error', (e) => { fatal = new Error(e.message.replace(/Token \S+/g, 'Token ***')); });
  ws.on('close', () => { closed = true; });

  // The ledger must reflect money ACTUALLY spent (same principle as run-grw.mjs):
  // Deepgram bills streamed audio as it is sent, so on ANY exit after streaming began,
  // record spend exactly once for the audio actually streamed; failed runs are marked
  // "failed": true. Nothing streamed (pre-connect failure / skip) = no entry.
  let audioMsStreamed = 0;
  let spendRecorded = false;
  const recordSpend = (failed) => {
    if (spendRecorded || audioMsStreamed <= 0) return;
    spendRecorded = true;
    const streamedMin = audioMsStreamed / 60000;
    addSpend({
      leg: `deepgram-stream-${args.clip}`,
      audioMin: Number(streamedMin.toFixed(2)),
      estUsd: Number((streamedMin * DG_USD_PER_MIN).toFixed(4)),
      ...(failed ? { failed: true } : {}),
    });
  };
  try {
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

    await streamPcm(pcm, {
      rate: RATE, pace: 1, chunkMs: 100,
      onChunk: (chunk, audioMs) => {
        if (fatal) throw fatal;
        ws.send(chunk);
        audioMsStreamed += (chunk.length / (RATE * 2)) * 1000;
        tr({ type: 'send', audioMs });
      },
    });
    ws.send(JSON.stringify({ type: 'CloseStream' }));
    const deadline = Date.now() + 15000;
    while (!closed && Date.now() < deadline) {
      if (fatal) throw fatal;
      await new Promise((r) => setTimeout(r, 100));
    }
    // HARD integrity gate (same pattern as run-grw.mjs): a late WS error or a drain
    // timeout means the trace is (or may be) truncated - throw so the .partial is
    // removed, never renamed to the final path the idempotency guard above would
    // treat as a completed leg and make_report.py would consume as real latency data.
    if (fatal) throw fatal;
    if (!closed) {
      throw new Error(`deepgram stream ${args.clip}: 15s drain deadline expired before server close - ` +
        'trace may be truncated, no output written (retry with --force)');
    }
    await new Promise((res, rej) => { trace.on('finish', res); trace.on('error', rej); trace.end(); });
    fs.renameSync(partialPath, tracePath);
    recordSpend(false);
    console.log(`deepgram stream ${args.clip}: trace written, $${estUsd.toFixed(3)}`);
  } catch (e) {
    trace.destroy();
    try { fs.rmSync(partialPath, { force: true }); } catch {} // best-effort cleanup
    throw e;
  } finally {
    recordSpend(true); // no-op on success (already recorded) or if nothing streamed
  }
}

const args = parseArgs(process.argv);
const key = readKey();
(args.mode === 'batch' ? runBatch(args, key) : runStream(args, key))
  .catch((e) => { console.error(String(e.message).replace(/Token \S+/g, 'Token ***')); process.exit(1); });
```

- [ ] **Step 2: Live batch smoke — this IS the clip1 accuracy leg (~$0.12, kept via idempotency)**

Run: `node tools/stt-eval/run-deepgram.mjs --mode batch --clip clip1` (timeout ≥300 s)
Expected: `deepgram batch clip1: <n> words, $0.116` with n in the thousands (15 min of meeting speech ≈ 1500–3000 words). Verify: `wc -l /tmp/stt-eval/transcripts/deepgram/clip1.segments.jsonl` → 30 lines.

- [ ] **Step 3: Verify key never leaked**

Run: `grep -rl "$(grep -oP '(?<=DEEPGRAM_API_KEY=).*' ~/.iago-stt-eval-keys.env)" tools/ /tmp/stt-eval/ 2>/dev/null; echo "leak-scan exit: $?"`
Expected: no file paths printed; `leak-scan exit: 1` (grep found nothing).

- [ ] **Step 4: Commit**

```bash
git add tools/stt-eval/run-deepgram.mjs
git commit -m "feat(stt-eval): Deepgram nova-3 batch and streaming provider

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 7: Python venv + local ONNX models (`setup.sh`, `py/run_locals.py`) + parakeet smoke + nemotron probe

**Files:**
- Create: `tools/stt-eval/setup.sh`
- Create: `tools/stt-eval/py/run_locals.py`

**Interfaces:**
- Consumes: manifest (Task 4), `$OUT/audio/clipN.16k.wav`.
- Produces:
  - `setup.sh` — creates `$OUT` dirs + `/tmp/stt-eval/venv`, pip-installs `onnx-asr[cpu,hub] jiwer requests`, checks ffmpeg/keys/node deps; idempotent.
  - CLI: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet|nemotron [--smoke] [--force]`
  - Outputs: `$OUT/transcripts/{parakeet,nemotron}/<clipId>.{segments.jsonl,txt,meta.json}`; on load failure meta = `{"na": "<why>"}` for every clip and exit 0 (documented-N/A path).
  - Segments are 30 s chunks; `meta.json` includes `"rtf"` = processingSeconds/audioSeconds.

- [ ] **Step 1: Write `setup.sh`**

```bash
#!/usr/bin/env bash
# tools/stt-eval/setup.sh — one-time environment setup + sanity checks. Idempotent.
set -euo pipefail
OUT="${STT_EVAL_OUT:-/tmp/stt-eval}"
mkdir -p "$OUT"/{audio,reference,transcripts,traces,gold/cache,smoke,tmp}

command -v ffmpeg >/dev/null || { echo "FATAL: ffmpeg not found"; exit 1; }
command -v ffprobe >/dev/null || { echo "FATAL: ffprobe not found"; exit 1; }
KEYS="${STT_EVAL_KEYS_FILE:-$HOME/.iago-stt-eval-keys.env}"
grep -q '^DEEPGRAM_API_KEY=' "$KEYS" || { echo "FATAL: DEEPGRAM_API_KEY missing in $KEYS"; exit 1; }
node -e "import('ws').then(()=>import('https-proxy-agent'))" 2>/dev/null \
  || { echo "FATAL: ws/https-proxy-agent not resolvable — run from the repo root"; exit 1; }

if [ ! -x "$OUT/venv/bin/python" ]; then
  python3 -m venv "$OUT/venv"
fi
"$OUT/venv/bin/pip" install --quiet --upgrade 'onnx-asr[cpu,hub]' jiwer requests
echo "setup OK: venv at $OUT/venv"
```

- [ ] **Step 2: Run it**

Run: `bash tools/stt-eval/setup.sh` (timeout ≥600 s — first pip install downloads onnxruntime)
Expected: `setup OK: venv at /tmp/stt-eval/venv`

- [ ] **Step 3: Write `py/run_locals.py`**

```python
#!/usr/bin/env python3
"""Local ONNX STT models (parakeet, nemotron) over the eval clips.

Free/local — no budget interaction. 30s chunking (onnx-asr docs cap most models at
~20-30s per utterance; longer inputs need VAD). RTF = processing_time / audio_duration.
"""
import argparse
import json
import os
import sys
import time
import wave
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
CHUNK_S = 30  # onnx-asr models are validated to ~20-30s per utterance; 180s windows divide evenly
# First loadable candidate wins; all failures are recorded for the N/A report.
CANDIDATES = {
    "parakeet": ["nemo-parakeet-tdt-0.6b-v3", "istupakov/parakeet-tdt-0.6b-v3-onnx"],
    "nemotron": [
        "nemo-nemotron-speech-streaming-en",
        "istupakov/nemotron-speech-streaming-en-onnx",
        "nemotron-speech-streaming-en",
    ],
}


def load_model(model_key):
    import onnx_asr
    errors = []
    for name in CANDIDATES[model_key]:
        try:
            return onnx_asr.load_model(name), None
        except Exception as e:  # noqa: BLE001 — collecting reasons for the N/A report
            errors.append(f"{name}: {type(e).__name__}: {e}")
    return None, " | ".join(errors)


def chunk_wav(wav_path, tmp_dir):
    """Yield (start_s, end_s, chunk_path) of CHUNK_S-second mono PCM16 chunks."""
    with wave.open(str(wav_path), "rb") as w:
        rate, n = w.getframerate(), w.getnframes()
        per = rate * CHUNK_S
        i = 0
        while i * per < n:
            w.setpos(i * per)
            frames = w.readframes(min(per, n - i * per))
            p = Path(tmp_dir) / f"chunk{i:03d}.wav"
            with wave.open(str(p), "wb") as o:
                o.setnchannels(1)
                o.setsampwidth(2)
                o.setframerate(rate)
                o.writeframes(frames)
            yield i * CHUNK_S, min((i + 1) * CHUNK_S, n / rate), p
            i += 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, choices=list(CANDIDATES))
    ap.add_argument("--smoke", action="store_true", help="first two 30s chunks of clip1 only, to $OUT/smoke")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    root = OUT / "smoke" if args.smoke else OUT
    out_dir = root / "transcripts" / args.model
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clips = manifest["clips"][:1] if args.smoke else manifest["clips"]

    model, err = load_model(args.model)
    if model is None:
        for clip in clips:
            (out_dir / f"{clip['clipId']}.meta.json").write_text(json.dumps({"na": err}, indent=2))
        print(f"{args.model}: N/A — could not load any candidate: {err}")
        return  # exit 0: documented-N/A is a valid outcome per the approved design

    tmp_dir = OUT / "tmp" / args.model
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for clip in clips:
        seg_path = out_dir / f"{clip['clipId']}.segments.jsonl"
        if seg_path.exists() and not args.force:
            print(f"{args.model} {clip['clipId']}: output exists, skipping")
            continue
        segments = []
        t0 = time.monotonic()
        audio_s = 0.0
        for start_s, end_s, chunk_path in chunk_wav(clip["wav16k"], tmp_dir):
            r = model.recognize(str(chunk_path))
            text = r if isinstance(r, str) else getattr(r, "text", str(r))
            segments.append({"startS": start_s, "endS": end_s, "text": text.strip()})
            audio_s = end_s
            if args.smoke and len(segments) >= 2:
                break  # smoke = first TWO 30s chunks (matches --smoke help + smoke Expected)
        proc_s = time.monotonic() - t0
        seg_path.write_text("".join(json.dumps(s) + "\n" for s in segments))
        (out_dir / f"{clip['clipId']}.txt").write_text("\n".join(s["text"] for s in segments) + "\n")
        (out_dir / f"{clip['clipId']}.meta.json").write_text(json.dumps({
            "audioSeconds": audio_s, "wallSeconds": round(proc_s, 2),
            "rtf": round(proc_s / audio_s, 3) if audio_s else None,
        }, indent=2))
        words = sum(len(s["text"].split()) for s in segments)
        print(f"{args.model} {clip['clipId']}: {len(segments)} chunks, {words} words, RTF {proc_s / audio_s:.2f}")


if __name__ == "__main__":
    main()
```

- [ ] **Step 4: Parakeet smoke (2 × 30 s chunks, local, free)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet --smoke` (timeout ≥600 s — first run downloads the model from HF)
Expected: `parakeet clip1: 2 chunks, <n> words, RTF <r>` with n > 50. If BOTH candidate names fail to load, print the error, check the onnx-asr README for the correct registry name (`/tmp/stt-eval/venv/bin/python -c "import onnx_asr, inspect; print(inspect.getdoc(onnx_asr.load_model))"`), fix `CANDIDATES["parakeet"]`, and retry — parakeet MUST work (it is not covered by the N/A allowance; nemotron is).

- [ ] **Step 5: Nemotron probe (N/A allowed)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model nemotron --smoke` (timeout ≥600 s)
Expected: either a transcript line like Step 4, or `nemotron: N/A — could not load any candidate: ...` with exit 0. Both outcomes proceed. Do NOT spend more than ~15 minutes trying to make nemotron load; N/A-with-reason is the approved fallback.

- [ ] **Step 6: Commit**

```bash
git add tools/stt-eval/setup.sh tools/stt-eval/py/run_locals.py
git commit -m "feat(stt-eval): local ONNX models (parakeet, nemotron) with N/A fallback

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 8: Gold adjudication (`py/adjudicate.py`) + selftest + one-window live smoke

Per clip, per 180 s window: assemble all provider outputs + the time-matched Google reference slice, ask gpt-5.6-sol (via the gateway, `reasoning_effort: "medium"`) to reconcile them into one best transcript. Judge must NOT invent text absent from all inputs. Responses cached by prompt hash; token spend tracked.

**Files:**
- Create: `tools/stt-eval/py/adjudicate.py`

**Interfaces:**
- Consumes: `$OUT/transcripts/{grw,deepgram,parakeet,nemotron}/<clipId>.segments.jsonl` (N/A models skipped via their `meta.json`), `$OUT/reference/clipN.source.txt`, manifest, spend ledger file.
- Produces:
  - `$OUT/gold/<clipId>.windows.jsonl` (`{"window":k,"startS":n,"endS":n,"text":s}`), `$OUT/gold/<clipId>.gold.txt`, `$OUT/gold/cache/<sha256>.json`
  - pure fns (selftested): `parse_reference(text) -> list[dict]`, `window_segments(segments, start_s, end_s) -> str`, `build_prompt(window_inputs: list[str], start_s, end_s) -> list[dict]` (Chat messages)
  - CLI: `venv python tools/stt-eval/py/adjudicate.py [--selftest] [--only clip1:0]`

- [ ] **Step 1: Write the implementation (selftest included)**

```python
#!/usr/bin/env python3
"""Build LLM-adjudicated gold transcripts from all provider outputs + the Google
reference slice. Judge: gpt-5.6-sol via the OneCLI gateway (Chat Completions,
reasoning_effort=medium). Never invents text absent from all inputs (prompt rule).

PRIVACY: everything this reads/writes stays under $STT_EVAL_OUT (/tmp/stt-eval).
Never print aoc_ tokens.
"""
import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
DASHBOARD = os.environ.get("STT_EVAL_GATEWAY_URL", "http://127.0.0.1:10254")
PROXY_PORT = os.environ.get("STT_EVAL_GATEWAY_PROXY_PORT", "10255")
JUDGE_MODEL = "gpt-5.6-sol"
WINDOW_S = 180
BUDGET_USD = 5.0
# gpt-5.6-sol standard tier (platform.openai.com/docs/pricing, 2026-07-28): $5/M in, $30/M out.
# Reasoning tokens are billed as OUTPUT tokens and are included in usage.completion_tokens.
USD_PER_MTOK_IN = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_IN", "5.00"))
USD_PER_MTOK_OUT = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_OUT", "30.00"))
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron"]

HEADER_RE = re.compile(r"^(.+?)\s+\((\d+)s\s*[-\u2013\u2014]\s*(\d+)s\):\s*$")


def parse_reference(text):
    """Parse 'Speaker A (48s - 49s):\\ntext' blocks -> [{speaker,startS,endS,text}]."""
    segments, current = [], None
    for line in text.replace("\r\n", "\n").split("\n"):
        m = HEADER_RE.match(line)
        if m:
            if current and current["text"]:
                segments.append(current)
            current = {"speaker": m.group(1), "startS": int(m.group(2)),
                       "endS": int(m.group(3)), "text": ""}
        elif current is not None and line.strip():
            current["text"] = (current["text"] + " " + line.strip()).strip()
        elif current is not None and not line.strip() and current["text"]:
            segments.append(current)
            current = None
    if current and current["text"]:
        segments.append(current)
    return segments


def window_segments(segments, start_s, end_s):
    """Text of segments whose startS falls in [start_s, end_s). Speaker labels stripped."""
    return " ".join(s["text"] for s in segments if start_s <= s["startS"] < end_s).strip()


def build_prompt(window_inputs, start_s, end_s):
    """window_inputs: list of transcript strings (provider order shuffled out — the
    judge sees neutral 'Transcript N' labels, no provider names, to avoid brand bias)."""
    numbered = "\n\n".join(
        f"Transcript {i + 1}:\n{t if t else '(empty)'}" for i, t in enumerate(window_inputs))
    system = (
        "You are reconciling multiple imperfect speech-to-text transcripts of the SAME "
        "segment of a tabletop-gaming voice meeting. Produce the single most accurate "
        "transcript of what was actually said. Rules: "
        "(1) Prefer wording supported by multiple transcripts. "
        "(2) NEVER invent words that appear in none of the transcripts. "
        "(3) Output ONLY the reconciled transcript text - no speaker labels, no timestamps, "
        "no commentary, no markdown. "
        "(4) Keep hesitations/disfluencies only when most transcripts include them.")
    user = f"Audio segment {start_s}-{end_s}s of a game session.\n\n{numbered}"
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


# --- gateway plumbing --------------------------------------------------------

def gateway_ctx():
    import requests
    try:
        agents = requests.get(f"{DASHBOARD}/v1/agents", timeout=10).json()
    except Exception as e:  # noqa: BLE001
        sys.exit(f"FATAL: OneCLI gateway unreachable at {DASHBOARD} (is OneCLI running?): {type(e).__name__}")
    agent = next((a for a in agents if a.get("isDefault")), agents[0] if agents else None)
    token = (agent or {}).get("accessToken", "")
    if not token.startswith("aoc_"):
        sys.exit("FATAL: gateway /v1/agents returned no usable accessToken")
    cfg = requests.get(f"{DASHBOARD}/v1/container-config", timeout=10).json()
    ca_path = OUT / "gateway-ca.pem"
    ca_path.write_text(cfg["caCertificate"])
    proxies = {"https": f"http://x:{token}@127.0.0.1:{PROXY_PORT}"}
    return proxies, str(ca_path)


def spend_path():
    """Durable ledger rule (mirrors lib/spend.mjs): the $5-cap ledger lives OFF /tmp so a
    /tmp wipe can never reset the cap; STT_EVAL_OUT (tests) sandboxes it."""
    if os.environ.get("STT_EVAL_OUT"):
        return Path(os.environ["STT_EVAL_OUT"]) / "spend.jsonl"
    return Path.home() / ".local" / "state" / "stt-eval" / "spend.jsonl"


def spend_total():
    p = spend_path()
    if not p.exists():
        return 0.0
    return sum(json.loads(l).get("estUsd", 0) for l in p.read_text().splitlines() if l.strip())


def add_spend(entry):
    import time as _t
    p = spend_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a") as f:
        f.write(json.dumps({"tWall": int(_t.time() * 1000), **entry}) + "\n")


def judge_call(messages, proxies, ca_path):
    import requests
    cache_key = hashlib.sha256(json.dumps([JUDGE_MODEL, messages]).encode()).hexdigest()
    cache_file = OUT / "gold" / "cache" / f"{cache_key}.json"
    if cache_file.exists():
        return json.loads(cache_file.read_text()), True
    est_next = 0.05  # conservative per-call ceiling for the preflight check
    if spend_total() + est_next > BUDGET_USD:
        sys.exit(f"BUDGET STOP: judge call would exceed ${BUDGET_USD} cap "
                 f"(spent ${spend_total():.2f}). Stopping adjudication.")
    resp = requests.post(
        "https://api.openai.com/v1/chat/completions",
        json={"model": JUDGE_MODEL, "reasoning_effort": "medium", "messages": messages},
        headers={"Authorization": "Bearer onecli-managed"},
        proxies=proxies, verify=ca_path, timeout=300)
    if resp.status_code != 200:
        sys.exit(f"FATAL: judge HTTP {resp.status_code}: {resp.text[:300]}")
    # Ledger truthfulness: a 200 means money was spent, so record spend BEFORE
    # extracting choices/content or writing the cache — either can fail/abort, and
    # the $5-cap ledger must still reflect the paid call (same rule as run-*.mjs).
    j = {}
    try:
        j = resp.json()
        u = j["usage"]
        spend = {"leg": "judge", "tokensIn": int(u["prompt_tokens"]),
                 "tokensOut": int(u["completion_tokens"])}
        spend["estUsd"] = round(spend["tokensIn"] / 1e6 * USD_PER_MTOK_IN
                                + spend["tokensOut"] / 1e6 * USD_PER_MTOK_OUT, 5)
    except Exception:  # noqa: BLE001 - body/usage malformed: charge the preflight estimate
        spend = {"leg": "judge", "tokensIn": 0, "tokensOut": 0, "estUsd": est_next, "failed": True}
    add_spend(spend)
    out = {"text": j["choices"][0]["message"]["content"].strip(),
           "promptTokens": spend["tokensIn"],
           "completionTokens": spend["tokensOut"]}
    cache_file.parent.mkdir(parents=True, exist_ok=True)
    cache_file.write_text(json.dumps(out, indent=2))
    return out, False


# --- main --------------------------------------------------------------------

def provider_windows(clip_id, duration_s):
    """{providerName: [windowText,...]} for available (non-N/A) providers."""
    n_windows = duration_s // WINDOW_S
    result = {}
    for prov in PROVIDERS:
        d = OUT / "transcripts" / prov
        meta = d / f"{clip_id}.meta.json"
        segf = d / f"{clip_id}.segments.jsonl"
        if not segf.exists():
            if meta.exists() and "na" in json.loads(meta.read_text()):
                continue  # documented N/A
            sys.exit(f"FATAL: missing {segf} and no N/A meta — run provider '{prov}' first")
        segs = [json.loads(l) for l in segf.read_text().splitlines() if l.strip()]
        result[prov] = [window_segments(segs, k * WINDOW_S, (k + 1) * WINDOW_S)
                        for k in range(n_windows)]
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--only", help="clipId:windowIndex, e.g. clip1:0 (smoke)")
    args = ap.parse_args()
    if args.selftest:
        return selftest()

    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    proxies, ca_path = gateway_ctx()
    for clip in manifest["clips"]:
        cid, dur, src_off = clip["clipId"], clip["durationS"], clip["sourceOffsetS"]
        if args.only and not args.only.startswith(cid + ":"):
            continue
        ref_all = parse_reference(Path(clip["referenceTxt"]).read_text(errors="replace"))
        # shift reference to clip-local time
        ref = [{**s, "startS": s["startS"] - src_off, "endS": s["endS"] - src_off}
               for s in ref_all if src_off <= s["startS"] < src_off + dur]
        provs = provider_windows(cid, dur)
        n_windows = dur // WINDOW_S
        windows = []
        for k in range(n_windows):
            if args.only and args.only != f"{cid}:{k}":
                continue
            lo, hi = k * WINDOW_S, (k + 1) * WINDOW_S
            inputs = [provs[p][k] for p in sorted(provs)] + [window_segments(ref, lo, hi)]
            out, cached = judge_call(build_prompt(inputs, lo, hi), proxies, ca_path)
            windows.append({"window": k, "startS": lo, "endS": hi, "text": out["text"]})
            print(f"{cid} window {k}: {'cache' if cached else 'judged'}, {len(out['text'].split())} words")
        if not args.only:
            gold_dir = OUT / "gold"
            (gold_dir / f"{cid}.windows.jsonl").write_text(
                "".join(json.dumps(w) + "\n" for w in windows))
            (gold_dir / f"{cid}.gold.txt").write_text("\n".join(w["text"] for w in windows) + "\n")
            print(f"{cid}: gold written ({n_windows} windows)")


def selftest():
    segs = parse_reference("Alice (0s - 5s):\r\nhello there\r\n\r\nBob (6s - 9s):\nroll for\ninitiative\n")
    assert len(segs) == 2, segs
    assert segs[0] == {"speaker": "Alice", "startS": 0, "endS": 5, "text": "hello there"}, segs[0]
    assert segs[1]["text"] == "roll for initiative", segs[1]
    assert window_segments(segs, 0, 6) == "hello there"
    assert window_segments(segs, 0, 10) == "hello there roll for initiative"
    msgs = build_prompt(["hello there", "yellow hair", ""], 0, 180)
    assert msgs[0]["role"] == "system" and "NEVER invent" in msgs[0]["content"]
    assert "Transcript 1:\nhello there" in msgs[1]["content"]
    assert "Transcript 3:\n(empty)" in msgs[1]["content"]
    assert "0-180s" in msgs[1]["content"]
    print("adjudicate selftest OK")


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Run the selftest**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest`
Expected: `adjudicate selftest OK`

- [ ] **Step 3: One-window live smoke (needs Task 5/6/7 smoke-independent REAL outputs for clip1 — if the full accuracy legs haven't run yet, run them for clip1 only first: `node tools/stt-eval/run-grw.mjs --clip clip1 --mode accuracy`, `node tools/stt-eval/run-deepgram.mjs --mode batch --clip clip1`, `venv python py/run_locals.py --model parakeet`, `--model nemotron`; ~$0.85 total, all idempotently reused by Task 11)**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --only clip1:0` (timeout ≥300 s)
Expected: `clip1 window 0: judged, <n> words` with n roughly 200–800. Re-run the same command: second time must print `cache` instead of `judged` (cache works, $0 spent).

- [ ] **Step 4: Commit**

```bash
git add tools/stt-eval/py/adjudicate.py
git commit -m "feat(stt-eval): LLM-adjudicated gold transcripts via gateway judge with cache

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 9: Metrics + report (`py/make_report.py`) + selftest

**Files:**
- Create: `tools/stt-eval/py/make_report.py`

**Interfaces:**
- Consumes: everything under `$OUT` (gold, transcripts, traces, spend.jsonl, manifest).
- Produces:
  - pure fns (selftested): `normalize(s) -> str`, `latency_stats(trace_lines) -> dict`
  - `$OUT/report.md` with: WER table (jiwer, vs gold), latency table (GRW + Deepgram streaming), RTF for locals, proper-noun recall note, cost/spend table, methodology, caveats, RECOMMENDATION.
  - CLI: `venv python tools/stt-eval/py/make_report.py [--selftest]`

- [ ] **Step 1: Write the implementation**

```python
#!/usr/bin/env python3
"""Compute WER/latency/cost metrics and write $OUT/report.md.

PRIVACY: report.md lives in /tmp and may contain transcript-derived content
(e.g. proper-noun examples). It must NEVER be committed to the repo.
"""
import argparse
import json
import os
import re
import statistics
from collections import Counter
from pathlib import Path

OUT = Path(os.environ.get("STT_EVAL_OUT", "/tmp/stt-eval"))
PROVIDERS = ["grw", "deepgram", "parakeet", "nemotron"]
LABELS = {"grw": "gpt-realtime-whisper", "deepgram": "Deepgram nova-3",
          "parakeet": "parakeet-tdt-0.6b-v3 (local)", "nemotron": "nemotron-speech-streaming-en (local)"}
DIGITS = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
          "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"}
COMMON_CAPS = {"i", "im", "ill", "ive", "id", "ok", "okay", "oh", "yeah", "well", "so", "and",
               "but", "the", "no", "yes", "all", "right", "like", "just", "what", "that"}
# Judge unit prices for the report's cost footnote. MUST mirror adjudicate.py (same
# env overrides, same defaults: gpt-5.6-sol standard tier, $5/M in, $30/M out).
USD_PER_MTOK_IN = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_IN", "5.00"))
USD_PER_MTOK_OUT = float(os.environ.get("STT_EVAL_JUDGE_USD_PER_MTOK_OUT", "30.00"))


def normalize(s):
    """Standard WER normalization: lowercase, dashes->space, strip non [a-z0-9' ],
    collapse whitespace, spell out standalone single digits."""
    s = s.lower()
    s = re.sub(r"[-\u2013\u2014]", " ", s)
    s = re.sub(r"[^a-z0-9' ]+", " ", s)
    words = [DIGITS.get(w, w) if (len(w) == 1 and w.isdigit()) else w for w in s.split()]
    return " ".join(w.strip("'") for w in words if w.strip("'"))


def wer_row(gold, hyp):
    import jiwer
    m = jiwer.process_words(gold, hyp)
    return {"wer": m.wer, "sub": m.substitutions, "del": m.deletions,
            "ins": m.insertions, "refWords": m.substitutions + m.deletions + m.hits}


def latency_stats(trace_lines):
    """GRW traces: per-commit finalization lag (completed.tWall - commit.tWall, paired
    strictly by itemId) + time-to-first-delta after each commit. DG traces: per-final
    lag (result.tWall - send.tWall of the audio the final covers)."""
    events = [json.loads(l) for l in trace_lines if l.strip()]
    sends = [e for e in events if e["type"] == "send"]
    commits = [e for e in events if e["type"] == "commit"]
    if commits:  # GRW trace
        # `committed` acks arrive in commit order (run-grw.mjs pendingCommits FIFO), so
        # zipping acked commits with `committed` events yields each commit's itemId.
        # `completed` events arrive OUT of order across items (live-verified, see
        # run-grw.mjs) -> match them strictly by itemId, NEVER by arrival order.
        # Commits rejected by the server (`nack`, keyed by audioMs) get no ack; commits
        # whose item never completed are skipped, not mis-paired.
        nack_ms = {e["audioMs"] for e in events if e["type"] == "nack"}
        acked = [c for c in commits if c["audioMs"] not in nack_ms]
        committed = [e for e in events if e["type"] == "committed"]
        completed_at = {e["itemId"]: e["tWall"] for e in events if e["type"] == "completed"}
        lags = [completed_at[ack["itemId"]] - c["tWall"]
                for c, ack in zip(acked, committed) if ack["itemId"] in completed_at]
        deltas = [e for e in events if e["type"] == "delta"]
        ttfi = []
        prev_commit_t = 0
        for c in commits:
            d = next((e["tWall"] for e in deltas if prev_commit_t < e["tWall"] <= c["tWall"] + 60000), None)
            first_send = next((e["tWall"] for e in sends if e["tWall"] > prev_commit_t), None)
            if d is not None and first_send is not None and d >= first_send:
                ttfi.append(d - first_send)
            prev_commit_t = c["tWall"]
        return {"n": len(lags), "finalLagMedianMs": _med(lags), "finalLagP90Ms": _p90(lags),
                "ttfiMedianMs": _med(ttfi), "ttfiP90Ms": _p90(ttfi)}
    # Deepgram trace
    finals = [e for e in events if e["type"] == "result" and e.get("isFinal") and e.get("words", 0) > 0]
    interims = [e for e in events if e["type"] == "result" and not e.get("isFinal") and e.get("words", 0) > 0]

    def lag(msg):
        audio_end_ms = (msg["startS"] + msg["durS"]) * 1000
        sent = next((s["tWall"] for s in sends if s["audioMs"] >= audio_end_ms), None)
        return msg["tWall"] - sent if sent is not None else None

    flags = [x for x in (lag(m) for m in finals) if x is not None]
    ilags = [x for x in (lag(m) for m in interims) if x is not None]
    return {"n": len(flags), "finalLagMedianMs": _med(flags), "finalLagP90Ms": _p90(flags),
            "ttfiMedianMs": _med(ilags), "ttfiP90Ms": _p90(ilags)}


def _med(xs):
    return round(statistics.median(xs)) if xs else None


def _p90(xs):
    return round(sorted(xs)[max(0, int(len(xs) * 0.9) - 1)]) if xs else None


def proper_nouns(gold_raw):
    """Capitalized mid-sentence tokens that never appear lowercased = name candidates."""
    caps = re.findall(r"\b[A-Z][a-z]{2,}\b", gold_raw)
    lower = set(re.findall(r"\b[a-z]+\b", gold_raw))
    return Counter(w for w in caps if w.lower() not in lower and w.lower() not in COMMON_CAPS)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return selftest()

    manifest = json.loads((OUT / "audio" / "manifest.json").read_text())
    clip_ids = [c["clipId"] for c in manifest["clips"]]

    # --- WER + proper nouns ---
    wer, na, name_recall, name_misses = {}, {}, {}, {}
    gold_raw_all = ""
    gold_norm = {}
    for cid in clip_ids:
        g = (OUT / "gold" / f"{cid}.gold.txt").read_text()
        gold_raw_all += g + "\n"
        gold_norm[cid] = normalize(g)
    names = proper_nouns(gold_raw_all)
    for prov in PROVIDERS:
        rows, texts = [], ""
        for cid in clip_ids:
            meta_p = OUT / "transcripts" / prov / f"{cid}.meta.json"
            meta = json.loads(meta_p.read_text()) if meta_p.exists() else {}
            if "na" in meta:
                na[prov] = meta["na"]
                break
            hyp = (OUT / "transcripts" / prov / f"{cid}.txt").read_text()
            texts += hyp.lower() + "\n"
            rows.append({"clip": cid, **wer_row(gold_norm[cid], normalize(hyp)), "meta": meta})
        if prov in na:
            continue
        wer[prov] = rows
        total = sum(names.values())
        hit = sum(cnt for nm, cnt in names.items() if nm.lower() in texts)
        name_recall[prov] = (hit, total)
        name_misses[prov] = [nm for nm in names if nm.lower() not in texts][:10]

    # --- latency ---
    lat = {}
    for label, fname in [("gpt-realtime-whisper (streaming WS)", "grw-latency-clip1.jsonl"),
                         ("Deepgram nova-3 (streaming WS)", "deepgram-stream-clip1.jsonl")]:
        p = OUT / "traces" / fname
        if p.exists():
            lat[label] = latency_stats(p.read_text().splitlines())

    # --- spend ---
    # Durable-ledger rule (mirrors lib/spend.mjs): off /tmp unless STT_EVAL_OUT is set.
    sp = Path(os.environ["STT_EVAL_OUT"]) / "spend.jsonl" if os.environ.get("STT_EVAL_OUT") \
        else Path.home() / ".local" / "state" / "stt-eval" / "spend.jsonl"
    spends = [json.loads(l) for l in sp.read_text().splitlines() if l.strip()] if sp.exists() else []
    total_spend = sum(s.get("estUsd", 0) for s in spends)

    # --- verdict ---
    def avg_wer(p):
        return sum(r["wer"] for r in wer[p]) / len(wer[p]) if p in wer else None

    w_grw, w_dg = avg_wer("grw"), avg_wer("deepgram")
    if w_grw is not None and w_dg is not None:
        if abs(w_grw - w_dg) <= 0.005:
            verdict = ("TIE on accuracy (within 0.5 WER points). Decide on latency+cost: "
                       "nova-3 is ~2x cheaper per minute; compare the latency table.")
        elif w_grw < w_dg:
            verdict = ("gpt-realtime-whisper EARNS the primary STT slot on accuracy "
                       f"({w_grw:.3f} vs {w_dg:.3f} WER); weigh its ~2x higher cost and the latency table.")
        else:
            verdict = ("Deepgram nova-3 KEEPS the primary STT slot "
                       f"({w_dg:.3f} vs {w_grw:.3f} WER) and is ~2x cheaper.")
    else:
        verdict = "INCOMPLETE: missing cloud provider results — do not conclude."
    local_verdicts = []
    for p in ("parakeet", "nemotron"):
        if p in na:
            local_verdicts.append(f"{LABELS[p]}: N/A ({na[p][:200]})")
        elif p in wer:
            w = avg_wer(p)
            rtf = wer[p][0]["meta"].get("rtf")
            best_cloud = min(x for x in (w_grw, w_dg) if x is not None)
            ok = w is not None and best_cloud is not None and (w - best_cloud) <= 0.05 and (rtf or 9) < 1
            local_verdicts.append(f"{LABELS[p]}: {'VIABLE' if ok else 'NOT viable'} as free fallback "
                                  f"(WER {w:.3f} vs best cloud {best_cloud:.3f}, RTF {rtf})")

    # --- render ---
    L = ["# STT Provider Evaluation Report", "",
         f"Corpus: 3 x 15-min excerpts of private meeting audio (minutes 10-25). Gold = LLM-adjudicated ({len(names)} distinct proper-noun candidates tracked).", "",
         "## WER vs adjudicated gold (lower is better)", "",
         "| Provider | " + " | ".join(clip_ids) + " | mean | sub/del/ins (total) |", "|---|" + "---|" * (len(clip_ids) + 2)]
    for prov in PROVIDERS:
        if prov in na:
            L.append(f"| {LABELS[prov]} | " + " N/A |" * len(clip_ids) + " N/A | N/A |")
            continue
        rows = wer[prov]
        cells = " | ".join(f"{r['wer']:.3f}" for r in rows)
        tot = (sum(r['sub'] for r in rows), sum(r['del'] for r in rows), sum(r['ins'] for r in rows))
        L.append(f"| {LABELS[prov]} | {cells} | {avg_wer(prov):.3f} | {tot[0]}/{tot[1]}/{tot[2]} |")
    L += ["", "## Proper-noun (fantasy vocab) recall vs gold", ""]
    for prov, (hit, total) in name_recall.items():
        pct = 100 * hit / total if total else 0
        L.append(f"- {LABELS[prov]}: {hit}/{total} name occurrences ({pct:.0f}%) — sample misses: {', '.join(name_misses[prov]) or 'none'}")
    L += ["", "## Latency (clip1, real-time streaming)", "",
          "| Provider | n | time-to-first-interim med/p90 (ms) | time-to-final med/p90 (ms) |", "|---|---|---|---|"]
    for label, s in lat.items():
        L.append(f"| {label} | {s['n']} | {s['ttfiMedianMs']}/{s['ttfiP90Ms']} | {s['finalLagMedianMs']}/{s['finalLagP90Ms']} |")
    L += ["", "Local models (batch RTF = processing/audio; not streaming):"]
    for p in ("parakeet", "nemotron"):
        if p in wer:
            L.append(f"- {LABELS[p]}: RTF {wer[p][0]['meta'].get('rtf')}")
    L += ["", "## Cost", "",
          "| Leg | est USD |", "|---|---|"]
    by_leg = Counter()
    for s in spends:
        by_leg[re.sub(r"-clip\d(-smoke)?$", "", s["leg"])] += s.get("estUsd", 0)
    for leg, usd in sorted(by_leg.items()):
        L.append(f"| {leg} | ${usd:.3f} |")
    L += [f"| **TOTAL (cap $5.00)** | **${total_spend:.2f}** |", "",
          "Unit prices: gpt-realtime-whisper $0.017/min; nova-3 $0.0077/min (list); locals $0; "
          f"judge est ${USD_PER_MTOK_IN}/M in, ${USD_PER_MTOK_OUT}/M out tokens.", "",
          "## Methodology", "",
          "- 3 era-spread sessions, 15-min excerpts (minutes 10-25), extracted with ffmpeg.",
          "- Accuracy: full excerpts to all 4 providers (GRW paced 8x with 9s manual commits, pace-sensitivity A/B-checked; nova-3 batch; locals in 30s chunks).",
          "- Gold: per 180s window, all provider outputs + the time-matched Google-Meet reference slice were reconciled by gpt-5.6-sol (reasoning_effort=medium, no-invention rule, cached).",
          "- WER: jiwer on identically normalized text (lowercase, punctuation stripped, whitespace collapsed, standalone digits spelled out).",
          "- Latency: one excerpt streamed in real time to both cloud providers; lags measured from wall-clock event traces.", "",
          "## Caveats", "",
          "- Gold is LLM-adjudicated, not human ground truth - and the judge saw each provider's output, so gold is not independent of the systems under test.",
          "- Single domain: D&D session audio; heavy fantasy proper nouns punish providers without vocab steering (gpt-realtime-whisper has NO prompt steering).",
          "- The Google reference is machine ASR (one adjudication voice, not truth).",
          "- Local models transcribed in 30s chunks (words at boundaries may split); GRW accuracy leg ran at 8x pace.",
          "- Reference segments straddling 180s window edges are assigned by segment start.", "",
          "## RECOMMENDATION", "", verdict, ""]
    L += [f"- {v}" for v in local_verdicts]
    (OUT / "report.md").write_text("\n".join(L) + "\n")
    print(f"report written: {OUT / 'report.md'} (total spend ${total_spend:.2f})")
    if total_spend > 5.0:
        print("WARNING: spend exceeded the $5 cap!")


def selftest():
    assert normalize("Hello,  World! It's 5 o'clock - okay?") == "hello world it's five o'clock okay"
    assert normalize("Room 42 has 7 chairs") == "room 42 has seven chairs"  # multi-digit stays
    assert normalize("re-roll the D20") == "re roll the d20"
    trace = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 1100, "type": "send", "audioMs": 100},
        {"tWall": 1150, "type": "delta", "itemId": "a"},
        {"tWall": 10000, "type": "commit", "audioMs": 9000},
        {"tWall": 10400, "type": "committed", "itemId": "a"},
        {"tWall": 10800, "type": "completed", "itemId": "a"},
    ]]
    s = latency_stats(trace)
    assert s["n"] == 1 and s["finalLagMedianMs"] == 800, s
    assert s["ttfiMedianMs"] == 150, s
    # Out-of-order completions MUST pair by itemId, never arrival order: true lags are
    # {a: 12000, b: 800} (arrival-order zip would mis-report {9800, 3000}); commit "c"
    # has no completion and is skipped, not mis-paired.
    ooo = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 10000, "type": "commit", "audioMs": 9000},
        {"tWall": 10050, "type": "committed", "itemId": "a"},
        {"tWall": 19000, "type": "commit", "audioMs": 18000},
        {"tWall": 19050, "type": "committed", "itemId": "b"},
        {"tWall": 19800, "type": "completed", "itemId": "b"},  # b completes FIRST
        {"tWall": 22000, "type": "completed", "itemId": "a"},  # a's long tail lands LAST
        {"tWall": 28000, "type": "commit", "audioMs": 27000},
        {"tWall": 28050, "type": "committed", "itemId": "c"},  # never completes
    ]]
    s3 = latency_stats(ooo)
    assert s3["n"] == 2 and s3["finalLagMedianMs"] == 6400, s3  # median of {12000, 800}
    assert s3["finalLagP90Ms"] == 800, s3  # _p90 of 2 samples picks index 0 of sorted
    dg = [json.dumps(x) for x in [
        {"tWall": 1000, "type": "send", "audioMs": 0},
        {"tWall": 2000, "type": "send", "audioMs": 1000},
        {"tWall": 2500, "type": "result", "startS": 0, "durS": 1.0, "isFinal": True, "speechFinal": True, "words": 3},
    ]]
    s2 = latency_stats(dg)
    assert s2["n"] == 1 and s2["finalLagMedianMs"] == 500, s2
    import jiwer  # venv sanity
    assert abs(jiwer.wer("a b c", "a x c") - 1 / 3) < 1e-9
    print("make_report selftest OK")


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Run the selftest**

Run: `/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest`
Expected: `make_report selftest OK`

- [ ] **Step 3: Commit**

```bash
git add tools/stt-eval/py/make_report.py
git commit -m "feat(stt-eval): jiwer WER, latency, proper-noun and cost report generator

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 10: README + privacy documentation

**Files:**
- Create: `tools/stt-eval/README.md`

**Interfaces:**
- Consumes: the CLI surfaces of Tasks 3–9 (documented verbatim).
- Produces: the only end-user markdown doc for this feature.

- [ ] **Step 1: Write the README** (counts/methodology only — NO transcript text, NO speaker names, NO source filenames)

```markdown
# stt-eval — STT provider evaluation harness

Compares the STT providers iago can use, on real meeting audio:
**gpt-realtime-whisper** (OneCLI gateway WS), **Deepgram nova-3** (batch + streaming),
**parakeet-tdt-0.6b-v3** and **nemotron-speech-streaming-en** (local, onnx-asr).
Produces WER (vs an LLM-adjudicated gold), latency, RTF, and cost tables.

## PRIVACY — read first

The corpus audio and EVERYTHING derived from it (transcripts, gold, report,
excerpt lists, speaker names) is private. All outputs go to `/tmp/stt-eval/`
(override: `STT_EVAL_OUT`). **Never commit anything from there.** The corpus
location is referenced only via `STT_EVAL_AUDIO_DIR`
(default: `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`).
Committed docs may contain counts and methodology only. Never print or copy
`aoc_` gateway tokens or the Deepgram key
(`~/.iago-stt-eval-keys.env`, override: `STT_EVAL_KEYS_FILE`).

## Prerequisites

- OneCLI gateway running (dashboard 127.0.0.1:10254, proxy 10255). There is
  deliberately NO `OPENAI_API_KEY` — the gateway is the only OpenAI path.
- `ffmpeg`/`ffprobe`, `python3`, Node 22, repo `node_modules` (run from repo root).

## Run order (from the repo root)

    bash tools/stt-eval/setup.sh                    # venv + sanity checks
    node tools/stt-eval/lib/gateway.mjs --probe     # gateway reachable?
    node tools/stt-eval/extract-clips.mjs           # 3 x 15-min excerpts -> /tmp (once; slow mount)

    # accuracy legs (idempotent; --force to redo)
    for c in clip1 clip2 clip3; do node tools/stt-eval/run-grw.mjs --clip $c --mode accuracy; done
    for c in clip1 clip2 clip3; do node tools/stt-eval/run-deepgram.mjs --mode batch --clip $c; done
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model nemotron   # N/A allowed

    # latency leg (clip1, real-time)
    node tools/stt-eval/run-grw.mjs --clip clip1 --mode latency
    node tools/stt-eval/run-deepgram.mjs --mode stream --clip clip1

    # gold + report
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py
    # -> /tmp/stt-eval/report.md

## Budget

Hard cap **$5.00**, enforced before every paid call via the durable ledger
`~/.local/state/stt-eval/spend.jsonl` (kept OFF /tmp so a wipe can never reset the
cap; `STT_EVAL_OUT` relocates it for tests). Rates: gpt-realtime-whisper $0.017/min;
nova-3 $0.0077/min (English list rate — promos exist but the ledger never relies on
them); locals free; judge tokens estimated via
`STT_EVAL_JUDGE_USD_PER_MTOK_IN`/`_OUT` (defaults $5/$30 per Mtok, gpt-5.6-sol
standard tier). A full run costs ~$3.50-4.50.

## Design notes

- gpt-realtime-whisper uses the SAME session shape as production
  (`electron/audio/OpenAIStreamingSTT.ts`): `session.update` type `transcription`,
  `audio/pcm` @ 24 kHz, `delay: low`, `language: en`, no `turn_detection`; manual
  `input_audio_buffer.commit` every ~9 s of audio with a >=100 ms commit guard.
- Accuracy legs stream at 8x pace; the latency leg is real-time (pace 1).
- Gold: per 180 s window, all provider outputs + the time-matched Google-Meet
  reference slice are reconciled by gpt-5.6-sol (`reasoning_effort: medium`,
  no-invention rule, responses cached under /tmp). The Google reference is
  machine ASR — one adjudication voice, not ground truth.
- WER: jiwer over identically normalized text (lowercase, punctuation stripped,
  whitespace collapsed, standalone digits spelled out). Proper-noun recall is
  reported separately (fantasy vocab is a brutal test; gpt-realtime-whisper has
  no prompt steering).
- Local models transcribe in 30 s chunks (boundary words may split — caveat in
  the report). nemotron may be reported N/A if onnx-asr cannot load it.

## Tests

    node --test "tools/stt-eval/__tests__/*.test.mjs"
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
    /tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest

No network, no corpus access in tests. This is tooling — unit-ish sanity only.
```

- [ ] **Step 2: Verify the README leaks nothing private**

Run: `grep -nEi "clip[0-9]\.mp3|Transcript_Named|[A-Z][a-z]+ \([0-9]+s" tools/stt-eval/README.md; echo "scan exit: $?"`
Expected: `scan exit: 1` (no matches — no session filenames or transcript-format samples with names).

- [ ] **Step 3: Commit**

```bash
git add tools/stt-eval/README.md
git commit -m "docs(stt-eval): usage, privacy rules, budget, and design notes

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>"
```

---

### Task 11: THE EVAL RUN (execute everything, verify sanity, budget, report)

This task produces deliverables 2 and 3: the actual run and the results. It writes NO repo files (nothing to commit). Earlier smokes already populated some outputs; every command below is idempotent (each provider leg skips when its own mode-scoped output already exists) EXCEPT Step 2b, which deliberately passes `--force` and re-spends ~$0.05 each time it is run. The GRW latency leg writes to `transcripts/grw-latency/` and never touches the pace-8 accuracy artifacts in `transcripts/grw/`. Run each command from the repo root; give long-running commands generous timeouts (noted). If any leg throws `BUDGET STOP`, obey it: skip that leg, note it, and continue — never raise the cap.

**Files:**
- Create (all under `/tmp/stt-eval/`, NEVER committed): complete transcripts/traces/gold trees and `report.md`; plus the durable ledger `~/.local/state/stt-eval/spend.jsonl` (also never committed).

**Interfaces:**
- Consumes: every CLI from Tasks 3–10.
- Produces: `/tmp/stt-eval/report.md` + the run-verdict summary for the recap.

- [ ] **Step 1: Preflight**

```bash
bash tools/stt-eval/setup.sh
node tools/stt-eval/lib/gateway.mjs --probe
node --test "tools/stt-eval/__tests__/*.test.mjs"
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
node tools/stt-eval/extract-clips.mjs
```
Expected: all pass; manifest reports 3 clips.

- [ ] **Step 2: GRW accuracy legs (~$0.77 total; at pace 8 each clip ≈ 2–3 min wall; timeout ≥900 s each)**

```bash
node tools/stt-eval/run-grw.mjs --clip clip1 --mode accuracy
node tools/stt-eval/run-grw.mjs --clip clip2 --mode accuracy
node tools/stt-eval/run-grw.mjs --clip clip3 --mode accuracy
```
Expected per clip: `grw accuracy clipN: 100 segments, <n> words, $0.255, ...` with n > 1000. If a clip errors mid-stream at pace 8, retry once with `--pace 4 --force`. The runner hard-fails (writes NO output) on any commit/completion pairing mismatch — obey its retry hint rather than forcing past it.

- [ ] **Step 2b: Pace-sensitivity A/B guard (~$0.05; validates that 8x-paced accuracy is representative)**

```bash
node tools/stt-eval/run-grw.mjs --clip clip1 --mode accuracy --pace 1 --maxSeconds 180 --force
/tmp/stt-eval/venv/bin/python - <<'EOF'
import json, re, jiwer
def norm(t):
    t = re.sub(r"[^\w\s']", " ", t.lower())
    return re.sub(r"\s+", " ", t).strip()
def text(p, cap=None):
    segs = [json.loads(l) for l in open(p) if l.strip()]
    return " ".join(s["text"] for s in segs if cap is None or s["endS"] <= cap)
p8 = norm(text("/tmp/stt-eval/transcripts/grw/clip1.segments.jsonl", cap=180.5))
p1 = norm(text("/tmp/stt-eval/smoke/transcripts/grw/clip1.segments.jsonl"))
d = jiwer.wer(p1, p8)
print(f"pace-1 vs pace-8 disagreement WER: {d:.3f}")
assert d <= 0.20, ("PACE SENSITIVITY DETECTED: 8x-paced output diverges from real-time. "
                   "Re-run Step 2 with --pace 4 --force (then --pace 1 if it still trips) "
                   "before trusting the WER tables.")
EOF
```
Expected: disagreement WER well under 0.20 (typically <0.10 — same audio, same model; the residual is ASR nondeterminism). If the assert trips, follow its instruction and re-run this guard.

- [ ] **Step 3: Deepgram batch legs (~$0.35 total; timeout ≥300 s each)**

```bash
node tools/stt-eval/run-deepgram.mjs --mode batch --clip clip1
node tools/stt-eval/run-deepgram.mjs --mode batch --clip clip2
node tools/stt-eval/run-deepgram.mjs --mode batch --clip clip3
```
Expected: word counts in the thousands (clip1 may print "output exists, skipping" from Task 6 — fine).

- [ ] **Step 4: Local models (free; parakeet ≈ faster than real time on CPU; timeout ≥3600 s each)**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model parakeet
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/run_locals.py --model nemotron
```
Expected: parakeet: 3 clips × `30 chunks, <n> words, RTF <r<1>`. nemotron: the documented `N/A — could not load` line is the EXPECTED outcome (validation confirmed onnx-asr has no nemotron-speech-streaming-en; a successful load would mean the library added it — also fine).

- [ ] **Step 5: Latency leg — clip1, REAL TIME (each command takes ~15 min wall; timeout ≥1200 s; ~$0.37 total)**

```bash
node tools/stt-eval/run-grw.mjs --clip clip1 --mode latency
node tools/stt-eval/run-deepgram.mjs --mode stream --clip clip1
```
Expected: `grw latency clip1: 100 segments, ... wall ~900s` and `deepgram stream clip1: trace written, $0.116`.

- [ ] **Step 6: Gold adjudication (15 windows; ~$1.50–2.50 expected at $5/$30 per Mtok, cap-guarded per call; timeout ≥3600 s)**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py
```
Expected: 15 `clipN window k: judged|cache, <n> words` lines, then `clipN: gold written (5 windows)` × 3.

- [ ] **Step 7: Report**

```bash
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py
cat ~/.local/state/stt-eval/spend.jsonl | /tmp/stt-eval/venv/bin/python -c "import sys,json;print('TOTAL $%.2f'%sum(json.loads(l).get('estUsd',0) for l in sys.stdin if l.strip()))"
```
Expected: `report written: /tmp/stt-eval/report.md (total spend $<t>)` with t < 5.00.

- [ ] **Step 8: Sanity-verify the run (all must hold — fix and re-run the failing leg otherwise)**

```bash
for p in grw deepgram parakeet nemotron; do for c in clip1 clip2 clip3; do
  test -s /tmp/stt-eval/transcripts/$p/$c.segments.jsonl && echo "$p/$c OK" \
    || (grep -q '"na"' /tmp/stt-eval/transcripts/$p/$c.meta.json 2>/dev/null && echo "$p/$c N/A (documented)") \
    || echo "$p/$c MISSING"; done; done
ls -s /tmp/stt-eval/gold/clip{1,2,3}.gold.txt /tmp/stt-eval/traces/grw-latency-clip1.jsonl /tmp/stt-eval/traces/deepgram-stream-clip1.jsonl
grep -c "^|" /tmp/stt-eval/report.md
grep -A4 "## RECOMMENDATION" /tmp/stt-eval/report.md >/dev/null && echo "recommendation present"
```
Checklist: 12 provider×clip slots all `OK` or `N/A (documented)` (nemotron only); 3 non-empty gold files; both latency traces; WER values in the report are plausible (0.03–0.60 — if a provider shows >0.9, its segment/window alignment is broken: investigate before trusting the report); total spend < $5.00.

- [ ] **Step 9: Review the RECOMMENDATION section**

Read `/tmp/stt-eval/report.md`. Confirm the generated verdict sentences are consistent with the tables (the generator is rule-based; if the numbers tell a more nuanced story — e.g. GRW wins WER but loses proper-noun recall — append 2–4 sentences of nuance directly to the report's RECOMMENDATION section, editing `/tmp/stt-eval/report.md` in place). The recap to the user must convey: does gpt-realtime-whisper earn the primary STT slot vs nova-3 on accuracy/latency/cost, and are the locals viable fallbacks?

- [ ] **Step 10: Confirm nothing to commit**

Run: `git status --porcelain` — expected: empty (this task writes only under /tmp).

---

### Task 12: Final acceptance & repo hygiene

**Files:** none created — verification only.

**Interfaces:**
- Consumes: the full branch diff and `/tmp/stt-eval/report.md`.
- Produces: the final acceptance verdict for the recap.

- [ ] **Step 1: Full test sweep**

```bash
node --test "tools/stt-eval/__tests__/*.test.mjs"
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/adjudicate.py --selftest
/tmp/stt-eval/venv/bin/python tools/stt-eval/py/make_report.py --selftest
```
Expected: all pass (8 node tests across 5 files + 2 selftests).

- [ ] **Step 2: No repo TS files touched (makes tsc moot per the approved constraints)**

Run: `git diff $(git merge-base main HEAD)..HEAD --name-only | grep -v '^tools/stt-eval/' | grep -v '^docs/plans/'; echo "non-harness files changed: $?"`
Expected: `non-harness files changed: 1` (nothing outside `tools/stt-eval/` + the plan doc). If any `.ts` file appears, revert it or run `npx tsc --noEmit` and fix.

- [ ] **Step 3: Privacy audit of everything committed**

```bash
git log $(git merge-base main HEAD)..HEAD --format='%H %s%n%b' | grep -inE "clip[0-9]\.mp3|/mnt/d/Users/Dan.*mp3|aoc_[A-Za-z0-9]|DEEPGRAM_API_KEY=[A-Za-z0-9]" ; echo "commit-msg scan: $?"
git diff $(git merge-base main HEAD)..HEAD -- tools/ | grep -icE "aoc_[a-z0-9]{8}|deepgram_api_key=[a-z0-9]" ; echo "diff scan done"
```
Expected: `commit-msg scan: 1` (no matches) and diff scan count `0`. Also confirm no committed file contains transcript text: the only quoted strings in `tools/stt-eval/` must be code/synthetic-test strings.

- [ ] **Step 4: Working tree clean**

Run: `git status --porcelain`
Expected: empty output.

- [ ] **Step 5: Report the results summary**

Compose the recap from `/tmp/stt-eval/report.md`: the WER table, latency medians, total spend, and the RECOMMENDATION verdict (primary-slot decision + local-fallback viability + nemotron N/A reason if applicable). Quote metrics and the verdict only — no transcript excerpts, no speaker names, no source filenames.

---

## Self-Review (performed at plan-writing time)

**1. Spec coverage:**
- Harness committed at `tools/stt-eval/` → Tasks 1–10. ✔
- Actual eval run with outputs in `/tmp/stt-eval/`, report at `/tmp/stt-eval/report.md` → Task 11. ✔
- Summary reported back → Task 11 Step 9 + Task 12 Step 5. ✔
- 3 sessions × 15-min excerpts, era-spread, offsets avoiding first 2 min (we skip 10 min), ffmpeg, once-copy off slow mount → Task 4. ✔
- Exactly 4 providers; gpt-4o-*/whisper excluded (grep the plan: no task uses them) → Tasks 5–7. ✔
- GRW standalone WS client, repo-verified session shape, gateway auth, no OPENAI_API_KEY fallback → Tasks 3, 5. ✔
- Deepgram batch (accuracy) + streaming (latency), key from keys file, never printed → Task 6. ✔
- nemotron N/A escape hatch → Task 7 Step 5 + report N/A row. ✔
- Gold via gpt-5.6-sol, reasoning_effort medium, ~3-min chunks, no-invention rule, caching, judge spend tracked → Task 8. ✔
- WER via jiwer with the specified normalization + proper-noun sensitivity note (counts committed nowhere; names only in /tmp) → Task 9. ✔
- Latency leg: one excerpt, real-time, GRW ~9s commits + DG streaming, TTFI/TTF; locals RTF → Tasks 5, 6, 9, 11 Step 5. ✔
- Cost table with published prices + judge tokens; $5 hard cap enforced pre-spend and printed → Tasks 2, 9, 11. ✔
- `--selftest` for WER normalization + prompt assembly; no guard-test ceremony; no npm-test protocol; no TS touched → Tasks 8, 9, 12. ✔
- README with usage, privacy rule, `STT_EVAL_AUDIO_DIR` → Task 10. ✔
- Conventional commits with Amplifier trailer → every task. ✔

**1b. No silent deferrals:** every provider is exercised against real audio live within its own task (smokes) AND in the full run (Task 11) — no mocks or stubs stand in for any user-facing behavior. The only sanctioned reduction is nemotron→N/A, which the user explicitly pre-approved in the spec, and it must ship with the recorded reason in the report. No other requirement is deferred.

**2. Placeholder scan:** no TBD/TODO/"similar to Task N"; every code step contains the full code; commands carry expected outputs.

**3. Type consistency:** file-contract paths and schemas are defined once (Global Constraints) and referenced by exact name in Tasks 4–9; `makeCommitter`/`streamPcm`/`extractClipPcm`/`getGatewayContext`/`buildWsOptions`/`scrub`/`outRoot`/`assertBudget`/`addSpend` signatures match at every use site; trace-line schemas produced in Tasks 5/6 match `latency_stats()` consumption in Task 9 (verified against the selftest fixtures); segment JSONL keys (`startS`,`endS`,`text`) and meta keys (`audioSeconds`,`wallSeconds`,`rtf`,`na`) are identical across producers and consumers.

**Known risks the implementer may hit (documented, not gaps):** onnx-asr registry names for the two local models are best-effort candidates — Task 7 gives the recovery procedure for parakeet (must work) and the N/A path for nemotron (pre-approved); GRW at pace 8 is assumed tolerable by the realtime API — Tasks 5/11 give the pace-4 fallback; `jiwer.process_words` is the current API — if the installed jiwer is older, use `jiwer.compute_measures(gold, hyp)` which returns the same fields as a dict.



