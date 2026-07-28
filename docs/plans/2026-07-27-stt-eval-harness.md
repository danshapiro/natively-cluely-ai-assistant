# STT Evaluation Harness Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Build a standalone eval harness at `tools/stt-eval/` that streams real meeting-audio clips to three STT providers concurrently (gpt-realtime-whisper, gpt-4o-transcribe, Deepgram nova-3) and produces accuracy (WER), latency (TTFI, finalization lag), segmentation, and cost comparisons.

**Architecture:** Pure-logic modules (reference parser, WER, clip selection, commit-guard endpointing, metrics) are unit-tested with `node --test`; I/O modules (ffmpeg extraction, OneCLI gateway auth, WS providers) are thin and verified live. One module per provider implements a tiny common interface (`{name, rate, run(clip)}`) so adding providers later is one new file. The orchestrator runs clips sequentially and the three providers concurrently per clip, writing a deterministic manifest, full `results.json`, and `report.md` to a gitignored `results/` dir.

**Tech Stack:** Node 22 ESM (`.mjs`, repo has no `"type":"module"` so `.mjs` is mandatory), `ws` (^8.19.0, already in root deps), `https-proxy-agent` (^7.0.6, already in root deps), `ffmpeg` (verified in WSL), `node --test`. No new dependencies. No app/Electron code changes.

## Global Constraints

- **Privacy (hard rules):** never copy audio or transcript content into the repo; all eval outputs (which contain transcript text) go to `tools/stt-eval/results/` which MUST be gitignored; no transcript content, key material, or gateway tokens in committed files, commit messages, or logs beyond the local results dir. Reference the corpus by absolute path only.
- **Corpus (absolute path):** `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts` — 40 `.mp3` sessions, filenames contain `&`, spaces, parens, and a mix of en-dash `–` and hyphen `-`. **Quote every path in shell commands.**
- **Reference transcripts are Google-Meet machine ASR** — comparative reference, NOT absolute ground truth. `report.md` must state this caveat.
- **OpenAI auth is via the OneCLI gateway only.** There is NO `OPENAI_API_KEY` in the environment (deliberate). If the gateway is down, fail with a clear message — never fall back to env keys. Never log the `aoc_` token (scrub all logs/errors).
- **Deepgram key:** `DEEPGRAM_API_KEY` from `~/.iago-stt-eval-keys.env` (exists, 600 perms, outside repo). Never print it.
- **Never commit:** audio, transcripts, results, keys, spike scripts.
- **Forbidden commands:** `npm run dist`, `npm start`, plain `npm test` (never terminates in WSL).
- **Full eval run happens AFTER merge (operator does it).** This plan runs at most a 1-clip 60s pilot during verification (< $0.05).
- **Tests:** `node --test tools/stt-eval/__tests__/` only (standalone tooling; the `dist-electron` import convention does NOT apply). Live-network paths are excluded from default tests. Baseline protocol per `docs/plans/2026-07-24-gpt-5-6-model-config.md`: only NEW failures count — since no `electron/` code is touched, the repo sweep is not required; run only the new tool tests.
- **Commits:** conventional commits, each with the Amplifier co-author trailer:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- **`docs/` is gitignored** — this plan file itself is committed with `git add -f`. The harness README lives at `tools/stt-eval/README.md` (not under `docs/`), and is the only end-user markdown doc for this feature.

## File Structure

```
tools/stt-eval/
├── .gitignore                    # results/ (tool-local, precedent: tools/poc/.gitignore)
├── README.md                     # usage, key sourcing, privacy, add-a-provider, caveats
├── run-eval.mjs                  # CLI entry + orchestrator (clips sequential, providers concurrent)
├── lib/
│   ├── args.mjs                  # hand-rolled CLI arg parsing (audio-fixtures precedent)
│   ├── referenceParser.mjs       # 'Speaker (Ns - Ms):' CRLF parser + clip windowing
│   ├── wer.mjs                   # text normalization + word-level edit distance
│   ├── corpus.mjs                # session pairing, seeded PRNG, speech-dense window selection, manifest
│   ├── commitGuard.mjs           # pure RMS-silence endpointing (iago emulation) for gpt-realtime-whisper
│   ├── audio.mjs                 # ffmpeg mp3 -> PCM16 extraction + per-run cache
│   ├── pacer.mjs                 # real-time (or --pace) chunked PCM streaming
│   ├── gateway.mjs               # OneCLI gateway token/CA fetch, proxied WS options, secret scrubbing
│   ├── metrics.mjs               # WER/TTFI/lag/segmentation/cost per clip + aggregation
│   └── report.mjs                # results.json, report.md, console summary table
├── providers/
│   ├── openaiRealtime.mjs        # gpt-realtime-whisper (manual commit) + gpt-4o-transcribe (server_vad)
│   └── deepgram.mjs              # nova-3 streaming via raw ws
└── __tests__/
    ├── args.test.mjs
    ├── referenceParser.test.mjs
    ├── wer.test.mjs
    ├── corpus.test.mjs
    ├── commitGuard.test.mjs
    ├── pacer.test.mjs
    ├── gateway.test.mjs          # scrubbing only (pure) — no network
    ├── metrics.test.mjs
    └── report.test.mjs
```

Repo conventions honored: flat `.mjs` with `#!/usr/bin/env node` + `Usage:` block header (precedent `tools/audio-fixtures/`), no `package.json` under `tools/` (resolves `ws`/`https-proxy-agent` from root `node_modules`), tests co-located in `__tests__/` named `<subject>.test.mjs`.

---

### Task 1: Scaffolding, .gitignore, and CLI argument parsing

**Files:**
- Create: `tools/stt-eval/.gitignore`
- Create: `tools/stt-eval/lib/args.mjs`
- Test: `tools/stt-eval/__tests__/args.test.mjs`

**Interfaces:**
- Consumes: nothing (first task).
- Produces: `parseArgs(argv) -> {sessions, clipsPerSession, clipSeconds, seed, pace, corpusDir, outDir, manifestOnly, help}` — plain object, numbers already parsed. Defaults: `sessions=4`, `clipsPerSession=2`, `clipSeconds=180`, `seed=42`, `pace=1.0`, `corpusDir='/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts'`, `outDir='tools/stt-eval/results'`, `manifestOnly=false`, `help=false`. Unknown flag → throws `Error('Unknown flag: <flag>')`. Also exports `USAGE` (string).

- [ ] **Step 1: Create the tool-local .gitignore**

```bash
mkdir -p tools/stt-eval/lib tools/stt-eval/providers tools/stt-eval/__tests__
printf 'results/\n' > tools/stt-eval/.gitignore
```

- [ ] **Step 2: Write the failing test**

Create `tools/stt-eval/__tests__/args.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs } from '../lib/args.mjs';

test('defaults match spec', () => {
  const a = parseArgs([]);
  assert.equal(a.sessions, 4);
  assert.equal(a.clipsPerSession, 2);
  assert.equal(a.clipSeconds, 180);
  assert.equal(a.seed, 42);
  assert.equal(a.pace, 1.0);
  assert.equal(a.corpusDir, '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts');
  assert.equal(a.outDir, 'tools/stt-eval/results');
  assert.equal(a.manifestOnly, false);
});

test('flags override defaults and parse numbers', () => {
  const a = parseArgs(['--sessions', '1', '--clips-per-session', '1',
    '--clip-seconds', '60', '--seed', '7', '--pace', '4', '--manifest-only']);
  assert.equal(a.sessions, 1);
  assert.equal(a.clipsPerSession, 1);
  assert.equal(a.clipSeconds, 60);
  assert.equal(a.seed, 7);
  assert.equal(a.pace, 4);
  assert.equal(a.manifestOnly, true);
});

test('unknown flag throws', () => {
  assert.throws(() => parseArgs(['--bogus']), /Unknown flag: --bogus/);
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/args.test.mjs`
Expected: FAIL — `Cannot find module .../lib/args.mjs`

- [ ] **Step 4: Write the implementation**

Create `tools/stt-eval/lib/args.mjs`:

```js
// CLI argument parsing for the STT eval harness (hand-rolled, audio-fixtures precedent).

export const USAGE = `Usage: node tools/stt-eval/run-eval.mjs [options]

Options:
  --sessions N            sessions to sample (default 4)
  --clips-per-session M   clips per session (default 2)
  --clip-seconds S        clip duration in seconds (default 180)
  --seed X                deterministic selection seed (default 42)
  --pace F                streaming pace factor; 1.0 = real time (default 1.0)
  --corpus-dir PATH       corpus directory (default: the summarize-dnd transcripts dir)
  --out-dir PATH          results root (default tools/stt-eval/results)
  --manifest-only         write manifest.json and exit (no audio, no network)
  --help                  show this help
`;

const DEFAULTS = {
  sessions: 4,
  clipsPerSession: 2,
  clipSeconds: 180,
  seed: 42,
  pace: 1.0,
  corpusDir: '/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts',
  outDir: 'tools/stt-eval/results',
  manifestOnly: false,
  help: false,
};

const NUMERIC = {
  '--sessions': 'sessions',
  '--clips-per-session': 'clipsPerSession',
  '--clip-seconds': 'clipSeconds',
  '--seed': 'seed',
  '--pace': 'pace',
};
const STRINGS = { '--corpus-dir': 'corpusDir', '--out-dir': 'outDir' };
const BOOLS = { '--manifest-only': 'manifestOnly', '--help': 'help' };

export function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag in NUMERIC) {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v)) throw new Error(`Invalid number for ${flag}`);
      out[NUMERIC[flag]] = v;
    } else if (flag in STRINGS) {
      out[STRINGS[flag]] = argv[++i];
    } else if (flag in BOOLS) {
      out[BOOLS[flag]] = true;
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return out;
}
```

- [ ] **Step 5: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/args.test.mjs`
Expected: PASS (3 tests)

- [ ] **Step 6: Commit**

```bash
git add tools/stt-eval/.gitignore tools/stt-eval/lib/args.mjs tools/stt-eval/__tests__/args.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): scaffold tools/stt-eval with gitignored results and CLI arg parsing

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 2: Reference transcript parser + clip windowing

**Files:**
- Create: `tools/stt-eval/lib/referenceParser.mjs`
- Test: `tools/stt-eval/__tests__/referenceParser.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `parseReference(text: string) -> Array<{speaker: string, startS: number, endS: number, text: string}>` — parses the Google-Meet format `Speaker (48s - 49s):\r\ntext\r\n\r\n` (CRLF or LF; hyphen or en-dash between offsets; multi-line segment text joined with a space).
  - `windowReference(segments, offsetS: number, durationS: number) -> string` — concatenated speaker-stripped text of all segments whose `startS` is in `[offsetS, offsetS + durationS)`, joined by single spaces.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/referenceParser.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReference, windowReference } from '../lib/referenceParser.mjs';

const SAMPLE =
  'Dan (48s - 49s):\r\nHello there.\r\n\r\n' +
  'Alice (50s - 62s):\r\nLet\'s roll initiative.\r\nEveryone ready?\r\n\r\n' +
  'Bob (63s \u2013 70s):\r\nNatural twenty.\r\n\r\n';

test('parses CRLF segments with speaker and offsets', () => {
  const segs = parseReference(SAMPLE);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { speaker: 'Dan', startS: 48, endS: 49, text: 'Hello there.' });
  assert.equal(segs[1].text, "Let's roll initiative. Everyone ready?");
});

test('accepts en-dash between offsets', () => {
  const segs = parseReference(SAMPLE);
  assert.deepEqual(segs[2], { speaker: 'Bob', startS: 63, endS: 70, text: 'Natural twenty.' });
});

test('accepts LF-only input', () => {
  const segs = parseReference('Dan (5s - 6s):\nhi\n\n');
  assert.equal(segs.length, 1);
  assert.equal(segs[0].text, 'hi');
});

test('windowReference cuts by startS and strips speakers', () => {
  const segs = parseReference(SAMPLE);
  // window [50, 60): only Alice's segment starts inside it
  assert.equal(windowReference(segs, 50, 10), "Let's roll initiative. Everyone ready?");
  // window [0, 100): everything
  assert.equal(
    windowReference(segs, 0, 100),
    "Hello there. Let's roll initiative. Everyone ready? Natural twenty."
  );
  // empty window
  assert.equal(windowReference(segs, 200, 10), '');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/referenceParser.test.mjs`
Expected: FAIL — `Cannot find module .../lib/referenceParser.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/referenceParser.mjs`:

```js
// Parser for Google-Meet reference transcripts:
//   Speaker (48s - 49s):\r\ntext...\r\n\r\n
// CRLF or LF line endings; ' - ' may be a hyphen or an en-dash.
// NOTE: these references are machine ASR — a comparative reference, not ground truth.

const HEADER_RE = /^(.+?)\s+\((\d+)s\s*[-\u2013\u2014]\s*(\d+)s\):$/;

export function parseReference(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const segments = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(HEADER_RE);
    if (m) {
      if (current) segments.push(finish(current));
      current = { speaker: m[1], startS: Number(m[2]), endS: Number(m[3]), lines: [] };
    } else if (current && line.trim() !== '') {
      current.lines.push(line.trim());
    } else if (current && line.trim() === '' && current.lines.length > 0) {
      segments.push(finish(current));
      current = null;
    }
  }
  if (current && current.lines.length > 0) segments.push(finish(current));
  return segments;
}

function finish(c) {
  return { speaker: c.speaker, startS: c.startS, endS: c.endS, text: c.lines.join(' ') };
}

export function windowReference(segments, offsetS, durationS) {
  return segments
    .filter((s) => s.startS >= offsetS && s.startS < offsetS + durationS)
    .map((s) => s.text)
    .join(' ');
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/referenceParser.test.mjs`
Expected: PASS (4 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/referenceParser.mjs tools/stt-eval/__tests__/referenceParser.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): reference transcript parser with clip windowing

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 3: WER — normalization + word-level edit distance

**Files:**
- Create: `tools/stt-eval/lib/wer.mjs`
- Test: `tools/stt-eval/__tests__/wer.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `normalizeText(s: string) -> string` — lowercase; en/em dashes → space; strip all chars except `[a-z0-9' ]`; drop apostrophes not inside a word; **standalone single digits 0–9 spelled out** (`3` → `three`; multi-digit numbers like `20` left as digits on both sides — the documented, consistent choice); collapse whitespace.
  - `wordErrorRate(refText: string, hypText: string) -> {wer: number, substitutions: number, insertions: number, deletions: number, refWords: number}` — normalizes both sides, then word-level Levenshtein. `refWords === 0` → `wer` is `0` if hyp empty, else `Infinity` is wrong — use `hypWords.length` errors and `wer = hypWords.length > 0 ? 1 : 0`.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/wer.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, wordErrorRate } from '../lib/wer.mjs';

test('normalization: lowercase, punctuation, digits, whitespace', () => {
  assert.equal(
    normalizeText("Hello, World!  It's 3 PM \u2014 okay?"),
    "hello world it's three pm okay"
  );
  // multi-digit numbers stay digits (documented choice)
  assert.equal(normalizeText('roll a 20, not a 2'), 'roll a 20 not a two');
});

test('identical texts have zero WER', () => {
  const r = wordErrorRate('The cat sat on the mat.', 'the cat sat on the mat');
  assert.equal(r.wer, 0);
  assert.equal(r.refWords, 6);
});

test('single deletion', () => {
  const r = wordErrorRate('the cat sat on the mat', 'the cat sat on mat');
  assert.equal(r.deletions, 1);
  assert.equal(r.substitutions, 0);
  assert.equal(r.insertions, 0);
  assert.ok(Math.abs(r.wer - 1 / 6) < 1e-9);
});

test('substitution and insertion', () => {
  // ref: "the cat sat" hyp: "the big dog sat" -> 1 sub (cat->dog) + 1 ins (big)
  const r = wordErrorRate('the cat sat', 'the big dog sat');
  assert.equal(r.substitutions, 1);
  assert.equal(r.insertions, 1);
  assert.ok(Math.abs(r.wer - 2 / 3) < 1e-9);
});

test('empty reference edge case', () => {
  assert.equal(wordErrorRate('', '').wer, 0);
  assert.equal(wordErrorRate('', 'hello').wer, 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/wer.test.mjs`
Expected: FAIL — `Cannot find module .../lib/wer.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/wer.mjs`:

```js
// WER = word-level Levenshtein distance / reference word count, after normalization.
// Normalization policy (documented, applied identically to reference and hypothesis):
//   lowercase; dashes -> space; keep only [a-z0-9'] within words; drop stray apostrophes;
//   standalone single digits 0-9 spelled out; multi-digit numbers left as digits;
//   whitespace collapsed.

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

export function normalizeText(s) {
  const words = s
    .toLowerCase()
    .replace(/[\u2013\u2014-]/g, ' ')
    .replace(/[^a-z0-9' ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean)
    .map((w) => (/^[0-9]$/.test(w) ? DIGIT_WORDS[Number(w)] : w));
  return words.join(' ');
}

export function wordErrorRate(refText, hypText) {
  const ref = normalizeText(refText).split(' ').filter(Boolean);
  const hyp = normalizeText(hypText).split(' ').filter(Boolean);
  if (ref.length === 0) {
    return {
      wer: hyp.length > 0 ? 1 : 0,
      substitutions: 0, insertions: hyp.length, deletions: 0, refWords: 0,
    };
  }
  // DP over (ref x hyp) tracking operation counts.
  const rows = ref.length + 1;
  const cols = hyp.length + 1;
  // cell: [cost, subs, ins, dels]
  let prev = new Array(cols);
  for (let j = 0; j < cols; j++) prev[j] = [j, 0, j, 0];
  for (let i = 1; i < rows; i++) {
    const cur = new Array(cols);
    cur[0] = [i, 0, 0, i];
    for (let j = 1; j < cols; j++) {
      if (ref[i - 1] === hyp[j - 1]) {
        cur[j] = [...prev[j - 1]];
      } else {
        const sub = prev[j - 1], ins = cur[j - 1], del = prev[j];
        if (sub[0] <= ins[0] && sub[0] <= del[0]) {
          cur[j] = [sub[0] + 1, sub[1] + 1, sub[2], sub[3]];
        } else if (ins[0] <= del[0]) {
          cur[j] = [ins[0] + 1, ins[1], ins[2] + 1, ins[3]];
        } else {
          cur[j] = [del[0] + 1, del[1], del[2], del[3] + 1];
        }
      }
    }
    prev = cur;
  }
  const [cost, substitutions, insertions, deletions] = prev[cols - 1];
  return { wer: cost / ref.length, substitutions, insertions, deletions, refWords: ref.length };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/wer.test.mjs`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/wer.mjs tools/stt-eval/__tests__/wer.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): WER with documented normalization and word edit distance

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 4: Deterministic corpus selection + manifest

**Files:**
- Create: `tools/stt-eval/lib/corpus.mjs`
- Test: `tools/stt-eval/__tests__/corpus.test.mjs`

**Interfaces:**
- Consumes: `parseReference` from Task 2 (in the I/O wrapper only).
- Produces:
  - `mulberry32(seed: number) -> () => number` — deterministic PRNG in `[0,1)`.
  - `extractDateKey(name: string) -> string|null` — extracts `'2024_11_12 19_51'` via `/(\d{4}[_-]\d{2}[_-]\d{2} \d{2}_\d{2})/`, normalizing `-` to `_` in the returned key (validated against the real corpus: 2 sessions use hyphenated dates `2025-06-10 19_30 GMT-7`; the rest use underscores).
  - `pairSessions(fileNames: string[]) -> Array<{dateKey, mp3, transcript}>` — pairs each `.mp3` with a reference by shared date key; transcript preference order: `*_Transcript_Named.txt`, then `*_Transcript_Raw.txt`, then `*_Transcript.txt`, then `* - Transcript.txt` (any dash) — all four variants exist in the real corpus; unpaired mp3s dropped; result sorted by `dateKey` ascending.
  - `selectSessions(pairs, n: number) -> pairs` — n sessions evenly spread across the date-sorted list (`idx = Math.round(i * (len - 1) / (n - 1))`, dedup; all if `n >= len`).
  - `selectWindows(segments, {clipSeconds, clipsPerSession, seed, skipFirstS = 600}) -> Array<{offsetS, durationS, wordDensity}>` — candidate window starts are segment `startS` values with `startS >= skipFirstS` and `startS + clipSeconds <=` last segment `endS`; density = reference words starting inside the window / clipSeconds; sort candidates by density desc (tie-break lower `offsetS`), greedily build a MUTUALLY NON-OVERLAPPING pool of up to `3 * clipsPerSession` windows, seeded-shuffle the pool with `mulberry32(seed)`, take the first `clipsPerSession`, sorted by `offsetS`. Same seed → identical output.
  - `buildManifest({corpusDir, args, readDir, readFile}) -> {seed, clipSeconds, corpusDir, unpairedMp3s, sessions: [{dateKey, mp3, transcript, clips: [{clipId, offsetS, durationS, wordDensity}]}]}` — I/O wrapper (`readDir`/`readFile` injected for testability); `clipId` format `s<NN>c<NN>` (e.g. `s01c02`); skips sessions whose reference fails to parse or yields no eligible window, pulling the next spread session if available; `unpairedMp3s` lists mp3 filenames that found no transcript (the real corpus has at least one) so drops are visible, never silent.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/corpus.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mulberry32, extractDateKey, pairSessions, selectSessions, selectWindows,
} from '../lib/corpus.mjs';

test('mulberry32 is deterministic', () => {
  const a = mulberry32(42), b = mulberry32(42);
  const seqA = [a(), a(), a()], seqB = [b(), b(), b()];
  assert.deepEqual(seqA, seqB);
  seqA.forEach((v) => assert.ok(v >= 0 && v < 1));
});

test('extractDateKey handles en-dash and hyphen filenames', () => {
  assert.equal(
    extractDateKey('D&D Meet - 2024_11_12 19_51 PST - Recording.mp3'),
    '2024_11_12 19_51'
  );
  assert.equal(
    extractDateKey('D&D Meet \u2013 2025_01_07 19_02 PST \u2013 Recording.mp3'),
    '2025_01_07 19_02'
  );
  // 2 real sessions use hyphenated dates — key is normalized to underscores
  assert.equal(
    extractDateKey('D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3'),
    '2025_06_10 19_30'
  );
  assert.equal(extractDateKey('unrelated.txt'), null);
});

test('pairSessions prefers Named > Raw > _Transcript > legacy Transcript', () => {
  const files = [
    'D&D Meet - 2024_11_12 19_51 PST - Recording.mp3',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Raw.txt',
    'D&D Meet - 2024_11_12 19_51 PST - Recording_Transcript_Named.txt',
    'D&D Meet \u2013 2023_05_02 19_00 PST \u2013 Recording.mp3',
    'D&D Meet \u2013 2023_05_02 19_00 PST \u2013 Transcript.txt',
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording.mp3',      // real corpus: hyphenated date
    'D&D Meet - 2025-06-10 19_30 GMT-7 - Recording_Transcript.txt', // real corpus: bare _Transcript variant
    'D&D Meet - 2022_01_01 10_00 PST - Recording.mp3', // no transcript -> dropped
  ];
  const pairs = pairSessions(files);
  assert.equal(pairs.length, 3);
  assert.equal(pairs[0].dateKey, '2023_05_02 19_00'); // sorted ascending
  assert.match(pairs[0].transcript, /\u2013 Transcript\.txt$/);
  assert.match(pairs[1].transcript, /_Transcript_Named\.txt$/);
  assert.equal(pairs[2].dateKey, '2025_06_10 19_30'); // normalized key
  assert.match(pairs[2].transcript, /Recording_Transcript\.txt$/);
});

test('selectSessions spreads across the date range', () => {
  const pairs = ['a', 'b', 'c', 'd', 'e'].map((k, i) => ({ dateKey: `${i}`, mp3: k }));
  const picked = selectSessions(pairs, 3);
  assert.deepEqual(picked.map((p) => p.dateKey), ['0', '2', '4']);
  assert.equal(selectSessions(pairs, 10).length, 5);
});

function synthSegments() {
  // Dense speech 700-1300s (a 5-word segment every 10s), sparse after.
  const segs = [];
  for (let t = 700; t < 1300; t += 10) {
    segs.push({ speaker: 'X', startS: t, endS: t + 8, text: 'one two three four five' });
  }
  for (let t = 1300; t < 2600; t += 120) {
    segs.push({ speaker: 'X', startS: t, endS: t + 5, text: 'hi' });
  }
  return segs;
}

test('selectWindows is deterministic for the same seed', () => {
  const opts = { clipSeconds: 180, clipsPerSession: 2, seed: 42 };
  const w1 = selectWindows(synthSegments(), opts);
  const w2 = selectWindows(synthSegments(), opts);
  assert.deepEqual(w1, w2);
  assert.equal(w1.length, 2);
});

test('selectWindows skips the first 10 minutes and prefers dense windows', () => {
  const w = selectWindows(synthSegments(), { clipSeconds: 180, clipsPerSession: 2, seed: 42 });
  for (const clip of w) {
    assert.ok(clip.offsetS >= 600, `offset ${clip.offsetS} must be >= 600`);
    assert.ok(clip.wordDensity > 0);
  }
  // non-overlapping
  const [a, b] = w;
  assert.ok(b.offsetS >= a.offsetS + a.durationS || a.offsetS >= b.offsetS + b.durationS);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/corpus.test.mjs`
Expected: FAIL — `Cannot find module .../lib/corpus.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/corpus.mjs`:

```js
// Deterministic clip sampling over the meeting-audio corpus.
// Sessions are paired mp3<->reference by a date key extracted from the filename
// (robust to en-dash vs hyphen variance), spread across the corpus date range,
// and windows are chosen by reference-transcript word density (cheaper and more
// robust than audio analysis). All randomness flows through mulberry32(seed).

import { parseReference } from './referenceParser.mjs';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Real corpus census (2026-07-27): 38 sessions use '2024_11_12 19_51' keys,
// 2 use hyphenated dates '2025-06-10 19_30' — accept both, normalize to '_'
// so keys stay uniform and date-sortable.
const DATE_KEY_RE = /(\d{4}[_-]\d{2}[_-]\d{2} \d{2}_\d{2})/;

export function extractDateKey(name) {
  const m = name.match(DATE_KEY_RE);
  return m ? m[1].replace(/-/g, '_') : null;
}

// All four variants exist in the real corpus (incl. 2 bare '..._Transcript.txt').
const TRANSCRIPT_PREFERENCE = [
  /_Transcript_Named\.txt$/,
  /_Transcript_Raw\.txt$/,
  /_Transcript\.txt$/,
  /[-\u2013\u2014]\s*Transcript\.txt$/,
];

export function pairSessions(fileNames) {
  const byKey = new Map();
  for (const name of fileNames) {
    const key = extractDateKey(name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, { mp3: null, transcripts: [] });
    const entry = byKey.get(key);
    if (name.endsWith('.mp3')) entry.mp3 = name;
    else if (name.endsWith('.txt')) entry.transcripts.push(name);
  }
  const pairs = [];
  for (const [dateKey, { mp3, transcripts }] of byKey) {
    if (!mp3) continue;
    let transcript = null;
    for (const re of TRANSCRIPT_PREFERENCE) {
      transcript = transcripts.find((t) => re.test(t)) ?? null;
      if (transcript) break;
    }
    if (transcript) pairs.push({ dateKey, mp3, transcript });
  }
  return pairs.sort((a, b) => a.dateKey.localeCompare(b.dateKey));
}

export function selectSessions(pairs, n) {
  if (n >= pairs.length) return [...pairs];
  if (n === 1) return [pairs[0]];
  const idxs = new Set();
  for (let i = 0; i < n; i++) idxs.add(Math.round((i * (pairs.length - 1)) / (n - 1)));
  return [...idxs].sort((a, b) => a - b).map((i) => pairs[i]);
}

export function selectWindows(segments, { clipSeconds, clipsPerSession, seed, skipFirstS = 600 }) {
  if (segments.length === 0) return [];
  const lastEnd = segments[segments.length - 1].endS;
  const candidates = [];
  for (const seg of segments) {
    const start = seg.startS;
    if (start < skipFirstS) continue;
    if (start + clipSeconds > lastEnd) continue;
    const words = segments
      .filter((s) => s.startS >= start && s.startS < start + clipSeconds)
      .reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
    candidates.push({ offsetS: start, durationS: clipSeconds, wordDensity: words / clipSeconds });
  }
  candidates.sort((a, b) => b.wordDensity - a.wordDensity || a.offsetS - b.offsetS);
  // Build a MUTUALLY NON-OVERLAPPING pool of the densest windows (up to 3*M),
  // so any M drawn from it are valid; then seeded-shuffle and take the first M.
  // This guarantees M windows whenever the session has room for them, while the
  // seed still meaningfully varies WHICH dense windows are chosen.
  const pool = [];
  for (const c of candidates) {
    if (pool.length >= 3 * clipsPerSession) break;
    const overlaps = pool.some(
      (p) => c.offsetS < p.offsetS + p.durationS && p.offsetS < c.offsetS + c.durationS
    );
    if (!overlaps) pool.push(c);
  }
  const rand = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, clipsPerSession).sort((a, b) => a.offsetS - b.offsetS);
}

// I/O wrapper. readDir(dir) -> string[] names; readFile(path) -> string.
export function buildManifest({ corpusDir, args, readDir, readFile }) {
  const names = readDir(corpusDir);
  const pairs = pairSessions(names);
  if (pairs.length === 0) {
    throw new Error(`No mp3+transcript session pairs found in ${corpusDir}`);
  }
  const pairedMp3 = new Set(pairs.map((p) => p.mp3));
  const unpairedMp3s = names.filter((n) => n.endsWith('.mp3') && !pairedMp3.has(n));
  const spread = selectSessions(pairs, args.sessions);
  const remaining = pairs.filter((p) => !spread.includes(p));
  const sessions = [];
  const queue = [...spread, ...remaining];
  for (const pair of queue) {
    if (sessions.length >= Math.min(args.sessions, pairs.length)) break;
    let segments;
    try {
      segments = parseReference(readFile(`${corpusDir}/${pair.transcript}`));
    } catch {
      continue;
    }
    const windows = selectWindows(segments, {
      clipSeconds: args.clipSeconds,
      clipsPerSession: args.clipsPerSession,
      seed: args.seed,
    });
    if (windows.length === 0) continue;
    const sIdx = sessions.length + 1;
    sessions.push({
      dateKey: pair.dateKey,
      mp3: pair.mp3,
      transcript: pair.transcript,
      clips: windows.map((w, i) => ({
        clipId: `s${String(sIdx).padStart(2, '0')}c${String(i + 1).padStart(2, '0')}`,
        ...w,
      })),
    });
  }
  return {
    seed: args.seed,
    clipSeconds: args.clipSeconds,
    corpusDir,
    unpairedMp3s, // dropped mp3s stay visible, never silent (real corpus has >=1)
    sessions,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/corpus.test.mjs`
Expected: PASS (6 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/corpus.mjs tools/stt-eval/__tests__/corpus.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): deterministic session pairing and speech-dense clip selection

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 5: Commit-guard endpointing (iago emulation, pure)

**Files:**
- Create: `tools/stt-eval/lib/commitGuard.mjs`
- Test: `tools/stt-eval/__tests__/commitGuard.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `class CommitGuard` with:
  - `constructor({silenceRmsThreshold = 30, hangoverMs = 600, forceCommitMs = 30000, minCommitMs = 100})` — defaults emulate iago's SYSTEM-AUDIO endpointing path (native `native-module/src/silence_suppression.rs:77-84`: RMS threshold 30.0, hangover 600ms, no VAD), the right analog for meeting recordings. The mic path (threshold 100 / 500ms hangover + WebRTC-VAD + adaptive noise-floor threshold) is deliberately NOT emulated. Force ceiling 30000ms and ≥100ms guard match production values (`OpenAIStreamingSTT.ts:69,74`). Fidelity caveats (must be stated in README + report): production computes RMS on 20ms@16kHz frames, uses an adaptive threshold, and suppresses silent frames so silence barely counts toward the 30s ceiling; the harness uses fixed-threshold 100ms chunks and counts all audio. Corpus RMS histograms (validated 2026-07-27) show silence mass at RMS 0–25, safely below 30, with 4–6 sub-threshold runs ≥ hangover per minute — commits will fire.
  - `onChunk(chunk: Int16Array, chunkMs: number) -> 'commit' | null` — call after each appended chunk; returns `'commit'` when the harness must send `input_audio_buffer.commit`.
  - `flush() -> 'commit' | null` — final flush at end of audio; commits if ≥ `minCommitMs` of uncommitted audio remains.
  - Commit rules: hangover commit fires when speech has occurred since the last commit AND ≥ `hangoverMs` of consecutive silence has accumulated AND ≥ `minCommitMs` audio is buffered; force commit fires when ≥ `forceCommitMs` audio is buffered regardless of silence. Any commit resets buffered-audio, speech, and silence counters.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/commitGuard.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommitGuard } from '../lib/commitGuard.mjs';

const CHUNK_MS = 100;
const speech = () => new Int16Array(2400).fill(1000); // RMS 1000 >= 30
const silence = () => new Int16Array(2400); // RMS 0 < 30

function feed(guard, chunks) {
  const commits = [];
  let t = 0;
  for (const c of chunks) {
    t += CHUNK_MS;
    if (guard.onChunk(c, CHUNK_MS) === 'commit') commits.push(t);
  }
  return commits;
}

test('speech then 600ms silence triggers exactly one commit', () => {
  const g = new CommitGuard({});
  const chunks = [...Array(5).fill(0).map(speech), ...Array(15).fill(0).map(silence)];
  const commits = feed(g, chunks);
  assert.equal(commits.length, 1);
  assert.equal(commits[0], 1100); // 500ms speech + 600ms silence hangover
});

test('silence-only audio never commits via hangover', () => {
  const g = new CommitGuard({});
  assert.deepEqual(feed(g, Array(50).fill(0).map(silence)), []);
});

test('hangover does not fire before 600ms of silence', () => {
  const g = new CommitGuard({});
  const commits = feed(g, [...Array(10).fill(0).map(speech), ...Array(5).fill(0).map(silence)]);
  assert.deepEqual(commits, []);
  assert.equal(g.onChunk(silence(), CHUNK_MS), 'commit'); // 6th silence chunk = 600ms
});

test('continuous speech force-commits at 30s', () => {
  const g = new CommitGuard({});
  const commits = feed(g, Array(300).fill(0).map(speech)); // 30s speech
  assert.deepEqual(commits, [30000]);
});

test('flush commits leftover audio >= 100ms, drops less', () => {
  const g1 = new CommitGuard({});
  g1.onChunk(speech(), 150);
  assert.equal(g1.flush(), 'commit');
  const g2 = new CommitGuard({});
  g2.onChunk(new Int16Array(960).fill(1000), 40); // only 40ms buffered
  assert.equal(g2.flush(), null);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/commitGuard.test.mjs`
Expected: FAIL — `Cannot find module .../lib/commitGuard.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/commitGuard.mjs`:

```js
// Manual endpointing for gpt-realtime-whisper, emulating iago's SYSTEM-AUDIO
// path (native silence_suppression.rs: RMS threshold 30, 600ms hangover, no
// VAD — the right analog for meeting recordings), 30s force-commit ceiling,
// >=100ms-audio guard before any commit, final flush at end of audio.
// APPROXIMATION, not a port: production uses 20ms@16kHz frames, an adaptive
// noise-floor threshold, and suppresses silent frames toward the 30s ceiling
// (and its mic path adds a WebRTC-VAD gate). Documented in README + report.
// Pure logic: the caller appends audio and sends input_audio_buffer.commit
// whenever this returns 'commit'.

export class CommitGuard {
  constructor({
    silenceRmsThreshold = 30,
    hangoverMs = 600,
    forceCommitMs = 30000,
    minCommitMs = 100,
  } = {}) {
    this.silenceRmsThreshold = silenceRmsThreshold;
    this.hangoverMs = hangoverMs;
    this.forceCommitMs = forceCommitMs;
    this.minCommitMs = minCommitMs;
    this.bufferedMs = 0;
    this.silentMs = 0;
    this.speechSinceCommit = false;
  }

  onChunk(chunk, chunkMs) {
    this.bufferedMs += chunkMs;
    if (rms(chunk) < this.silenceRmsThreshold) {
      this.silentMs += chunkMs;
    } else {
      this.silentMs = 0;
      this.speechSinceCommit = true;
    }
    if (this.bufferedMs >= this.forceCommitMs) return this._commit();
    if (
      this.speechSinceCommit &&
      this.silentMs >= this.hangoverMs &&
      this.bufferedMs >= this.minCommitMs
    ) {
      return this._commit();
    }
    return null;
  }

  flush() {
    if (this.bufferedMs >= this.minCommitMs) return this._commit();
    return null;
  }

  _commit() {
    this.bufferedMs = 0;
    this.silentMs = 0;
    this.speechSinceCommit = false;
    return 'commit';
  }
}

function rms(chunk) {
  if (chunk.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  return Math.sqrt(sum / chunk.length);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/commitGuard.test.mjs`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/commitGuard.mjs tools/stt-eval/__tests__/commitGuard.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): commit-guard endpointing emulating iago manual commits

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 6: Audio extraction (ffmpeg) + paced streaming

**Files:**
- Create: `tools/stt-eval/lib/audio.mjs`
- Create: `tools/stt-eval/lib/pacer.mjs`
- Test: `tools/stt-eval/__tests__/pacer.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `extractClipPcm({mp3Path, offsetS, durationS, rate, cachePath}) -> Promise<Buffer>` — runs `ffmpeg -nostdin -v error -ss <offsetS> -t <durationS> -i <mp3Path> -ac 1 -ar <rate> -f s16le -acodec pcm_s16le <cachePath>` via `child_process.execFile` (array args — no shell quoting problems with `&`/spaces/en-dashes), then reads and returns the Buffer. If `cachePath` already exists and is non-empty, returns it without re-decoding. Throws with the ffmpeg stderr on failure.
  - `streamPcm(pcm: Buffer, {rate, pace = 1.0, chunkMs = 100, onChunk}) -> Promise<void>` — slices PCM16LE mono into `chunkMs` chunks (`rate * chunkMs / 1000 * 2` bytes) and awaits `onChunk(chunkBuffer, elapsedAudioMs)` for each, pacing wall-clock delivery at `chunkMs / pace` per chunk with drift correction (absolute schedule from start, not per-chunk sleeps).

- [ ] **Step 1: Write the failing pacer test**

Create `tools/stt-eval/__tests__/pacer.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { streamPcm } from '../lib/pacer.mjs';

test('delivers all bytes in order with audio-time stamps', async () => {
  const rate = 16000;
  const pcm = Buffer.alloc(rate * 0.5 * 2); // 500ms of audio
  const seen = [];
  await streamPcm(pcm, {
    rate, pace: 50, chunkMs: 100,
    onChunk: (chunk, elapsedMs) => seen.push([chunk.length, elapsedMs]),
  });
  assert.deepEqual(seen.map(([, t]) => t), [0, 100, 200, 300, 400]);
  assert.equal(seen.reduce((n, [len]) => n + len, 0), pcm.length);
});

test('pace factor speeds up wall-clock delivery', async () => {
  const rate = 16000;
  const pcm = Buffer.alloc(rate * 0.4 * 2); // 400ms of audio
  const t0 = Date.now();
  await streamPcm(pcm, { rate, pace: 8, chunkMs: 100, onChunk: () => {} });
  const wall = Date.now() - t0;
  assert.ok(wall < 300, `400ms audio at pace 8 should take ~50ms wall, took ${wall}ms`);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/pacer.test.mjs`
Expected: FAIL — `Cannot find module .../lib/pacer.mjs`

- [ ] **Step 3: Write pacer.mjs**

Create `tools/stt-eval/lib/pacer.mjs`:

```js
// Paced PCM streaming. pace 1.0 = real time (honest latency numbers);
// pace > 1 = faster than real time (latency numbers then flagged in the report).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function streamPcm(pcm, { rate, pace = 1.0, chunkMs = 100, onChunk }) {
  const bytesPerChunk = Math.round((rate * chunkMs) / 1000) * 2;
  const start = Date.now();
  let audioMs = 0;
  for (let off = 0; off < pcm.length; off += bytesPerChunk) {
    const target = start + audioMs / pace;
    const wait = target - Date.now();
    if (wait > 1) await sleep(wait);
    await onChunk(pcm.subarray(off, Math.min(off + bytesPerChunk, pcm.length)), audioMs);
    audioMs += chunkMs;
  }
}
```

- [ ] **Step 4: Write audio.mjs**

Create `tools/stt-eval/lib/audio.mjs`:

```js
// ffmpeg mp3 -> PCM16 mono extraction with a per-run cache.
// execFile with array args: corpus filenames contain '&', spaces, parens,
// and en-dashes — never build a shell string from them.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);

export async function extractClipPcm({ mp3Path, offsetS, durationS, rate, cachePath }) {
  if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
    return fs.readFileSync(cachePath);
  }
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  try {
    await execFileP('ffmpeg', [
      '-nostdin', '-v', 'error',
      '-ss', String(offsetS), '-t', String(durationS),
      '-i', mp3Path,
      '-ac', '1', '-ar', String(rate),
      '-f', 's16le', '-acodec', 'pcm_s16le',
      '-y', cachePath,
    ]);
  } catch (err) {
    throw new Error(`ffmpeg failed for clip at ${offsetS}s of ${path.basename(mp3Path)}: ${err.stderr || err.message}`);
  }
  return fs.readFileSync(cachePath);
}
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `node --test tools/stt-eval/__tests__/pacer.test.mjs`
Expected: PASS (2 tests)

- [ ] **Step 6: Live verification — decode a real clip (load-bearing, offsets + weird filenames)**

Run (note the quoting; pick any en-dash-named file if `ls` shows one):

```bash
ls "/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts" | head -20
node -e '
import("./tools/stt-eval/lib/audio.mjs").then(async ({ extractClipPcm }) => {
  const fs = await import("node:fs");
  const dir = "/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts";
  const mp3 = fs.readdirSync(dir).find((f) => f.endsWith(".mp3"));
  const pcm = await extractClipPcm({
    mp3Path: `${dir}/${mp3}`, offsetS: 700, durationS: 10, rate: 24000,
    cachePath: "/tmp/stt-eval-smoke.pcm",
  });
  console.log("bytes:", pcm.length, "expected:", 24000 * 10 * 2);
  if (pcm.length !== 24000 * 10 * 2) process.exit(1);
});'
rm -f /tmp/stt-eval-smoke.pcm
```

Expected: `bytes: 480000 expected: 480000`. Also verify the reference parser on a real file:

```bash
node -e '
import("./tools/stt-eval/lib/referenceParser.mjs").then(async ({ parseReference }) => {
  const fs = await import("node:fs");
  const dir = "/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts";
  const txt = fs.readdirSync(dir).find((f) => /Transcript.*\.txt$/.test(f));
  const segs = parseReference(fs.readFileSync(`${dir}/${txt}`, "utf8"));
  console.log("segments:", segs.length, "first offsets:", segs[0]?.startS, segs[0]?.endS);
  if (segs.length < 10) process.exit(1);
});'
```

Expected: `segments:` some large number (hundreds+), plausible first offsets. **Do not paste transcript text into logs or commit anything from `/tmp`.**

- [ ] **Step 7: Commit**

```bash
git add tools/stt-eval/lib/audio.mjs tools/stt-eval/lib/pacer.mjs tools/stt-eval/__tests__/pacer.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): ffmpeg clip extraction with cache and paced PCM streaming

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 7: OneCLI gateway client + secret scrubbing

**Files:**
- Create: `tools/stt-eval/lib/gateway.mjs`
- Test: `tools/stt-eval/__tests__/gateway.test.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `scrubSecrets(s: string) -> string` — two layers (pattern-only scrubbing was FALSIFIED by the 2026-07-27 scrub audit — 7/14 synthetic leak cases escaped): (1) exact-value replacement of every REGISTERED secret in raw, base64-`x:<v>` (the `Proxy-Authorization: Basic` form https-proxy-agent adds to every CONNECT), and URL-encoded forms — this is production's own approach (`OneCLIGatewayService.ts:124`); (2) patterns `Bearer <token>`, `sk-...`, `aoc_...`, and `Token <key>` (case-insensitive) → `[REDACTED]`. Every error message and log line that could contain headers/URLs MUST pass through this.
  - `registerSecret(value: string) -> void` — adds a secret value (and its base64/URL-encoded derivative forms) to the exact-value scrub registry. Called by `getGatewayWsOptions` (agent token — do NOT assume an `aoc_` prefix; only a code comment claims it) and `loadDeepgramKey` (key — real Deepgram keys are often bare hex that no pattern matches).
  - `getGatewayWsOptions() -> Promise<{agent, ca, headers}>` — fetches `http://127.0.0.1:10254/v1/agents` → picks `find(a => a.isDefault) ?? [0]` `.accessToken` (production pattern; live-verified: agents[0] is the sole default today) and `http://127.0.0.1:10254/v1/container-config` → `.caCertificate` (PEM); calls `registerSecret(token)` immediately; builds `new HttpsProxyAgent('http://x:<token>@127.0.0.1:10255', { ca })` **and additionally sets `proxyAgent.options.ca = ca` post-construction** (the constructor `{ca}` is inert — verified iago pattern); returns `{agent, ca, headers: {Authorization: 'Bearer placeholder-onecli'}}` (placeholder value live-verified: gateway key-injection ignores it). NEVER log or echo the container-config response — its `env.HTTPS_PROXY` embeds the real token in URL userinfo (live-verified). The localhost:10255 proxy is a verified-working local hardcode (production discovers/rewrites the advertised `host.docker.internal:10255`); the failure message covers it. If either fetch fails or fields are missing, throws `Error('OneCLI gateway unavailable at 127.0.0.1:10254 — start the gateway; the harness never falls back to env API keys')`. Never includes the token in any thrown message.
  - `loadDeepgramKey(envPath = '~/.iago-stt-eval-keys.env' expanded) -> string` — parses `KEY=value` lines, calls `registerSecret(key)`, returns `DEEPGRAM_API_KEY`; throws a clear message (without printing file contents) if missing. (Key file live-verified 2026-07-27: exists, 600 perms, key valid, nova-3 entitled.)

- [ ] **Step 1: Write the failing test (pure parts only — no network)**

Create `tools/stt-eval/__tests__/gateway.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubSecrets, parseEnvFile, registerSecret } from '../lib/gateway.mjs';

test('scrubs Bearer, sk-, aoc_, and Token secrets', () => {
  const s = scrubSecrets(
    'Authorization: Bearer aoc_AbC123.xyz then sk-proj-1234567890abc and Token dg_secret_key_123 and aoc_plain123'
  );
  assert.ok(!s.includes('aoc_AbC123'), s);
  assert.ok(!s.includes('sk-proj-1234567890abc'), s);
  assert.ok(!s.includes('dg_secret_key_123'), s);
  assert.ok(!s.includes('aoc_plain123'), s);
  assert.ok(s.includes('[REDACTED]'), s);
});

test('scrub leaves normal text alone', () => {
  assert.equal(scrubSecrets('WER 0.12 on clip s01c01'), 'WER 0.12 on clip s01c01');
});

test('scrub is case-insensitive for header keywords', () => {
  // 'token <key>' (lowercase) leaked in the 2026-07-27 scrub audit
  const s = scrubSecrets('authorization: token dg_lowercase_key_1');
  assert.ok(!s.includes('dg_lowercase_key_1'), s);
});

test('registered secrets scrubbed in bare, base64-userinfo, and URL-encoded forms', () => {
  // Do NOT assume a token prefix (only a code comment claims aoc_) —
  // exact-value scrubbing is the backstop for prefixless secrets.
  const tok = 'Zz9.weird-TOKEN_value~123';
  registerSecret(tok);
  assert.ok(!scrubSecrets(`connect failed http://x:${tok}@127.0.0.1:10255`).includes(tok));
  // https-proxy-agent adds Proxy-Authorization: Basic b64('x:'+token) on EVERY CONNECT
  const b64 = Buffer.from(`x:${tok}`).toString('base64');
  assert.ok(!scrubSecrets(`Proxy-Authorization: Basic ${b64}`).includes(b64));
  const enc = encodeURIComponent(tok);
  assert.ok(!scrubSecrets(`url http://x:${enc}@host failed`).includes(enc));
});

test('parseEnvFile extracts DEEPGRAM_API_KEY', () => {
  const env = parseEnvFile('# comment\nDEEPGRAM_API_KEY=abc123\nOTHER=x\n');
  assert.equal(env.DEEPGRAM_API_KEY, 'abc123');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/gateway.test.mjs`
Expected: FAIL — `Cannot find module .../lib/gateway.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/gateway.mjs`:

```js
// OneCLI gateway auth for OpenAI realtime WS + key loading for Deepgram.
// HARD RULES: no env-key fallback for OpenAI; never log/throw the aoc_ token
// or any API key — everything user-visible goes through scrubSecrets().

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';

const GATEWAY_HTTP = 'http://127.0.0.1:10254';
const GATEWAY_PROXY = 'http://127.0.0.1:10255';

const SCRUB_PATTERNS = [
  /Bearer\s+[A-Za-z0-9_\-.]+/gi, // matches iago's scrubbing
  /sk-[A-Za-z0-9_\-]{10,}/gi,    // matches iago's scrubbing
  /aoc_[A-Za-z0-9_\-.]+/g,       // gateway agent tokens
  /Token\s+[A-Za-z0-9_\-.]+/gi,  // Deepgram auth header (/i: 'token' leaked in audit)
];

// Exact-value registry. Pattern-only scrubbing was FALSIFIED by audit
// (2026-07-27): prefixless tokens, Proxy-Authorization: Basic b64('x:'+token)
// (added by https-proxy-agent on every CONNECT), bare hex Deepgram keys, and
// %-encoded userinfo all escaped the regexes. Production takes the same
// belt-and-braces approach (OneCLIGatewayService.ts:124 exact-value replace).
// Every secret VALUE the harness holds is registered the moment it is read.
const REGISTERED = new Set();

export function registerSecret(value) {
  if (typeof value !== 'string' || value.length < 8) return;
  REGISTERED.add(value);
  REGISTERED.add(Buffer.from(`x:${value}`).toString('base64')); // proxy Basic form
  REGISTERED.add(encodeURIComponent(value));                    // URL-userinfo form
}

export function scrubSecrets(s) {
  let out = String(s);
  for (const v of REGISTERED) out = out.split(v).join('[REDACTED]');
  for (const re of SCRUB_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

export function parseEnvFile(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

export function loadDeepgramKey(envPath = path.join(os.homedir(), '.iago-stt-eval-keys.env')) {
  let text;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    throw new Error(`Deepgram key file not found at ${envPath} (expected DEEPGRAM_API_KEY=...)`);
  }
  const key = parseEnvFile(text).DEEPGRAM_API_KEY;
  if (!key) throw new Error(`DEEPGRAM_API_KEY missing from ${envPath}`);
  registerSecret(key); // real Deepgram keys are often bare hex — no pattern matches them
  return key;
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

export async function getGatewayWsOptions() {
  let token, ca;
  try {
    const agents = await fetchJson(`${GATEWAY_HTTP}/v1/agents`);
    token = (agents?.find?.((a) => a.isDefault) ?? agents?.[0])?.accessToken;
    // NEVER log/echo the container-config response: its env.HTTPS_PROXY embeds
    // the real token in URL userinfo (live-verified 2026-07-27).
    const cfg = await fetchJson(`${GATEWAY_HTTP}/v1/container-config`);
    ca = cfg?.caCertificate;
  } catch {
    token = null;
  }
  if (!token || !ca) {
    throw new Error(
      'OneCLI gateway unavailable at 127.0.0.1:10254 — start the gateway; ' +
      'the harness never falls back to env API keys'
    );
  }
  registerSecret(token); // before the token touches any URL/agent/error path
  const agent = new HttpsProxyAgent(`http://x:${token}@127.0.0.1:10255`, { ca });
  agent.options.ca = ca; // constructor {ca} is inert — must set post-construction (iago pattern)
  return { agent, ca, headers: { Authorization: 'Bearer placeholder-onecli' } };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/gateway.test.mjs`
Expected: PASS (5 tests)

- [ ] **Step 5: Live verification — gateway reachable, Deepgram key present**

```bash
node -e '
import("./tools/stt-eval/lib/gateway.mjs").then(async (g) => {
  const opts = await g.getGatewayWsOptions();
  console.log("gateway OK, ca bytes:", opts.ca.length, "auth header set:", !!opts.headers.Authorization);
  const key = g.loadDeepgramKey();
  console.log("deepgram key loaded, length:", key.length);
});'
```

Expected: `gateway OK, ca bytes: <n> auth header set: true` and `deepgram key loaded, length: <n>`. **No token/key value printed.**

- [ ] **Step 6: Commit**

```bash
git add tools/stt-eval/lib/gateway.mjs tools/stt-eval/__tests__/gateway.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): OneCLI gateway WS auth and secret scrubbing

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 8: OpenAI realtime provider (gpt-realtime-whisper + gpt-4o-transcribe)

**Files:**
- Create: `tools/stt-eval/providers/openaiRealtime.mjs`

**Interfaces:**
- Consumes: `streamPcm` (Task 6), `CommitGuard` (Task 5), `getGatewayWsOptions`, `scrubSecrets` (Task 7).
- Produces: `createOpenAiRealtimeProvider({model, mode}) -> {name, rate: 24000, run(clip)}` where `mode` is `'manual'` (gpt-realtime-whisper) or `'server_vad'` (gpt-4o-transcribe), and:
  - `run({pcm: Buffer, pace: number}) -> Promise<ProviderResult>`
  - **`ProviderResult`** (the shared shape ALL providers return; Tasks 9–12 rely on it):
    ```
    {
      provider: string,          // e.g. 'gpt-realtime-whisper'
      transcript: string,        // finals joined by ' '
      interims: [{tMs, text}],   // tMs relative to first audio chunk sent
      finals: [{tMs, text}],
      audioEndMs: number,        // when the last chunk was handed to the socket
      commitPairs: [{commitMs, completedMs}], // manual mode only, else []
      usage: object|null,        // raw usage from completed events if present
      error: string|null         // scrubbed; non-null means this provider failed this clip
    }
    ```
  No unit tests (network I/O); a live micro-pilot happens in Task 12 verification.

- [ ] **Step 1: Write the implementation**

Create `tools/stt-eval/providers/openaiRealtime.mjs`:

```js
// OpenAI realtime transcription over WS via the OneCLI gateway.
// Session shape mirrors iago (electron/audio/OpenAIStreamingSTT.ts):
//  - gpt-realtime-whisper: NO turn_detection, delay:'low', manual commit
//    endpointing emulated via CommitGuard (system-audio path: RMS 30 silence,
//    600ms hangover, 30s force ceiling, >=100ms guard, final flush).
//  - gpt-4o-transcribe: server_vad {threshold:0.5, prefix_padding_ms:300,
//    silence_duration_ms:1000} (iago's pre-flip default), plus 2s of trailing
//    silence appended at end of clip so server VAD can finalize the last turn
//    (parity with manual mode's flush-commit and Deepgram's CloseStream).

import WebSocket from 'ws';
import { streamPcm } from '../lib/pacer.mjs';
import { CommitGuard } from '../lib/commitGuard.mjs';
import { getGatewayWsOptions, scrubSecrets } from '../lib/gateway.mjs';

const URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const RATE = 24000;
const DRAIN_QUIET_MS = 7000;   // server_vad: done when quiet this long after audio end
const DRAIN_MAX_MS = 30000;    // absolute post-audio wait cap

export function createOpenAiRealtimeProvider({ model, mode }) {
  return {
    name: model,
    rate: RATE,
    async run({ pcm, pace }) {
      const result = {
        provider: model, transcript: '', interims: [], finals: [],
        audioEndMs: 0, commitPairs: [], usage: null, error: null,
      };
      let ws;
      try {
        const gw = await getGatewayWsOptions();
        ws = new WebSocket(URL, {
          agent: gw.agent, ca: gw.ca, headers: gw.headers,
          handshakeTimeout: 15000,
        });
        await once(ws, 'open', 20000, 'WS open');
        // Persistent handler: a post-open 'error' with no listener becomes an
        // uncaughtException that bypasses scrubbing (scrub-audit finding).
        ws.on('error', (e) => {
          if (!result.error) result.error = scrubSecrets(e?.message ?? String(e));
        });

        const sessionUpdate = {
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: RATE },
                transcription:
                  mode === 'manual'
                    ? { model, language: 'en', delay: 'low' }
                    : { model, language: 'en' },
                noise_reduction: { type: 'near_field' },
                ...(mode === 'server_vad'
                  ? {
                      turn_detection: {
                        type: 'server_vad', threshold: 0.5,
                        prefix_padding_ms: 300, silence_duration_ms: 1000,
                      },
                    }
                  : {}),
              },
            },
          },
        };
        // manual mode: turn_detection omitted entirely (matches iago).
        ws.send(JSON.stringify(sessionUpdate));

        const t0 = Date.now();
        const now = () => Date.now() - t0;
        const pendingCommits = [];
        let lastEventAt = Date.now();

        ws.on('message', (data) => {
          lastEventAt = Date.now();
          let msg;
          try { msg = JSON.parse(data.toString()); } catch { return; }
          if (msg.type === 'conversation.item.input_audio_transcription.delta') {
            result.interims.push({ tMs: now(), text: msg.delta ?? '' });
          } else if (msg.type === 'conversation.item.input_audio_transcription.completed') {
            result.finals.push({ tMs: now(), text: msg.transcript ?? '' });
            if (msg.usage) {
              result.usage = accumulateUsage(result.usage, msg.usage);
            }
            const pending = pendingCommits.shift();
            if (pending !== undefined) {
              result.commitPairs.push({ commitMs: pending, completedMs: now() });
            }
          } else if (msg.type === 'error') {
            result.error = scrubSecrets(JSON.stringify(msg.error ?? msg));
          }
        });

        const guard = mode === 'manual' ? new CommitGuard({}) : null;
        await streamPcm(pcm, {
          rate: RATE, pace, chunkMs: 100,
          onChunk: (chunk, elapsedMs) => {
            ws.send(JSON.stringify({
              type: 'input_audio_buffer.append',
              audio: chunk.toString('base64'),
            }));
            result.audioEndMs = elapsedMs + 100;
            if (guard) {
              const int16 = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.length / 2);
              if (guard.onChunk(int16, 100) === 'commit') {
                ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
                pendingCommits.push(now());
              }
            }
          },
        });
        if (guard && guard.flush() === 'commit') {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          pendingCommits.push(now());
        }
        if (mode === 'server_vad') {
          // End-of-clip finalization: server VAD only closes a turn after
          // silence_duration_ms of APPENDED audio. Without trailing silence the
          // buffered tail after the last VAD boundary is never transcribed —
          // a systematic tail-truncation bias against gpt-4o-transcribe vs
          // manual mode (final guard.flush() commit) and Deepgram (CloseStream).
          // Pad 2000ms of silence (> silence_duration_ms 1000 + prefix 300),
          // paced like real audio. Do NOT touch result.audioEndMs or the guard:
          // the padding is not clip audio.
          const silenceTail = Buffer.alloc(RATE * 2 * 2); // 2s of PCM16 zeros
          await streamPcm(silenceTail, {
            rate: RATE, pace, chunkMs: 100,
            onChunk: (chunk) => {
              ws.send(JSON.stringify({
                type: 'input_audio_buffer.append',
                audio: chunk.toString('base64'),
              }));
            },
          });
        }

        // Drain: manual -> until all commits completed; vad -> until quiet.
        const drainStart = Date.now();
        while (Date.now() - drainStart < DRAIN_MAX_MS) {
          const done = mode === 'manual'
            ? pendingCommits.length === 0
            : Date.now() - lastEventAt >= DRAIN_QUIET_MS && result.finals.length > 0;
          if (done || result.error) break;
          await sleep(250);
        }
        result.transcript = result.finals.map((f) => f.text).join(' ').trim();
        if (!result.error && result.finals.length === 0) {
          result.error = 'no finals received before drain timeout';
        }
      } catch (err) {
        result.error = scrubSecrets(err?.message ?? String(err));
      } finally {
        try { ws?.close(); } catch { /* ignore */ }
      }
      return result;
    },
  };
}

function accumulateUsage(acc, usage) {
  if (!acc) return { ...usage };
  const out = { ...acc };
  for (const k of ['seconds', 'input_tokens', 'output_tokens', 'total_tokens']) {
    if (typeof usage[k] === 'number') out[k] = (out[k] ?? 0) + usage[k];
  }
  if (usage.type && !out.type) out.type = usage.type;
  return out;
}

function once(emitter, event, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${label}`)), timeoutMs);
    emitter.once(event, (v) => { clearTimeout(t); resolve(v); });
    emitter.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
```

- [ ] **Step 2: Syntax check (no network run yet)**

Run: `node --check tools/stt-eval/providers/openaiRealtime.mjs && node -e 'import("./tools/stt-eval/providers/openaiRealtime.mjs").then(m => console.log(typeof m.createOpenAiRealtimeProvider))'`
Expected: `function`

- [ ] **Step 3: Commit**

```bash
git add tools/stt-eval/providers/openaiRealtime.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): OpenAI realtime provider for gpt-realtime-whisper and gpt-4o-transcribe

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 9: Deepgram nova-3 provider

**Files:**
- Create: `tools/stt-eval/providers/deepgram.mjs`

**Interfaces:**
- Consumes: `streamPcm` (Task 6), `loadDeepgramKey`, `scrubSecrets` (Task 7).
- Produces: `createDeepgramProvider() -> {name: 'deepgram-nova-3', rate: 16000, run(clip)}` returning the same **`ProviderResult`** shape defined in Task 8 (with `commitPairs: []`, `usage` from Deepgram's final `Metadata` message `{duration}` if present).
- Query params mirror iago's `DeepgramStreamingSTT.ts` transcription-relevant set: `model=nova-3, language=en, smart_format=true, interim_results=true, encoding=linear16, sample_rate=16000, channels=1, endpointing=300, utterance_end_ms=1000`. Auth header `Authorization: Token <key>`. KeepAlive JSON every 8s (nova-3, 3-min clips). `CloseStream` at end of audio.

- [ ] **Step 1: Write the implementation**

Create `tools/stt-eval/providers/deepgram.mjs`:

```js
// Deepgram nova-3 streaming via raw ws (no SDK — standalone tooling).
// Wire contract verified 2026-07-27 against @deepgram/sdk source, production
// DeepgramStreamingSTT.ts, docs, and a live no-audio handshake.
// Query params mirror iago's DeepgramStreamingSTT transcription-relevant set.
// Known provider quirk (repo incident ae7720a): finals can occasionally shrink
// on finalization — interims are kept in results.json so shrinkage is
// inspectable after a run.

import WebSocket from 'ws';
import { streamPcm } from '../lib/pacer.mjs';
import { loadDeepgramKey, scrubSecrets } from '../lib/gateway.mjs';

const RATE = 16000;
const KEEPALIVE_MS = 8000;
const DRAIN_MAX_MS = 20000;

const QUERY = new URLSearchParams({
  model: 'nova-3',
  language: 'en',
  smart_format: 'true',
  interim_results: 'true',
  encoding: 'linear16',
  sample_rate: String(RATE),
  channels: '1',
  endpointing: '300',
  utterance_end_ms: '1000',
});

export function createDeepgramProvider() {
  return {
    name: 'deepgram-nova-3',
    rate: RATE,
    async run({ pcm, pace }) {
      const result = {
        provider: 'deepgram-nova-3', transcript: '', interims: [], finals: [],
        audioEndMs: 0, commitPairs: [], usage: null, error: null,
      };
      let ws, keepalive;
      try {
        const key = loadDeepgramKey();
        ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${QUERY}`, {
          headers: { Authorization: `Token ${key}` },
          handshakeTimeout: 15000,
        });
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout waiting for WS open')), 20000);
          ws.once('open', () => { clearTimeout(t); resolve(); });
          ws.once('error', (e) => { clearTimeout(t); reject(e); });
        });
        // Persistent handler: a post-open 'error' with no listener becomes an
        // uncaughtException that bypasses scrubbing (scrub-audit finding).
        ws.on('error', (e) => {
          if (!result.error) result.error = scrubSecrets(e?.message ?? String(e));
        });
        keepalive = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
        }, KEEPALIVE_MS);

        const t0 = Date.now();
        const now = () => Date.now() - t0;
        let sawMetadata = false;

        ws.on('message', (data) => {
          let msg;
          try { msg = JSON.parse(data.toString()); } catch { return; }
          if (msg.type === 'Results') {
            const text = msg.channel?.alternatives?.[0]?.transcript ?? '';
            if (text === '') return;
            if (msg.is_final) {
              result.finals.push({ tMs: now(), text });
              // NOTE: speech_final/from_finalize finals fire at every pause
              // mid-stream (endpointing=300) and MUST NOT end the drain — that
              // would truncate tail finals. from_finalize is also documented
              // as not guaranteed; never depend on it.
            } else {
              result.interims.push({ tMs: now(), text });
            }
          } else if (msg.type === 'Metadata') {
            result.usage = { durationS: msg.duration ?? null };
            // Documented contract: CloseStream -> flush remaining Results ->
            // Metadata -> terminate. Metadata (and ONLY Metadata) = drain done.
            sawMetadata = true;
          }
        });

        await streamPcm(pcm, {
          rate: RATE, pace, chunkMs: 100,
          onChunk: (chunk, elapsedMs) => {
            ws.send(chunk);
            result.audioEndMs = elapsedMs + 100;
          },
        });
        ws.send(JSON.stringify({ type: 'CloseStream' }));

        const drainStart = Date.now();
        while (Date.now() - drainStart < DRAIN_MAX_MS && !sawMetadata) {
          await sleep(250);
        }
        result.transcript = result.finals.map((f) => f.text).join(' ').trim();
        if (result.finals.length === 0) {
          result.error = 'no finals received before drain timeout';
        }
      } catch (err) {
        result.error = scrubSecrets(err?.message ?? String(err));
      } finally {
        clearInterval(keepalive);
        try { ws?.close(); } catch { /* ignore */ }
      }
      return result;
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
```

- [ ] **Step 2: Syntax check**

Run: `node --check tools/stt-eval/providers/deepgram.mjs && node -e 'import("./tools/stt-eval/providers/deepgram.mjs").then(m => console.log(typeof m.createDeepgramProvider))'`
Expected: `function`

- [ ] **Step 3: Commit**

```bash
git add tools/stt-eval/providers/deepgram.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): Deepgram nova-3 streaming provider

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 10: Metrics + cost

**Files:**
- Create: `tools/stt-eval/lib/metrics.mjs`
- Test: `tools/stt-eval/__tests__/metrics.test.mjs`

**Interfaces:**
- Consumes: `wordErrorRate` (Task 3); the `ProviderResult` shape (Task 8).
- Produces:
  - `estimateCost({provider, usage, clipSeconds}) -> {usd: number, isEstimate: boolean, basis: string}`:
    - `gpt-realtime-whisper`: if `usage?.type === 'duration'` and `usage.seconds` → `usd = usage.seconds / 60 * 0.017`, `isEstimate: false`, basis `'usage.seconds x $0.017/min'`; else duration estimate `clipSeconds / 60 * 0.017`, `isEstimate: true`.
    - `gpt-4o-transcribe`: if token usage reported (`usage.input_tokens` numeric) → record tokens in `basis` but still price by audio duration `clipSeconds / 60 * 0.006` with `isEstimate: true` (token prices vary; the report labels all estimates); else same duration estimate.
    - `deepgram-nova-3`: `((usage?.durationS ?? clipSeconds) / 60) * 0.0077`, `isEstimate: true`, basis `'audio-duration x $0.0077/min (list)'`.
  - `computeClipMetrics({providerResult, referenceText, clipSeconds}) -> {wer, werDetail, ttfiMs, finalizationLagMs, meanCommitToCompletedMs, finalsCount, interimsCount, cost, error}` — `ttfiMs` = first interim (or first final if no interims) `tMs`; `finalizationLagMs` = last final `tMs - audioEndMs`; `meanCommitToCompletedMs` = mean over `commitPairs` (null if none); all metric fields null when `providerResult.error` is set and there are no finals.
  - `aggregateMetrics(clipMetricsList) -> {meanWer, meanTtfiMs, meanFinalizationLagMs, meanCommitToCompletedMs, totalCostUsd, clipCount, errorCount}` — means over non-null values; `errorCount` = clips with `error`.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/metrics.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost, computeClipMetrics, aggregateMetrics } from '../lib/metrics.mjs';

test('cost: gpt-realtime-whisper from usage.seconds is not an estimate', () => {
  const c = estimateCost({
    provider: 'gpt-realtime-whisper', usage: { type: 'duration', seconds: 120 }, clipSeconds: 180,
  });
  assert.ok(Math.abs(c.usd - (120 / 60) * 0.017) < 1e-9);
  assert.equal(c.isEstimate, false);
});

test('cost: duration fallbacks are labeled estimates', () => {
  const w = estimateCost({ provider: 'gpt-realtime-whisper', usage: null, clipSeconds: 60 });
  assert.equal(w.isEstimate, true);
  assert.ok(Math.abs(w.usd - 0.017) < 1e-9);
  const t = estimateCost({ provider: 'gpt-4o-transcribe', usage: null, clipSeconds: 60 });
  assert.ok(Math.abs(t.usd - 0.006) < 1e-9);
  assert.equal(t.isEstimate, true);
  const d = estimateCost({ provider: 'deepgram-nova-3', usage: { durationS: 60 }, clipSeconds: 180 });
  assert.ok(Math.abs(d.usd - 0.0077) < 1e-9);
  assert.equal(d.isEstimate, true);
});

const okResult = {
  provider: 'deepgram-nova-3',
  transcript: 'the cat sat on the mat',
  interims: [{ tMs: 800, text: 'the' }],
  finals: [{ tMs: 5000, text: 'the cat sat' }, { tMs: 61000, text: 'on the mat' }],
  audioEndMs: 60000,
  commitPairs: [{ commitMs: 30000, completedMs: 30400 }, { commitMs: 59000, completedMs: 59600 }],
  usage: null, error: null,
};

test('clip metrics: ttfi, finalization lag, commit pairs, counts, wer', () => {
  const m = computeClipMetrics({
    providerResult: okResult,
    referenceText: 'the cat sat on the mat',
    clipSeconds: 60,
  });
  assert.equal(m.ttfiMs, 800);
  assert.equal(m.finalizationLagMs, 1000); // 61000 - 60000
  assert.equal(m.meanCommitToCompletedMs, 500); // (400 + 600) / 2
  assert.equal(m.finalsCount, 2);
  assert.equal(m.interimsCount, 1);
  assert.equal(m.wer, 0);
  assert.equal(m.error, null);
});

test('errored clip yields null metrics and the error', () => {
  const m = computeClipMetrics({
    providerResult: { ...okResult, finals: [], transcript: '', error: 'boom' },
    referenceText: 'x', clipSeconds: 60,
  });
  assert.equal(m.wer, null);
  assert.equal(m.error, 'boom');
});

test('aggregation averages non-null and counts errors', () => {
  const a = aggregateMetrics([
    { wer: 0.1, ttfiMs: 500, finalizationLagMs: 1000, meanCommitToCompletedMs: null,
      cost: { usd: 0.01 }, error: null },
    { wer: 0.3, ttfiMs: 700, finalizationLagMs: 2000, meanCommitToCompletedMs: 400,
      cost: { usd: 0.02 }, error: null },
    { wer: null, ttfiMs: null, finalizationLagMs: null, meanCommitToCompletedMs: null,
      cost: { usd: 0 }, error: 'boom' },
  ]);
  assert.ok(Math.abs(a.meanWer - 0.2) < 1e-9);
  assert.equal(a.meanTtfiMs, 600);
  assert.equal(a.meanCommitToCompletedMs, 400);
  assert.ok(Math.abs(a.totalCostUsd - 0.03) < 1e-9);
  assert.equal(a.clipCount, 3);
  assert.equal(a.errorCount, 1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/metrics.test.mjs`
Expected: FAIL — `Cannot find module .../lib/metrics.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/metrics.mjs`:

```js
// Per-clip metrics and aggregation. Cost numbers are labeled estimates unless
// derived from provider-reported usage (only gpt-realtime-whisper usage.seconds).
// Prices verified against official vendor pricing pages 2026-07-27:
//   gpt-realtime-whisper $0.017/min (verbatim); gpt-4o-transcribe $0.006/min
//   (OpenAI's own estimate over token billing); deepgram nova-3 $0.0077/min
//   Monolingual streaming LIST price (a live promo was $0.0048/min — list vs
//   effective pricing is a README/report caveat: promos can flip the ranking).

import { wordErrorRate } from './wer.mjs';

const PRICE_PER_MIN = {
  'gpt-realtime-whisper': 0.017,
  'gpt-4o-transcribe': 0.006,
  'deepgram-nova-3': 0.0077, // nova-3 Monolingual streaming, list
};

export function estimateCost({ provider, usage, clipSeconds }) {
  if (provider === 'gpt-realtime-whisper' && usage?.type === 'duration' && typeof usage.seconds === 'number') {
    return {
      usd: (usage.seconds / 60) * PRICE_PER_MIN[provider],
      isEstimate: false,
      basis: 'usage.seconds x $0.017/min',
    };
  }
  if (provider === 'deepgram-nova-3') {
    const s = typeof usage?.durationS === 'number' ? usage.durationS : clipSeconds;
    return { usd: (s / 60) * PRICE_PER_MIN[provider], isEstimate: true, basis: 'audio-duration x $0.0077/min (list)' };
  }
  const tokenNote =
    provider === 'gpt-4o-transcribe' && typeof usage?.input_tokens === 'number'
      ? ` (usage tokens reported: in=${usage.input_tokens}, out=${usage.output_tokens ?? 0})`
      : '';
  return {
    usd: (clipSeconds / 60) * (PRICE_PER_MIN[provider] ?? 0),
    isEstimate: true,
    basis: `audio-duration x $${PRICE_PER_MIN[provider] ?? 0}/min${tokenNote}`,
  };
}

export function computeClipMetrics({ providerResult: r, referenceText, clipSeconds }) {
  const cost = estimateCost({ provider: r.provider, usage: r.usage, clipSeconds });
  if (r.error && r.finals.length === 0) {
    return {
      wer: null, werDetail: null, ttfiMs: null, finalizationLagMs: null,
      meanCommitToCompletedMs: null, finalsCount: 0, interimsCount: r.interims.length,
      cost, error: r.error,
    };
  }
  const werDetail = wordErrorRate(referenceText, r.transcript);
  const firstEvent = r.interims[0]?.tMs ?? r.finals[0]?.tMs ?? null;
  const lastFinal = r.finals.length > 0 ? r.finals[r.finals.length - 1].tMs : null;
  const pairs = r.commitPairs ?? [];
  return {
    wer: werDetail.wer,
    werDetail,
    ttfiMs: firstEvent,
    finalizationLagMs: lastFinal !== null ? lastFinal - r.audioEndMs : null,
    meanCommitToCompletedMs:
      pairs.length > 0
        ? pairs.reduce((n, p) => n + (p.completedMs - p.commitMs), 0) / pairs.length
        : null,
    finalsCount: r.finals.length,
    interimsCount: r.interims.length,
    cost,
    error: r.error,
  };
}

export function aggregateMetrics(list) {
  const mean = (key) => {
    const vals = list.map((m) => m[key]).filter((v) => typeof v === 'number');
    return vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  return {
    meanWer: mean('wer'),
    meanTtfiMs: mean('ttfiMs'),
    meanFinalizationLagMs: mean('finalizationLagMs'),
    meanCommitToCompletedMs: mean('meanCommitToCompletedMs'),
    totalCostUsd: list.reduce((n, m) => n + (m.cost?.usd ?? 0), 0),
    clipCount: list.length,
    errorCount: list.filter((m) => m.error).length,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/metrics.test.mjs`
Expected: PASS (5 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/metrics.mjs tools/stt-eval/__tests__/metrics.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): per-clip metrics, aggregation, and labeled cost estimates

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 11: Results + report writer

**Files:**
- Create: `tools/stt-eval/lib/report.mjs`
- Test: `tools/stt-eval/__tests__/report.test.mjs`

**Interfaces:**
- Consumes: metric shapes from Task 10.
- Produces:
  - `renderReportMd(results) -> string` and `renderConsoleSummary(results) -> string`, where `results` is:
    ```
    {
      runId, createdAt, args: {sessions, clipsPerSession, clipSeconds, seed, pace},
      manifest,                       // Task 4 manifest
      clips: [{clipId, session, offsetS, durationS, reference,   // full text — results.json only
               providers: {<name>: {result: ProviderResult, metrics: ClipMetrics}}}],
      aggregate: {<name>: AggregateMetrics}
    }
    ```
  - `writeRunOutputs(runDir, results) -> {resultsPath, reportPath}` — writes `results.json` (full detail incl. transcripts, local inspection only) and `report.md`.
  - `report.md` MUST contain: run parameters; a per-clip table (`clip | provider | WER | TTFI ms | final lag ms | finals | interims | cost`); an aggregate table; and a **Caveats** section stating (1) the reference transcripts are Google-Meet machine ASR — comparative reference, not absolute ground truth; (2) if `pace != 1.0`, latency numbers are not representative of real time; (3) single-run variance — results are indicative, not statistically robust; (4) which cost figures are estimates.
  - `renderConsoleSummary` prints ONLY the aggregate table + errors + run dir — no transcript content.

- [ ] **Step 1: Write the failing test**

Create `tools/stt-eval/__tests__/report.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReportMd, renderConsoleSummary } from '../lib/report.mjs';

const fixture = {
  runId: '20260727-120000', createdAt: '2026-07-27T12:00:00Z',
  args: { sessions: 1, clipsPerSession: 1, clipSeconds: 60, seed: 42, pace: 2 },
  manifest: { seed: 42, sessions: [] },
  clips: [{
    clipId: 's01c01', session: 'x.mp3', offsetS: 700, durationS: 60,
    reference: 'SECRET TRANSCRIPT TEXT',
    providers: {
      'gpt-realtime-whisper': {
        result: { provider: 'gpt-realtime-whisper', transcript: 'SECRET', error: null },
        metrics: {
          wer: 0.12, ttfiMs: 640, finalizationLagMs: 900, meanCommitToCompletedMs: 450,
          finalsCount: 4, interimsCount: 22,
          cost: { usd: 0.017, isEstimate: false, basis: 'usage.seconds x $0.017/min' },
          error: null,
        },
      },
      'deepgram-nova-3': {
        result: { provider: 'deepgram-nova-3', transcript: '', error: 'boom' },
        metrics: {
          wer: null, ttfiMs: null, finalizationLagMs: null, meanCommitToCompletedMs: null,
          finalsCount: 0, interimsCount: 0,
          cost: { usd: 0.0077, isEstimate: true, basis: 'audio-duration' }, error: 'boom',
        },
      },
    },
  }],
  aggregate: {
    'gpt-realtime-whisper': {
      meanWer: 0.12, meanTtfiMs: 640, meanFinalizationLagMs: 900,
      meanCommitToCompletedMs: 450, totalCostUsd: 0.017, clipCount: 1, errorCount: 0,
    },
    'deepgram-nova-3': {
      meanWer: null, meanTtfiMs: null, meanFinalizationLagMs: null,
      meanCommitToCompletedMs: null, totalCostUsd: 0.0077, clipCount: 1, errorCount: 1,
    },
  },
};

test('report.md has tables, caveats, pace flag, and error rows', () => {
  const md = renderReportMd(fixture);
  assert.match(md, /\| clip \| provider \| WER/);
  assert.match(md, /gpt-realtime-whisper/);
  assert.match(md, /## Caveats/);
  assert.match(md, /machine ASR/i);          // comparative-reference bias
  assert.match(md, /pace/i);                 // pace-factor caveat (pace=2 here)
  assert.match(md, /single.run/i);           // variance caveat
  assert.match(md, /estimate/i);             // cost estimate labeling
  assert.match(md, /boom/);                  // per-provider error recorded
});

test('console summary contains aggregates but no transcript content', () => {
  const s = renderConsoleSummary(fixture);
  assert.match(s, /gpt-realtime-whisper/);
  assert.match(s, /0\.12/);
  assert.ok(!s.includes('SECRET'), 'console output must not contain transcript text');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test tools/stt-eval/__tests__/report.test.mjs`
Expected: FAIL — `Cannot find module .../lib/report.mjs`

- [ ] **Step 3: Write the implementation**

Create `tools/stt-eval/lib/report.mjs`:

```js
// results.json (full detail, local inspection only) + report.md + console summary.
// Console output never includes transcript content.

import fs from 'node:fs';
import path from 'node:path';

const fmt = (v, digits = 3) =>
  typeof v === 'number' ? v.toFixed(digits) : '—';
const fmtMs = (v) => (typeof v === 'number' ? String(Math.round(v)) : '—');

export function renderReportMd(results) {
  const lines = [];
  lines.push(`# STT Eval Report — run ${results.runId}`);
  lines.push('');
  const a = results.args;
  lines.push(`Parameters: sessions=${a.sessions} clips/session=${a.clipsPerSession} ` +
    `clip=${a.clipSeconds}s seed=${a.seed} pace=${a.pace}`);
  lines.push('');
  lines.push('## Per-clip results');
  lines.push('');
  lines.push('| clip | provider | WER | TTFI ms | final lag ms | commit→done ms | finals | interims | cost USD | error |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const clip of results.clips) {
    for (const [name, { metrics: m }] of Object.entries(clip.providers)) {
      lines.push(
        `| ${clip.clipId} | ${name} | ${fmt(m.wer)} | ${fmtMs(m.ttfiMs)} | ` +
        `${fmtMs(m.finalizationLagMs)} | ${fmtMs(m.meanCommitToCompletedMs)} | ` +
        `${m.finalsCount} | ${m.interimsCount} | ` +
        `${fmt(m.cost?.usd, 4)}${m.cost?.isEstimate ? ' (est.)' : ''} | ${m.error ?? ''} |`
      );
    }
  }
  lines.push('');
  lines.push('## Aggregate');
  lines.push('');
  lines.push('| provider | mean WER | mean TTFI ms | mean final lag ms | mean commit→done ms | total cost USD | clips | errors |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const [name, g] of Object.entries(results.aggregate)) {
    lines.push(
      `| ${name} | ${fmt(g.meanWer)} | ${fmtMs(g.meanTtfiMs)} | ${fmtMs(g.meanFinalizationLagMs)} | ` +
      `${fmtMs(g.meanCommitToCompletedMs)} | ${fmt(g.totalCostUsd, 4)} | ${g.clipCount} | ${g.errorCount} |`
    );
  }
  lines.push('');
  lines.push('## Caveats');
  lines.push('');
  lines.push('- **Comparative reference, not ground truth:** the reference transcripts are ' +
    'Google-Meet-generated machine ASR. WER here compares candidates against another ' +
    "ASR system's output — the bias is the same for all candidates, so relative " +
    'comparison is meaningful, absolute WER is not.');
  if (results.args.pace !== 1.0) {
    lines.push(`- **Pace factor ${results.args.pace}x:** audio was streamed faster than ` +
      'real time; TTFI and finalization-lag numbers are NOT representative of real-time use.');
  } else {
    lines.push('- **Pace:** audio streamed at real time (pace 1.0); latency numbers are honest.');
  }
  lines.push('- **Single-run variance:** each clip ran once per provider; network and service ' +
    'load vary. Treat results as indicative, not statistically robust.');
  lines.push('- **Costs marked (est.) are estimates** from audio duration and list prices, ' +
    'not provider-reported usage.');
  lines.push('- **List prices, not effective prices** (verified 2026-07-27; nova-3 = ' +
    'Monolingual streaming): provider promotions can flip the cost ranking — e.g. a ' +
    'live nova-3 promo at $0.0048/min undercuts gpt-4o-transcribe despite the ' +
    '$0.0077 list used here.');
  lines.push('- **Endpointing emulation is approximate:** manual-commit segmentation ' +
    "emulates iago's system-audio path (RMS 30, 600ms hangover) without production's " +
    'adaptive threshold, VAD gate, or silent-frame suppression.');
  lines.push('- **server_vad end-of-clip:** 2s of trailing silence is appended so ' +
    'server VAD can finalize its last turn (without it the tail after the last VAD ' +
    'boundary would be silently dropped); a clip cut mid-word can still lose that ' +
    'final partial word at the clip boundary for any provider.');
  lines.push('');
  return lines.join('\n');
}

export function renderConsoleSummary(results) {
  const lines = [];
  lines.push(`run ${results.runId} — aggregate:`);
  lines.push('provider                  WER      TTFI(ms)  finalLag(ms)  cost(USD)  errors');
  for (const [name, g] of Object.entries(results.aggregate)) {
    lines.push(
      `${name.padEnd(25)} ${fmt(g.meanWer).padEnd(8)} ${fmtMs(g.meanTtfiMs).padEnd(9)} ` +
      `${fmtMs(g.meanFinalizationLagMs).padEnd(13)} ${fmt(g.totalCostUsd, 4).padEnd(10)} ${g.errorCount}`
    );
  }
  return lines.join('\n');
}

export function writeRunOutputs(runDir, results) {
  fs.mkdirSync(runDir, { recursive: true });
  const resultsPath = path.join(runDir, 'results.json');
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(resultsPath, JSON.stringify(results, null, 2));
  fs.writeFileSync(reportPath, renderReportMd(results));
  return { resultsPath, reportPath };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test tools/stt-eval/__tests__/report.test.mjs`
Expected: PASS (2 tests)

- [ ] **Step 5: Commit**

```bash
git add tools/stt-eval/lib/report.mjs tools/stt-eval/__tests__/report.test.mjs
git commit -m "$(cat <<'EOF'
feat(stt-eval): results.json and report.md writers with caveats section

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
```

---

### Task 12: Orchestrator, README, pilot verification, acceptance

**Files:**
- Create: `tools/stt-eval/run-eval.mjs`
- Create: `tools/stt-eval/README.md`

**Interfaces:**
- Consumes: everything above — `parseArgs`/`USAGE` (Task 1), `parseReference`/`windowReference` (Task 2), `buildManifest` (Task 4), `extractClipPcm` (Task 6), `createOpenAiRealtimeProvider` (Task 8), `createDeepgramProvider` (Task 9), `computeClipMetrics`/`aggregateMetrics` (Task 10), `writeRunOutputs`/`renderConsoleSummary` (Task 11), `scrubSecrets` (Task 7).
- Produces: the runnable harness. `node tools/stt-eval/run-eval.mjs [flags]`.

- [ ] **Step 1: Write the orchestrator**

Create `tools/stt-eval/run-eval.mjs`:

```js
#!/usr/bin/env node
// STT evaluation harness: streams real meeting-audio clips to
// gpt-realtime-whisper, gpt-4o-transcribe, and deepgram nova-3 concurrently,
// producing accuracy/latency/cost comparisons.
//
// Usage: node tools/stt-eval/run-eval.mjs --sessions 4 --clips-per-session 2 \
//          --clip-seconds 180 --seed 42 --pace 1.0
// See README.md. Privacy: all outputs go to the gitignored results/ dir.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, USAGE } from './lib/args.mjs';
import { parseReference, windowReference } from './lib/referenceParser.mjs';
import { buildManifest } from './lib/corpus.mjs';
import { extractClipPcm } from './lib/audio.mjs';
import { scrubSecrets } from './lib/gateway.mjs';
import { createOpenAiRealtimeProvider } from './providers/openaiRealtime.mjs';
import { createDeepgramProvider } from './providers/deepgram.mjs';
import { computeClipMetrics, aggregateMetrics } from './lib/metrics.mjs';
import { writeRunOutputs, renderConsoleSummary } from './lib/report.mjs';

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(USAGE); return; }

  // Millisecond resolution + random suffix: back-to-back runs (e.g. the Step 2
  // determinism check) must never collide into the same run dir.
  const runId = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-') +
    '-' + Math.random().toString(36).slice(2, 6);
  const toolDir = path.dirname(fileURLToPath(import.meta.url));
  const outRoot = path.isAbsolute(args.outDir) ? args.outDir : path.resolve(toolDir, '../../', args.outDir);
  const runDir = path.join(outRoot, runId);

  const manifest = buildManifest({
    corpusDir: args.corpusDir,
    args,
    readDir: (d) => fs.readdirSync(d),
    readFile: (p) => fs.readFileSync(p, 'utf8'),
  });
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`manifest: ${manifest.sessions.length} sessions, ` +
    `${manifest.sessions.reduce((n, s) => n + s.clips.length, 0)} clips, seed ${args.seed}`);
  if (manifest.unpairedMp3s.length > 0) {
    console.log(`note: ${manifest.unpairedMp3s.length} mp3(s) had no transcript and were ` +
      'skipped (listed in manifest.json)');
  }
  if (args.manifestOnly) { console.log(path.join(runDir, 'manifest.json')); return; }

  const providers = [
    createOpenAiRealtimeProvider({ model: 'gpt-realtime-whisper', mode: 'manual' }),
    createOpenAiRealtimeProvider({ model: 'gpt-4o-transcribe', mode: 'server_vad' }),
    createDeepgramProvider(),
  ];

  const clips = [];
  for (const session of manifest.sessions) {
    const refSegments = parseReference(
      fs.readFileSync(path.join(args.corpusDir, session.transcript), 'utf8')
    );
    for (const clip of session.clips) {
      console.log(`clip ${clip.clipId}: ${session.dateKey} @ ${clip.offsetS}s (${clip.durationS}s)`);
      const reference = windowReference(refSegments, clip.offsetS, clip.durationS);

      // Decode once per needed rate, cached under the run dir.
      const pcmByRate = {};
      for (const rate of new Set(providers.map((p) => p.rate))) {
        pcmByRate[rate] = await extractClipPcm({
          mp3Path: path.join(args.corpusDir, session.mp3),
          offsetS: clip.offsetS, durationS: clip.durationS, rate,
          cachePath: path.join(runDir, 'clips', `${clip.clipId}-${rate}.pcm`),
        });
      }

      // Providers run CONCURRENTLY per clip (independent services); clips sequential.
      const timeoutMs = (clip.durationS / args.pace) * 1000 + 90000;
      const settled = await Promise.all(
        providers.map((p) =>
          withTimeout(p.run({ pcm: pcmByRate[p.rate], pace: args.pace }), timeoutMs, p.name)
        )
      );

      const providerEntries = {};
      for (const result of settled) {
        const metrics = computeClipMetrics({
          providerResult: result, referenceText: reference, clipSeconds: clip.durationS,
        });
        providerEntries[result.provider] = { result, metrics };
        if (result.error) {
          console.log(`  ${result.provider}: ERROR ${scrubSecrets(result.error)}`);
        } else {
          console.log(`  ${result.provider}: WER ${metrics.wer?.toFixed(3)} ` +
            `TTFI ${Math.round(metrics.ttfiMs ?? -1)}ms finals ${metrics.finalsCount}`);
        }
      }
      clips.push({
        clipId: clip.clipId, session: session.mp3,
        offsetS: clip.offsetS, durationS: clip.durationS,
        reference, providers: providerEntries,
      });
    }
  }

  const aggregate = {};
  for (const p of providers) {
    aggregate[p.name] = aggregateMetrics(
      clips.map((c) => c.providers[p.name]?.metrics).filter(Boolean)
    );
  }
  const results = {
    runId, createdAt: new Date().toISOString(),
    args: {
      sessions: args.sessions, clipsPerSession: args.clipsPerSession,
      clipSeconds: args.clipSeconds, seed: args.seed, pace: args.pace,
    },
    manifest, clips, aggregate,
  };
  const { reportPath } = writeRunOutputs(runDir, results);
  console.log('');
  console.log(renderConsoleSummary(results));
  console.log('');
  console.log(`full results: ${runDir}`);
  console.log(`report: ${reportPath}`);
}

// A provider that hangs must not sink the clip: convert to an error result.
async function withTimeout(promise, ms, providerName) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      provider: providerName, transcript: '', interims: [], finals: [],
      audioEndMs: 0, commitPairs: [], usage: null,
      error: `provider timed out after ${ms}ms`,
    }), ms);
  });
  try {
    return await Promise.race([promise.catch((err) => ({
      provider: providerName, transcript: '', interims: [], finals: [],
      audioEndMs: 0, commitPairs: [], usage: null,
      error: scrubSecrets(err?.message ?? String(err)),
    })), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Escape hatches must still scrub: a post-open ws 'error' or stray rejection
// otherwise prints a RAW stack that can carry the proxy URL with token userinfo
// (scrub-audit finding). Production routes these through redaction too.
process.on('uncaughtException', (err) => {
  console.error(scrubSecrets(err?.stack ?? String(err)));
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error(scrubSecrets(err?.stack ?? String(err)));
  process.exit(1);
});

main().catch((err) => {
  console.error(scrubSecrets(err?.stack ?? String(err)));
  process.exit(1);
});
```

- [ ] **Step 2: Syntax check + manifest determinism (acceptance criterion)**

```bash
node --check tools/stt-eval/run-eval.mjs
node tools/stt-eval/run-eval.mjs --manifest-only --sessions 2 --clips-per-session 2 --seed 42
node tools/stt-eval/run-eval.mjs --manifest-only --sessions 2 --clips-per-session 2 --seed 42
# Compare the two newest manifests (runId has ms resolution + a random suffix,
# so back-to-back runs land in distinct dirs; runId differs, content must not):
ls -1t tools/stt-eval/results | head -2   # expect two DIFFERENT dirs just created
diff <(cat "tools/stt-eval/results/$(ls -1t tools/stt-eval/results | head -1)/manifest.json") \
     <(cat "tools/stt-eval/results/$(ls -1t tools/stt-eval/results | sed -n 2p)/manifest.json") \
  && echo "MANIFEST DETERMINISTIC"
```

Expected: `ls` shows two distinct run dirs (the two invocations just made — the runId's millisecond + random suffix guarantees no collision/overwrite), then `MANIFEST DETERMINISTIC` (manifest.json contains no runId/timestamp — only seed, clipSeconds, corpusDir, sessions).

- [ ] **Step 3: Write the README**

Create `tools/stt-eval/README.md`:

```markdown
# STT Evaluation Harness

Compares streaming transcription providers on REAL meeting audio, producing
accuracy (WER), latency (TTFI, finalization lag), segmentation, and cost
comparisons. Built after the gpt-realtime-whisper model flip (2026-07-27)
shipped without an accuracy benchmark; reusable for future STT decisions.

## Providers (v1)

| provider | transport | endpointing | auth |
|---|---|---|---|
| gpt-realtime-whisper | OpenAI realtime WS, 24kHz PCM | manual commits emulating iago's system-audio path (RMS 30 silence, 600ms hangover, 30s force ceiling, ≥100ms guard) | OneCLI gateway |
| gpt-4o-transcribe | OpenAI realtime WS, 24kHz PCM | server_vad (threshold 0.5, prefix 300ms, silence 1000ms — iago's pre-flip default) | OneCLI gateway |
| deepgram-nova-3 | Deepgram WS, 16kHz linear16 | endpointing=300, utterance_end_ms=1000 (mirrors iago) | `DEEPGRAM_API_KEY` |

## Usage

```bash
node tools/stt-eval/run-eval.mjs \
  --sessions 4 --clips-per-session 2 --clip-seconds 180 --seed 42 --pace 1.0
```

- `--pace 1.0` (default) streams in real time — honest latency numbers.
  Higher paces run faster but the report flags latency as not representative.
- `--manifest-only` writes the deterministic clip manifest and exits
  (no audio decode, no network). Same seed → identical manifest.
- Outputs land in `tools/stt-eval/results/<run-id>/`:
  `manifest.json`, `clips/` (decoded PCM cache), `results.json`
  (full detail incl. transcripts — local inspection only), `report.md`.
- A cheap pilot: `--sessions 1 --clips-per-session 1 --clip-seconds 60`
  (< $0.05 across all three providers).

## Keys and auth

- **OpenAI:** via the local OneCLI gateway (`127.0.0.1:10254/10255`). There is
  deliberately NO `OPENAI_API_KEY` in the environment; if the gateway is down
  the harness fails with a clear message and never falls back to env keys.
  Note: the gateway caches policy for ~60s — a freshly created agent token can
  briefly 403; re-run after a minute.
- **Deepgram:** `DEEPGRAM_API_KEY` read from `~/.iago-stt-eval-keys.env`
  (600 perms, outside the repo). Never printed.

## Privacy rules (hard)

- Never copy audio or transcript content into the repo.
- All eval outputs (they contain transcript text) go to
  `tools/stt-eval/results/`, which is gitignored. Keep it that way.
- No transcript content, key material, or gateway tokens in committed files,
  commit messages, or logs beyond the local results dir. All error paths are
  scrubbed (`lib/gateway.mjs: scrubSecrets`).
- The corpus is referenced by absolute path:
  `/mnt/d/Users/Dan/GoogleDrivePersonal/code/summarize-dnd/transcripts`.

## Reference-bias caveat

The reference transcripts are Google-Meet-generated machine ASR — a
COMPARATIVE reference, not absolute ground truth. The bias is the same for
all candidates, so relative comparison is meaningful; absolute WER is not.
`report.md` restates this.

## Endpointing-emulation caveat

Manual-commit endpointing approximates iago's SYSTEM-AUDIO path (native
SilenceSuppressor: RMS threshold 30, 600ms hangover) — the right analog for
meeting recordings. It is NOT a port: production computes RMS on 20ms@16kHz
frames, adapts the threshold to the noise floor, gates the mic path with a
WebRTC VAD, and suppresses silent frames toward the 30s force ceiling.
Segmentation numbers are indicative of production behavior, not identical.
The server_vad provider (gpt-4o-transcribe) gets 2s of appended trailing
silence at end of clip so server VAD can finalize its last turn — end-of-clip
parity with manual mode's flush-commit and Deepgram's CloseStream.

## Cost caveat

Prices are LIST prices verified 2026-07-27 (nova-3 = Monolingual streaming).
Promotions can flip rankings — a live nova-3 promo at $0.0048/min beat
gpt-4o-transcribe's $0.006/min despite the $0.0077 list used here.
gpt-4o-transcribe's $/min is OpenAI's own estimate over token billing.
Deepgram finals can occasionally shrink on finalization (repo incident
2026-07-27, commit ae7720a); interims are kept in results.json so any
shrinkage is inspectable.

## WER normalization policy

Lowercase; dashes → space; strip everything but `[a-z0-9']`; drop stray
apostrophes; standalone single digits 0–9 spelled out (`3` → `three`,
`20` stays `20`); whitespace collapsed. Applied identically to both sides.

## Adding a provider

Create `providers/<name>.mjs` exporting a factory that returns
`{ name, rate, run({pcm, pace}) -> Promise<ProviderResult> }` where
`ProviderResult` is `{provider, transcript, interims: [{tMs, text}],
finals: [{tMs, text}], audioEndMs, commitPairs, usage, error}` (see
`providers/deepgram.mjs` for the smallest example), then add it to the
`providers` array in `run-eval.mjs`. Candidates: Groq (needs a key),
Google, Soniox, ElevenLabs.

## Tests

```bash
node --test tools/stt-eval/__tests__/
```

Pure logic only (parser, WER, selection, commit guard, pacer, metrics,
report). Live-network paths are exercised manually via a pilot run, not by
default tests. Never run plain `npm test` (repo convention: it never
terminates in WSL).

## Future work

- Diarization scoring (references have speakers; v1 scores text only).
- More providers (Groq/Google/Soniox/ElevenLabs) via the interface above.
```

- [ ] **Step 4: Run the full unit-test suite**

Run: `node --test tools/stt-eval/__tests__/`
Expected: PASS — all tests from Tasks 1–11 (0 failures). Per the baseline protocol, no `electron/` code was touched, so the repo-wide sweep is not required; only these tool tests must be green.

- [ ] **Step 5: Live pilot — 1 clip, 60s, all three providers (acceptance criterion)**

```bash
node tools/stt-eval/run-eval.mjs --sessions 1 --clips-per-session 1 --clip-seconds 60
```

Expected (< $0.05 total): console prints per-clip lines for all three providers (WER/TTFI/finals, or a recorded ERROR line for a failing provider), then the aggregate summary table, then the run dir. Then verify acceptance:

```bash
RUN_DIR="tools/stt-eval/results/$(ls -1t tools/stt-eval/results | head -1)"
ls "$RUN_DIR"                    # expect: manifest.json clips results.json report.md
node -e '
const r = require("fs").readFileSync(process.argv[1] + "/results.json", "utf8");
const j = JSON.parse(r);
const provs = Object.keys(j.clips[0].providers);
console.log("providers:", provs.length, provs.join(", "));
for (const p of provs) {
  const e = j.clips[0].providers[p];
  const ok = (e.result.transcript && e.result.transcript.length > 0) || e.result.error;
  console.log(p, ok ? "OK (transcript or recorded error)" : "MISSING BOTH");
}' "$RUN_DIR"
grep -c 'Caveats' "$RUN_DIR/report.md"   # expect >= 1
```

Expected: 3 providers, each `OK (transcript or recorded error)`; `report.md` has the Caveats section. If a provider errored, its error must be recorded in results (run is still acceptable per spec) — but investigate obvious harness bugs (auth, session shape) before accepting.

- [ ] **Step 6: Privacy acceptance (secret scan)**

Note: the hygiene check ("all harness work committed") happens in Step 7,
AFTER the commit — at this point `run-eval.mjs` and `README.md` (created in
Steps 1 and 3) are intentionally still uncommitted.

```bash
git check-ignore tools/stt-eval/results && echo RESULTS_IGNORED
# Secret scan. __tests__/ is excluded by path: it contains ONLY synthetic
# fixture values invented for the Task 7 tests (aoc_AbC123.xyz, aoc_plain123,
# dg_secret_key_123, DEEPGRAM_API_KEY=abc123) — no real key material may ever
# be added there. results/ is gitignored and untracked, but exclude it anyway.
grep -RInE 'aoc_[A-Za-z0-9]|sk-[A-Za-z0-9]{10,}|DEEPGRAM_API_KEY=' tools/stt-eval \
  --include='*.mjs' --include='*.md' \
  | grep -v -e '/__tests__/' -e '/results/' > /tmp/stt-eval-secret-scan.txt
echo "--- matches outside __tests__ ---"; cat /tmp/stt-eval-secret-scan.txt
```

Expected: `RESULTS_IGNORED`; the scan output contains, at most, lines where the literal variable name `DEEPGRAM_API_KEY=` appears with NO value after the `=` (README setup text, `Deepgram key file not found ... (expected DEEPGRAM_API_KEY=...)` error string). The pass criterion is the scan-file content, NOT grep's exit code (an empty scan is also a pass). Any other match — any `aoc_`/`sk-` hit outside `__tests__/`, or `DEEPGRAM_API_KEY=` followed by a value — means STOP: remove the secret, then re-run this step. Also eyeball `__tests__/gateway.test.mjs` once to confirm its fixtures are still exactly the synthetic values listed above.

- [ ] **Step 7: Commit, then hygiene acceptance**

```bash
git add tools/stt-eval/run-eval.mjs tools/stt-eval/README.md
git commit -m "$(cat <<'EOF'
feat(stt-eval): orchestrator, README, and pilot-verified end-to-end harness

🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
EOF
)"
# Hygiene check — runs AFTER the commit above, scoped to the harness dir so
# it is not polluted by unrelated files (e.g. checkbox edits to this tracked
# plan file, which are committed separately by the executing workflow).
git status --porcelain tools/stt-eval
```

Expected: the commit succeeds, then `git status --porcelain tools/stt-eval` prints EMPTY output — every harness file is committed and `results/` is ignored (Step 6 verified the ignore rule). Any output here means an uncommitted or stray harness file: STOP, inspect it, and either commit it (if it belongs) or remove it before proceeding.

---

## Acceptance Summary (what "done" means)

1. Pilot (`--sessions 1 --clips-per-session 1 --clip-seconds 60`) produces `results.json` + `report.md` with all three providers reporting transcript text + metrics OR a recorded per-provider error (Task 12 Step 5).
2. Manifest is deterministic across two runs with the same seed (Task 12 Step 2).
3. No secrets or transcript content in any committed file (Task 12 Step 6); after the final commit, `git status --porcelain tools/stt-eval` is empty (Task 12 Step 7).
4. All unit tests pass via `node --test tools/stt-eval/__tests__/` (Task 12 Step 4).
5. Full eval matrix is NOT run — that happens after merge, by the operator.
