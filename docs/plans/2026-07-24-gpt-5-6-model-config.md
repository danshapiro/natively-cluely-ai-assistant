# GPT-5.6 Model Config Implementation Plan

> **For agentic workers:** This plan is executed task-by-task by the
> workflow's execute stage: a fresh implementer per task, with a spec +
> quality review after each task. Steps use checkbox (`- [ ]`) syntax
> for tracking.

**Goal:** Move Iago's OpenAI configuration to the gpt-5.6 family using `#`-composite model ids that carry per-dropdown-entry reasoning effort, make OpenAI the out-of-box default (Gemini demoted to fallback, NOT deleted), and clean up stale gpt-4o/gpt-5.4-era references.

**Architecture:** A new pure helper `splitEffortSelector(id)` in the model registry splits composite ids (`'gpt-5.6-sol#xhigh'` → `{ wireId: 'gpt-5.6-sol', effort: 'xhigh' }`). The split is applied at every wire boundary: the three OpenAI request-body sites in `LLMHelper.ts`, and `CodexCliService.buildArgs` for the Codex CLI path. Registry data flips to gpt-5.6 composites; defaults repoint to `MODELS.openai.default`; an OpenAI rung is inserted into the meeting-summary ladder before the Gemini rungs.

**Tech Stack:** TypeScript (Electron main + React renderer), Node built-in test runner (`node --test`, `.test.mjs` files). Behavioral tests import compiled code from `dist-electron/` (requires `npm run build:electron` first); "repoint" guard tests are source-text regex tests (`readFileSync` + `assert.match`) that need no build.

## Global Constraints

- SPIKE-VERIFIED (2026-07-24, real API calls — do NOT re-litigate): Chat Completions accepts reasoning_effort `none|low|medium|high|xhigh` for gpt-5.6-sol/terra/luna; `max` is REJECTED (HTTP 400) on ALL gpt-5.6 tiers via Chat Completions; `minimal` is not in the 5.6 enum. `max` DOES work via the Responses API — Codex CLI uses the Responses API, so `max` is Codex-only.
- Codex CLI 0.145.0 with `-c model=gpt-5.6-luna -c model_reasoning_effort=max` works end-to-end (verified live).
- VALIDATION-VERIFIED (2026-07-24, Stage-2 live checks & research — do NOT re-litigate):
  - gpt-5.6 Chat Completions 400-rejects any `temperature` other than 1 ("Only the default (1) value is supported"). `seed` and `prompt_cache_key` ARE accepted. `max_completion_tokens: 128000` accepted; 128001 rejected — the cap is exactly 128000.
  - Vision: `detail: 'high'` is accepted on 5.6; omitted `detail` bills identically to `'high'` (full-res) at 1024x1024 (prompt tokens 1246/1246/325 for omitted/high/low).
  - gpt-5.6-sol@low streaming median TTFT: 0.949s over n=10 — the ~0.9-1.2s default rationale holds.
  - `gpt-5.4` is still a live API id (resolves `gpt-5.4-2026-03-05`); no deprecation announced for gpt-5.4/5.5 — no persisted-state migration needed.
  - gpt-5.6 is GA on the API (since 2026-07-09, no org-verification gate) but requires usage tier 1+; FREE-tier keys get `model_not_found`. The key-test probe surfaces that clearly; no availability fallback is in scope.
  - Codex CLI: effort `max` requires >=0.144.1; correct gpt-5.6 metadata >=0.144.6; recommend >=0.145.0 (document in comments; NO version probe in scope — an old CLI fails with a visible codex error).
  - Retirement facts (official OpenAI deprecations page): o1 AND o4-mini shut down 2026-10-23; base `gpt-4o` and `gpt-4o-mini` have NO announced shutdown (only `chatgpt-4o-latest` retired 2026-02-17). Code comments must not claim otherwise.
- This is a WSL editing worktree: `/home/dan/code/iago/.worktrees/gpt-5-6-model-config`. ALLOWED: `npm install`, `npm run build:electron`, `node --test` (targeted files + the SUITE REGRESSION PROTOCOL below), `npm run typecheck:electron`, `npx tsc`. FORBIDDEN: `npm run dist`, `npm start`, anything that launches the app, and plain `npm test` (it never terminates — see the protocol bullet).
- Do NOT touch the STT layer: `electron/audio/*`, `stt.constants.ts`, anything whisper/realtime-STT related (`gpt-4o-transcribe`/`gpt-4o-mini-transcribe` in `electron/audio/OpenAIStreamingSTT.ts:40` are STT wire ids — leave them).
- Do NOT touch `electron/rag/embeddingSpace.ts` frozen migration keys (~lines 46-49). EMBEDDINGS registry section: unchanged.
- Do NOT delete Gemini anything: `GEMINI_ROLES`, the Gemini cascade/fallback rungs (`streamGeminiTextCascade`, structured-generation ladder, vision chains) all stay. Gemini remains the cross-provider safety net.
- Do NOT commit `.env` or any scratch/spike files.
- Commit style: conventional commits, each ending with the Amplifier co-author trailer:

  ```
  🤖 Generated with [Amplifier](https://github.com/microsoft/amplifier)

  Co-Authored-By: Amplifier <240397093+microsoft-amplifier@users.noreply.github.com>
  ```
- Tests importing `dist-electron` require `npm run build:electron` first. The covered-suite globs are `electron/{services,llm,llm/codeVerification,audio}/__tests__` and `electron/update`; tests under `electron/__tests__/`, `electron/utils/__tests__/`, `electron/rag/__tests__/`, and `src/**/__tests__/` are NOT covered and MUST be run manually with `node --test <file>` (they are pure source-text tests, no build needed).
- Do NOT run plain `npm test` — VALIDATION-VERIFIED: it NEVER terminates in WSL (`electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs` passes but leaves open handles, freezing the runner), and main already carries ~120 pre-existing failing top-level tests unrelated to this work. Wherever a task says "run the SUITE REGRESSION PROTOCOL", run:

  ```bash
  npm run build:electron
  files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
  node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/sweep.tap 2>&1 || true
  grep '^not ok' /tmp/sweep.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/sweep-failures.txt
  comm -13 /tmp/test-baseline-failures.txt /tmp/sweep-failures.txt   # PASS criterion: empty (no NEW failing names)
  node --test --test-force-exit electron/services/__tests__/IntelligenceEngineScreenContext.test.mjs   # run the excluded file alone; expect pass
  ```

  PASS = the `comm` output is empty AND the excluded file passes. Do NOT use `--test-force-exit` on the full sweep (VALIDATION-VERIFIED: it nondeterministically drops whole files' TAP output — false-green risk). The baseline `/tmp/test-baseline-failures.txt` is captured once in Task 1 Step 0; VALIDATION-VERIFIED reference run: complete plan `1..1475`, 4283 tests, ~43s, 120 pre-existing top-level `not ok`.
- File:line anchors below were verified 2026-07-24 but may drift ±a few lines — re-verify each anchor before editing.
- `OPENAI_API_KEY` is available in the environment if a live verification call is genuinely needed; prefer offline verification (types/tests).

---

## File Structure

| File | Responsibility in this change |
|---|---|
| `electron/llm/modelRegistry.ts` | Pure data + pure functions (zero imports — invariant). Gains `splitEffortSelector` (Task 1), gpt-5.6 composites in `MODELS.openai` (Task 3), and `CodexPreset` + `CODEX` composites (Task 4 — atomic with the argv split). |
| `electron/llm/modelCapabilities.ts` | `OpenAiReasoningEffort` type gains `'max'` (Codex-only); gains `openAiSupportsCustomTemperature` (gpt-5.6 400-rejects non-default temperature — validation-verified); comments document gpt-5.6. Existing resolution logic unchanged (generic gpt-5.x branch already returns `'low'`, cap 128000 — verified by trace + live call). |
| `electron/LLMHelper.ts` | Splits composites at the 3 OpenAI wire sites + `openaiReasoningParam`; family-gates `temperature` at `streamWithOpenai` (the only OpenAI site that sends it); adds `detail: 'high'` to the 2 OpenAI image sites; gains OpenAI rung in `generateMeetingSummary`. |
| `electron/services/CodexCliService.ts` | `buildArgs` splits composite model ids (`--model` gets wire id, composite effort overrides standalone setting); effort unions gain `'max'`. |
| `electron/services/SettingsManager.ts` | `codexCliModelReasoningEffort` union gains `'max'`. |
| `electron/services/CredentialsManager.ts` | Out-of-box default → `MODELS.openai.default`. |
| `electron/ipcHandlers.ts` | `get-default-model` error fallback → `MODELS.openai.default`; OpenAI key-test probe → `gpt-5.6-luna` + `reasoning_effort: 'none'`. |
| `electron/services/screen/VisionProviderRegistry.ts` | OpenAI vision entry `modelId` → `MODELS.openai.default` (metadata only). |
| `electron/utils/modelFetcher.ts` | Discovery filter drops the `gpt-4o` and `/^o[134]/` allowances. |
| `src/components/settings/AIProvidersSettings.tsx` | Initial default-model state → `MODELS.openai.default`; renderer effort list gains `'max'`; Codex placeholders updated. |
| `src/components/IagoInterface.tsx` | Orphan `'gemini-3-flash-preview'` initial state → `MODELS.openai.default`. |
| `src/utils/modelUtils.ts` | UNCHANGED — `CODEX_CLI_MODEL_PRESETS = CODEX.presets.map((m) => ({ id: m.id, name: m.name }))` still compiles with `CodexPreset` and its source text is pinned by a guard test. Do not touch it. |
| Tests | New: `splitEffortSelector.test.mjs`, `LLMHelperEffortSelectorWireSplit.test.mjs`, `OpenAiTemperatureSupport.test.mjs`, `MeetingSummaryOpenAiRung.test.mjs` (all in `electron/llm/__tests__/`). Extended/updated: `modelRegistry.test.mjs`, `OpenAiReasoningEffort.test.mjs`, `OpenAiMaxOutput.test.mjs`, `CodexCliService.test.mjs`, and the affected `*ModelRegistryRepoint.test.mjs` guard tests. |

Task ordering is deliberately wire-safe: the split machinery lands (Tasks 1-2, behavior-neutral no-ops for today's ids) BEFORE the OpenAI registry flip (Task 3), and the `CODEX` registry flip lands ATOMICALLY with the Codex argv split (Task 4). VALIDATION FALSIFIED the earlier all-in-Task-3 flip: between that flip and the buildArgs split, `CODEX.default` would have reached `codex --model gpt-5.6-sol#low` un-split via `DEFAULT_CODEX_CLI_CONFIG` (`CodexCliService.ts:80-81`) / the `main.ts:980-981` boot fallback / `normalizeConfig` pass-through. With the CODEX flip in Task 4, every commit leaves the suite at baseline and no composite id can reach any wire un-split.

### One-time setup (fold into Task 1, Step 0)

```bash
cd /home/dan/code/iago/.worktrees/gpt-5-6-model-config
git branch --show-current   # must print: gpt-5-6-model-config
ls node_modules >/dev/null 2>&1 || npm install
npm run build:electron      # populate/refresh dist-electron for compiled-import tests

# Capture the pre-existing failure baseline for the Suite Regression Protocol
# (Global Constraints). Main carries ~120 failing top-level tests unrelated to
# this work; the protocol's PASS criterion is "no NEW failing names".
files=$(find electron/services/__tests__ -name '*.test.mjs' ! -name 'IntelligenceEngineScreenContext.test.mjs' | sort)
node --test $files 'electron/llm/__tests__/**/*.test.mjs' 'electron/llm/codeVerification/__tests__/**/*.test.mjs' 'electron/audio/__tests__/**/*.test.mjs' 'electron/update/**/*.test.mjs' > /tmp/test-baseline.tap 2>&1 || true
grep '^not ok' /tmp/test-baseline.tap | sed 's/^not ok [0-9]* - //' | sort > /tmp/test-baseline-failures.txt
wc -l /tmp/test-baseline-failures.txt   # expect ~120
```

---

### Task 1: `splitEffortSelector` pure helper in the model registry

**Files:**
- Modify: `electron/llm/modelRegistry.ts` (append after `defaultModel()`, ~line 142)
- Test (create): `electron/llm/__tests__/splitEffortSelector.test.mjs`

**Interfaces:**
- Consumes: nothing (pure function, zero imports — the file's zero-import invariant MUST hold; the header comment at `modelRegistry.ts:1-16` documents it as load-bearing).
- Produces: `export function splitEffortSelector(id: string): { wireId: string; effort: string | null }` — used by Task 2 (`LLMHelper.ts`), Task 4 (`CodexCliService.ts`), and Task 3's tests. Splits on the FIRST `'#'`; ids without `'#'` (or with a trailing bare `'#'`) return `effort: null`.

- [ ] **Step 0: Setup** — run the "One-time setup" block above.

- [ ] **Step 1: Write the failing test**

Create `electron/llm/__tests__/splitEffortSelector.test.mjs`:

```js
// Unit tests for splitEffortSelector: '#'-composite model selectors carry a
// reasoning effort after '#'; the wire id is everything before it.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { splitEffortSelector } from '../../../dist-electron/electron/llm/modelRegistry.js';

describe('splitEffortSelector', () => {
  test('splits a composite id into wireId + effort', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.6-sol#xhigh'), { wireId: 'gpt-5.6-sol', effort: 'xhigh' });
    assert.deepEqual(splitEffortSelector('gpt-5.6-luna#max'), { wireId: 'gpt-5.6-luna', effort: 'max' });
  });

  test('id without # passes through with effort null', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.4'), { wireId: 'gpt-5.4', effort: null });
    assert.deepEqual(splitEffortSelector('gemini-3.5-flash'), { wireId: 'gemini-3.5-flash', effort: null });
  });

  test('trailing bare # yields effort null', () => {
    assert.deepEqual(splitEffortSelector('gpt-5.6-sol#'), { wireId: 'gpt-5.6-sol', effort: null });
  });

  test('empty string is safe', () => {
    assert.deepEqual(splitEffortSelector(''), { wireId: '', effort: null });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
npm run build:electron && node --test electron/llm/__tests__/splitEffortSelector.test.mjs
```
Expected: FAIL — `SyntaxError: The requested module ... does not provide an export named 'splitEffortSelector'`.

- [ ] **Step 3: Write minimal implementation**

In `electron/llm/modelRegistry.ts`, append after the closing brace of `defaultModel()` (end of file):

```ts
/**
 * Split a '#'-composite model selector into its wire model ID and reasoning
 * effort. Registry dropdown/preset ids may carry a reasoning effort after '#'
 * (e.g. 'gpt-5.6-sol#xhigh'); only the wire id (the part before '#') may ever
 * appear in an API request body. Ids without '#' pass through with effort
 * null. Pure function — keep this file free of Node imports (see header).
 */
export function splitEffortSelector(id: string): { wireId: string; effort: string | null } {
  const idx = (id || '').indexOf('#');
  if (idx === -1) return { wireId: id, effort: null };
  return { wireId: id.slice(0, idx), effort: id.slice(idx + 1) || null };
}
```

- [ ] **Step 4: Run test to verify it passes**

```bash
npm run build:electron && node --test electron/llm/__tests__/splitEffortSelector.test.mjs
```
Expected: PASS (4 tests).

- [ ] **Step 5: Typecheck + regression check**

```bash
npm run typecheck:electron
node --test electron/llm/__tests__/modelRegistry.test.mjs
```
Expected: both clean (pure addition; no data changed).

- [ ] **Step 6: Commit**

```bash
git add electron/llm/modelRegistry.ts electron/llm/__tests__/splitEffortSelector.test.mjs
git commit -m "feat(models): add splitEffortSelector for '#'-composite model ids"
```
(Include the Amplifier co-author trailer from Global Constraints in this and every commit below.)

---

### Task 2: Wire-boundary split + vision `detail: 'high'` in LLMHelper

Behavior-neutral for every id shipped today (no current id contains `'#'`). This must land BEFORE the registry flips (Task 3) so composites can never reach a wire un-split.

**Files:**
- Modify: `electron/LLMHelper.ts` — import (~line 28 area), `openaiReasoningParam` (~188-199), `generateWithOpenai` (~2366-2393), `streamWithOpenai` (~4113-4132, incl. its `temperature`/`seed` lines ~4127), `streamWithOpenaiMultimodal` (~4278-4303), image parts (~2378 and ~4289)
- Modify: `electron/llm/modelCapabilities.ts` — add `openAiSupportsCustomTemperature` (new export, after `getOpenAiReasoningEffort`)
- Test (create): `electron/llm/__tests__/LLMHelperEffortSelectorWireSplit.test.mjs`
- Test (create): `electron/llm/__tests__/OpenAiTemperatureSupport.test.mjs`

**Interfaces:**
- Consumes: `splitEffortSelector` from `./llm/modelRegistry` (Task 1); existing `getOpenAiReasoningEffort`, `getOpenAiMaxOutput`, `OpenAiReasoningEffort` from `./llm/modelCapabilities`.
- Produces: the invariant later tasks rely on — any model string (composite or not) passed into `generateWithOpenai`/`streamWithOpenai`/`streamWithOpenaiMultimodal` (via `modelId` param or `currentModelId`) puts ONLY the wire id in the request body, and a composite's effort wins over `getOpenAiReasoningEffort`.
- Produces: `export function openAiSupportsCustomTemperature(modelId: string): boolean` — `false` for the gpt-5.6 family (VALIDATION-VERIFIED: 5.6 returns 400 for any `temperature` other than 1), `true` otherwise. `streamWithOpenai` (the ONLY OpenAI site that sends `temperature`; `INTERACTIVE_TEMPERATURE = 0.2` at `LLMHelper.ts:143`) gates on it. `seed` stays unconditional (5.6 accepts it — verified).

- [ ] **Step 1: Write the failing source-text test**

Create `electron/llm/__tests__/LLMHelperEffortSelectorWireSplit.test.mjs`:

```js
// Source-text guard (repoint-test style): every OpenAI wire site in
// LLMHelper.ts must split '#'-composite ids before the request body, and the
// two api.openai.com image sites must request detail:'high' (on gpt-5.6,
// omitted detail = 'original' = full-resolution patch billing; a 2560x1440
// screenshot bills ~3,600 patches).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', '..', 'LLMHelper.ts'), 'utf8');

describe('LLMHelper composite-id wire split', () => {
  test('all three OpenAI request sites derive wireModel via splitEffortSelector', () => {
    const splits = src.match(/const \{ wireId: wireModel \} = splitEffortSelector\(model\);/g) || [];
    assert.equal(splits.length, 3, 'expected exactly 3 wire-site splits');
  });

  test('request bodies send the wire id, never the composite', () => {
    const bodyModels = src.match(/^\s*model: wireModel,$/gm) || [];
    assert.equal(bodyModels.length, 3, 'expected model: wireModel in all 3 OpenAI bodies');
    const maxOut = src.match(/getOpenAiMaxOutput\(wireModel, MAX_OUTPUT_TOKENS\)/g) || [];
    assert.equal(maxOut.length, 3, 'expected max_completion_tokens computed from wireModel');
  });

  test('openaiReasoningParam prefers the composite effort', () => {
    assert.match(src, /function openaiReasoningParam[\s\S]{0,400}splitEffortSelector\(model\)/);
  });

  test("exactly the two api.openai.com image sites request detail: 'high'", () => {
    const details = src.match(/image_url: \{ url: `data:\$\{mimeType\};base64,\$\{data\}`, detail: 'high' \}/g) || [];
    assert.equal(details.length, 2, "expected detail: 'high' on exactly the 2 OpenAI image parts");
  });

  test('streamWithOpenai temperature is family-gated (gpt-5.6 400-rejects non-default temperature)', () => {
    assert.match(
      src,
      /\.\.\.\(openAiSupportsCustomTemperature\(wireModel\) \? \{ temperature: INTERACTIVE_TEMPERATURE \} : \{\}\),/
    );
    // Scope the bare-line check to the streamWithOpenai method body ONLY.
    // Groq (~4029), DeepSeek (~4205), and Gemini's buildConfig (~4436) all
    // legitimately keep bare `temperature: INTERACTIVE_TEMPERATURE,` lines —
    // they are not api.openai.com wires and this plan does not touch them.
    const start = src.indexOf('private async * streamWithOpenai(');
    const end = src.indexOf('private async * streamWithClaude(');
    assert.ok(start !== -1 && end > start, 'expected streamWithOpenai to precede streamWithClaude');
    const openaiSlice = src.slice(start, end);
    const bare = openaiSlice.match(/^\s*temperature: INTERACTIVE_TEMPERATURE,$/gm) || [];
    assert.equal(bare.length, 0, 'no ungated INTERACTIVE_TEMPERATURE may remain in streamWithOpenai');
  });
});
```

Also create `electron/llm/__tests__/OpenAiTemperatureSupport.test.mjs` (behavioral, compiled-import — same style as `OpenAiMaxOutput.test.mjs`):

```js
// gpt-5.6 Chat Completions rejects any temperature other than the default 1
// (HTTP 400 "Only the default (1) value is supported" — live-verified
// 2026-07-24). openAiSupportsCustomTemperature gates the temperature param at
// the wire so the interactive streaming site never 400s on 5.6.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { openAiSupportsCustomTemperature } from '../../../dist-electron/electron/llm/modelCapabilities.js';

describe('openAiSupportsCustomTemperature', () => {
  test('gpt-5.6 family (any tier, any case, composite already split) does not support custom temperature', () => {
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-sol'), false);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-terra'), false);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.6-luna'), false);
    assert.equal(openAiSupportsCustomTemperature('GPT-5.6-SOL'), false);
  });

  test('earlier families keep custom temperature (works in production today)', () => {
    assert.equal(openAiSupportsCustomTemperature('gpt-5.4'), true);
    assert.equal(openAiSupportsCustomTemperature('gpt-5.5'), true);
    assert.equal(openAiSupportsCustomTemperature('gpt-4.1'), true);
    assert.equal(openAiSupportsCustomTemperature(''), true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
node --test electron/llm/__tests__/LLMHelperEffortSelectorWireSplit.test.mjs
npm run build:electron && node --test electron/llm/__tests__/OpenAiTemperatureSupport.test.mjs
```
Expected: FAIL — all five wire-split tests (0 matches found), and OpenAiTemperatureSupport fails with a missing-export SyntaxError.

- [ ] **Step 3: Implement the split**

3a. Add the imports. `electron/LLMHelper.ts` already imports `MODELS` from the registry (it defines `const OPENAI_MODEL = MODELS.openai.default` at ~line 116). Do NOT add `splitEffortSelector` into that existing import's braces — `electron/llm/__tests__/LLMHelperModelRegistryRepoint.test.mjs` (lines ~45-49) pins that import's exact three-symbol shape with `/import\s*\{\s*MODELS,\s*GEMINI_ROLES,\s*GROQ_VISION_MODEL\s*\}\s*from\s*['"]\.\/llm\/modelRegistry['"]/`, and a fourth symbol inside the braces breaks the pin. Instead add a SEPARATE statement immediately below the existing registry import:

```ts
import { splitEffortSelector } from './llm/modelRegistry';
```

(the pin is a presence regex, so a second import from the same module breaks nothing — verified against every assertion in that test file). Likewise add `openAiSupportsCustomTemperature` to the existing `./llm/modelCapabilities` import's braces (the one providing `getOpenAiReasoningEffort`/`getOpenAiMaxOutput`) — no test pins that import's shape.

3a'. Add the helper to `electron/llm/modelCapabilities.ts` (new export after `getOpenAiReasoningEffort`, matching the file's family-regex house style):

```ts
/**
 * Whether an OpenAI model accepts a non-default `temperature`.
 * gpt-5.6 (sol/terra/luna) 400-rejects any temperature other than 1
 * ("Only the default (1) value is supported" — live-verified 2026-07-24).
 * Earlier families (gpt-5.4/5.5, gpt-4.x) accept custom temperature today.
 * Callers gate the param at the wire; they never send temperature: 1 explicitly.
 */
export function openAiSupportsCustomTemperature(modelId: string): boolean {
  const id = (modelId || '').toLowerCase();
  return !/\bgpt-5\.6/.test(id);
}
```

3b. Replace `openaiReasoningParam` (~lines 196-199; the 8-line comment above it stays, but append one line to it):

```ts
// A '#'-composite model id (e.g. 'gpt-5.6-sol#xhigh') pins the effort explicitly and wins.
function openaiReasoningParam(model: string): { reasoning_effort: OpenAiReasoningEffort } | {} {
  const { wireId, effort } = splitEffortSelector(model);
  if (effort) return { reasoning_effort: effort as OpenAiReasoningEffort };
  const fallback = getOpenAiReasoningEffort(wireId);
  return fallback ? { reasoning_effort: fallback } : {};
}
```

3c. At EACH of the three sites — `generateWithOpenai` (~2366), `streamWithOpenai` (~4113), `streamWithOpenaiMultimodal` (~4278) — the model resolution line is identical:

```ts
    const model = modelId || (this.isOpenAiModel(this.currentModelId) ? this.currentModelId : OPENAI_MODEL);
```

Immediately after it, add:

```ts
    // '#'-composite ids carry a reasoning effort; only the wire id may hit the API.
    const { wireId: wireModel } = splitEffortSelector(model);
```

Then in each request body change exactly these pieces (leave `...openaiReasoningParam(model)` receiving the COMPOSITE — it does its own split; leave the `withTimeout` label `` `OpenAI (${model})` `` in `generateWithOpenai` as-is so logs show the effort):

```ts
      model: wireModel,
      // ...
      max_completion_tokens: wireModel.toLowerCase().includes('claude') ? this.getClaudeMaxOutput(wireModel) : getOpenAiMaxOutput(wireModel, MAX_OUTPUT_TOKENS),
      ...openaiReasoningParam(model), // composite effort wins; else lowest valid per family
```

3d. Vision detail. At the two OpenAI image-part sites ONLY — inside `generateWithOpenai` (~2378) and `streamWithOpenaiMultimodal` (~4289) — change:

```ts
          contentParts.push({ type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } });
```
to:
```ts
          // detail:'high' — on gpt-5.6, omitted detail = 'original' = full-res patch billing.
          contentParts.push({ type: "image_url", image_url: { url: `data:${mimeType};base64,${data}`, detail: 'high' } });
```

Do NOT touch the other `image_url` sites — verified classification: ~2453 & ~4240 are LiteLLM proxy (user-configured upstream), ~2820 & ~4067 are Groq (`groqClient`, `GROQ_VISION_MODEL`), ~2664 & ~4759 are comments in the custom-cURL path. None go to api.openai.com.

3f. Temperature gate (VALIDATION-VERIFIED necessity: gpt-5.6 400-rejects `temperature` != 1, and `streamWithOpenai` is the ONLY OpenAI site that sends it — `temperature: INTERACTIVE_TEMPERATURE` with `INTERACTIVE_TEMPERATURE = 0.2` defined at ~line 143). In `streamWithOpenai`'s request body (~line 4127), replace the line:

```ts
      temperature: INTERACTIVE_TEMPERATURE,
```
with:

```ts
      // gpt-5.6 rejects non-default temperature (400 "Only the default (1)
      // value is supported", live-verified 2026-07-24); omit it there, keep
      // the interactive temperature for earlier families. `seed` stays: 5.6
      // accepts it (verified same day).
      ...(openAiSupportsCustomTemperature(wireModel) ? { temperature: INTERACTIVE_TEMPERATURE } : {}),
```
Leave the adjacent `seed` line untouched. `generateWithOpenai` and `streamWithOpenaiMultimodal` send no temperature — do not add one.

3e. Routing survey (verify, don't assume — spec-mandated): `grep -n "currentModelId" electron/LLMHelper.ts` and confirm every hit still behaves with a `'#'`-composite. Pre-verified conclusions to re-confirm against the live file: `isOpenAiModel` (~704, `startsWith("gpt-")`) still matches composites → routing OK; `getOpenAiMaxOutput`/`getOpenAiReasoningEffort` regexes are front-anchored → tolerate the suffix; Codex/LiteLLM/Ollama/Claude/DeepSeek/Groq branches are guarded by their own prefix checks → an OpenAI composite never reaches their wires; the only indirect OpenAI wire route (`modelFamilies.ts:48,56` → tiered fallback lists → `modelId` override) funnels back through the three now-split sites; the prewarm at ~1771 goes through `streamWithOpenai` → covered. Display lookups (`getStandardCloudModelDisplayName`, `ModelSelectorWindow` equality) use the registry composites themselves → exact-match holds. If the grep surfaces any OTHER site that puts `currentModelId` on an api.openai.com wire, split it in the same `wireModel` pattern before proceeding.

- [ ] **Step 4: Run tests to verify they pass**

```bash
npm run build:electron && node --test electron/llm/__tests__/LLMHelperEffortSelectorWireSplit.test.mjs electron/llm/__tests__/OpenAiTemperatureSupport.test.mjs
npm run typecheck:electron
```
Expected: PASS (5 + 2 tests), typecheck clean.

- [ ] **Step 5: Full regression on covered suites**

Run the SUITE REGRESSION PROTOCOL (Global Constraints).
Expected: no NEW failing names vs the Task 1 baseline — no current id contains `'#'`, so behavior is unchanged (`splitEffortSelector('gpt-5.4')` → effort null → old path), and today's OpenAI ids (gpt-5.4) keep their custom temperature.

- [ ] **Step 6: Commit**

```bash
git add electron/LLMHelper.ts electron/llm/modelCapabilities.ts electron/llm/__tests__/LLMHelperEffortSelectorWireSplit.test.mjs electron/llm/__tests__/OpenAiTemperatureSupport.test.mjs
git commit -m "feat(llm): split '#'-composite model ids at OpenAI wire sites; gate temperature for gpt-5.6; request detail:high for OpenAI images"
```

---

### Task 3: Registry flip to gpt-5.6 composites + capabilities updates

**Files:**
- Modify: `electron/llm/modelRegistry.ts` (`ModelChoice` comment ~line 31, `MODELS.openai` ~56-60, `CODEX` ~102-117)
- Modify: `electron/llm/modelCapabilities.ts` (`OpenAiReasoningEffort` type ~216; doc comments ~187-201 and ~218-231)
- Modify tests: `electron/llm/__tests__/modelRegistry.test.mjs`, `electron/llm/__tests__/OpenAiReasoningEffort.test.mjs`, `electron/llm/__tests__/OpenAiMaxOutput.test.mjs`

**Interfaces:**
- Consumes: `splitEffortSelector` (Task 1); the wire-split invariant (Task 2).
- Produces (later tasks + runtime rely on these exact values):
  - `MODELS.openai.default === 'gpt-5.6-sol#low'`
  - `MODELS.openai.dropdown` ids: `'gpt-5.6-sol#xhigh'`, `'gpt-5.6-sol#low'`, `'gpt-5.6-luna#xhigh'`
  - `MODELS.openai.fallback === ['gpt-5.6-sol#low', 'gpt-5.6-luna#none']` (no runtime consumer today — guard-test only; must stay valid)
  - `OpenAiReasoningEffort` includes `'max'` (Codex/Responses-API-only; `getOpenAiReasoningEffort` never returns it)
  - NOTE (validation-driven reorder): `CodexPreset` and the `CODEX` composite flip moved to Task 4, ATOMIC with the buildArgs split — otherwise the composite `CODEX.default` reaches `codex --model` argv un-split in the Task 3→4 commit window (falsified wire-safety invariant). This task must NOT touch the `CODEX` const.

- [ ] **Step 1: Update the behavioral tests first (failing)**

1a. `electron/llm/__tests__/OpenAiReasoningEffort.test.mjs`:
- Extend the import at line ~24 to also pull the registry helpers:

```js
import { getOpenAiReasoningEffort } from '../../../dist-electron/electron/llm/index.js';
import { MODELS, splitEffortSelector } from '../../../dist-electron/electron/llm/modelRegistry.js';
```

- Add to the `VALID` table (after the `'gpt-5.5'` row) — NO `minimal`, NO `max` (spike-verified: Chat Completions rejects both on 5.6):

```js
  // gpt-5.6 family (spike-verified 2026-07-24 against the live API):
  // Chat Completions accepts none/low/medium/high/xhigh; 'max' is 400-rejected
  // on ALL 5.6 tiers (max is Responses-API/Codex-only); 'minimal' not in enum.
  'gpt-5.6-sol': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gpt-5.6-terra': ['none', 'low', 'medium', 'high', 'xhigh'],
  'gpt-5.6-luna': ['none', 'low', 'medium', 'high', 'xhigh'],
```

- Replace the named test at ~lines 62-64 (`"default model gpt-5.4 uses 'low', ..."`) with:

```js
  test("registry default composite 'gpt-5.6-sol#low' round-trips to effort 'low'", () => {
    const { wireId, effort } = splitEffortSelector(MODELS.openai.default);
    assert.equal(wireId, 'gpt-5.6-sol');
    assert.equal(effort, 'low');
    assert.equal(getOpenAiReasoningEffort(wireId), 'low'); // generic gpt-5.x branch
  });

  test('every shipped OpenAI dropdown composite pins a 5.6-valid effort', () => {
    const valid56 = ['none', 'low', 'medium', 'high', 'xhigh'];
    for (const { id } of MODELS.openai.dropdown) {
      const { wireId, effort } = splitEffortSelector(id);
      assert.ok(valid56.includes(effort), `${id}: effort '${effort}' not Chat-Completions-valid for 5.6`);
      assert.equal(getOpenAiReasoningEffort(wireId), 'low', `${wireId} should resolve 'low' via generic branch`);
    }
    for (const id of MODELS.openai.fallback) {
      const { effort } = splitEffortSelector(id);
      assert.ok(valid56.includes(effort), `fallback ${id}: effort '${effort}' invalid`);
    }
  });
```

- Sweep the rest of the file (~lines 65-97 plus the header comment at line ~8) for any remaining assertion or prose that calls `gpt-5.4` "the default model" and update the wording (behavior-by-ID pins on literal `'gpt-5.4'` etc. stay — gpt-5.4 remains a real, valid API id).

1b. `electron/llm/__tests__/OpenAiMaxOutput.test.mjs`: in the 128000-cap table (~lines 55-85, rows for gpt-5.4/5.5), add:

```js
    assert.equal(getOpenAiMaxOutput('gpt-5.6-sol', 200000), 128000);
    assert.equal(getOpenAiMaxOutput('gpt-5.6-luna', 200000), 128000);
```
(Match the exact assertion style used by the adjacent gpt-5.4/5.5 rows — mirror whatever helper/loop the file uses.)

1c. `electron/llm/__tests__/modelRegistry.test.mjs`: the existing invariants (default-in-dropdown exact-string, fallback non-empty/unique, CODEX.default/fast/fastSpark-in-presets, GEMINI_ROLES-in-gemini-dropdown) must keep passing UNCHANGED — do not weaken them. `MODEL_ID_RE` (line ~34) applies only to hint keys and `GROQ_VISION_MODEL`; hints are empty, so no change is needed — verify by reading the test. Add at the end of the file (import `splitEffortSelector` alongside the existing dynamic registry import; `CODEX` is not needed by this test — its invariant test lands in Task 4):

```js
test("'#'-composite invariants: every shipped OpenAI dropdown effort is Chat-Completions-valid for 5.6", () => {
  const CHAT_56_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'];
  for (const { id } of MODELS.openai.dropdown) {
    const { effort } = splitEffortSelector(id);
    assert.ok(CHAT_56_EFFORTS.includes(effort), `openai dropdown ${id} carries invalid effort '${effort}'`);
  }
});
```
(The matching CODEX-preset invariant test lands in Task 4, together with the CODEX flip.)

- [ ] **Step 2: Run to verify the new assertions fail**

```bash
npm run build:electron && node --test electron/llm/__tests__/OpenAiReasoningEffort.test.mjs electron/llm/__tests__/OpenAiMaxOutput.test.mjs electron/llm/__tests__/modelRegistry.test.mjs
```
Expected: FAIL — new tests reference `splitEffortSelector` composites the registry doesn't ship yet (and `MODELS.openai.default` is still `'gpt-5.4'`). The OpenAiMaxOutput additions PASS already (`/\bgpt-5/` matches 5.6) — that's fine, they're regression pins.

- [ ] **Step 3: Flip the registry**

3a. `electron/llm/modelRegistry.ts` — update the `ModelChoice.id` doc comment (line ~31):

```ts
export interface ModelChoice {
  id: string;      // model selector ID. May be a '#'-composite carrying a reasoning
                   // effort (e.g. 'gpt-5.6-sol#low'); the WIRE id is the part before
                   // '#' — always route through splitEffortSelector() before any API call.
  name: string;    // human label for the UI, e.g. 'GPT 5.6 Sol (low)'
  desc?: string;   // optional short description shown alongside the name
}
```

3b. Replace the `openai` block of `MODELS` (~lines 56-60):

```ts
  openai: {
    default: 'gpt-5.6-sol#low',
    dropdown: [
      { id: 'gpt-5.6-sol#xhigh', name: 'GPT 5.6 Sol (xhigh)', desc: 'OpenAI' },
      { id: 'gpt-5.6-sol#low', name: 'GPT 5.6 Sol (low)', desc: 'OpenAI' },
      // xhigh, NOT max: Chat Completions 400-rejects 'max' on all 5.6 tiers
      // (spike-verified 2026-07-24). 'max' is Responses-API/Codex-CLI-only.
      { id: 'gpt-5.6-luna#xhigh', name: 'GPT 5.6 Luna (xhigh)', desc: 'OpenAI' },
    ],
    // No runtime consumer reads openai.fallback today (guard-test only) — keep it valid.
    fallback: ['gpt-5.6-sol#low', 'gpt-5.6-luna#none'],
  },
```

3c. Do NOT touch `CodexPreset`/`CODEX` here — the CODEX composite flip lands in Task 4, ATOMIC with the buildArgs split (validation-driven reorder; see the wire-safety note above the task list: flipping CODEX before the split puts a composite on the codex argv).

`CODEX`, `GEMINI_ROLES`, `GROQ_VISION_MODEL`, `EMBEDDINGS`, and the gemini/claude/groq/deepseek `MODELS` blocks: UNCHANGED in this task.

3e. `electron/llm/modelCapabilities.ts`:
- Line ~216 — widen the type:

```ts
// 'max' is accepted only by the Responses API (Codex CLI path); Chat Completions
// rejects it on every gpt-5.6 tier, so getOpenAiReasoningEffort never returns it.
export type OpenAiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
```
- In the `getOpenAiReasoningEffort` doc comment (~218-231), add one line to the per-family list:

```ts
//   - gpt-5.6 (sol/terra/luna)            → low       (valid: none/low/medium/high/xhigh; no minimal, no max)
```
- In the `getOpenAiMaxOutput` doc comment (~193-201), amend the first cap line to read `gpt-5 / 5.1 / 5.2 / 5.4 / 5.5 / 5.6 (+ variants) → 128000`.
- NO logic changes in either function: `'gpt-5.6-sol'` already resolves `'low'` (the `/\bgpt-5\.\d/` exclusion keeps it out of the `minimal` branch) and cap 128000 via `/\bgpt-5/` — the Step 1 tests pin both.

- [ ] **Step 4: Run the llm suite**

```bash
npm run build:electron && node --test 'electron/llm/__tests__/'*.test.mjs
```
Expected: PASS, including `modelCapabilitiesRegistryHint.test.mjs` (`getModelCapabilities(MODELS.openai.default, false).supportsImages` stays `true` — `'gpt-5.6-sol#low'` starts with `gpt-5`).

- [ ] **Step 5: Full regression + renderer typecheck**

Run the SUITE REGRESSION PROTOCOL (Global Constraints), plus:

```bash
npx tsc -p tsconfig.json
```
Expected: no NEW failing names vs the Task 1 baseline (CODEX is untouched in this task, so `CodexCliService.test.mjs`'s symbolic `DEFAULT_CODEX_CLI_CONFIG.model === CODEX.default` pin and `CodexCliHardening.test.mjs`'s literal `buildArgs('gpt-5.4', ...)` pins are unaffected). `tsc` clean. (The `modelUtilsModelRegistryRepoint` / `mainCodexDefaultsModelRegistryRepoint` guard runs move to Task 4 with the CODEX flip.)

- [ ] **Step 6: Commit**

```bash
git add electron/llm/modelRegistry.ts electron/llm/modelCapabilities.ts electron/llm/__tests__/modelRegistry.test.mjs electron/llm/__tests__/OpenAiReasoningEffort.test.mjs electron/llm/__tests__/OpenAiMaxOutput.test.mjs
git commit -m "feat(models): gpt-5.6 composite registry for MODELS.openai (Sol/Luna with pinned efforts)"
```

---

### Task 4: Codex CLI — CODEX registry flip + composite split in buildArgs + 'max' effort option

VALIDATION-DRIVEN SCOPE: the `CodexPreset`/`CODEX` registry flip lives HERE (not Task 3) so composites land ATOMICALLY with the argv split — flipping first was proven to put `codex --model gpt-5.6-sol#low` un-split on the wire in the intermediate commit.

**Files:**
- Modify: `electron/llm/modelRegistry.ts` (`CodexPreset` interface after `ModelChoice` ~31; `CODEX` const ~102-117)
- Modify: `electron/services/CodexCliService.ts` (types ~13-17, import ~5, `buildArgs` ~122-166)
- Modify: `electron/services/SettingsManager.ts` (~line 21)
- Modify: `src/components/settings/AIProvidersSettings.tsx` (line ~9; placeholders ~961-978)
- Test (modify): `electron/services/__tests__/CodexCliService.test.mjs`, `electron/llm/__tests__/modelRegistry.test.mjs`

**Interfaces:**
- Consumes: `splitEffortSelector` from `../llm/modelRegistry` (Task 1). Composite preset ids arrive in `buildArgs` untouched: UI stores `codex-cli:gpt-5.6-sol#xhigh` → `LLMHelper.getSelectedCodexCliModel` strips only the `codex-cli:` prefix → `options.model` is the composite.
- Produces: `export interface CodexPreset extends ModelChoice { effort?: string }`; `CODEX.default === 'gpt-5.6-sol#low'`, `CODEX.fast === 'gpt-5.6-luna#max'`, `CODEX.fastSpark === 'gpt-5.6-luna#max'`, presets = Sol(xhigh)/Sol(low)/Luna(max) with `effort` fields matching their id suffixes; `buildArgs('gpt-5.6-luna#max')` emits `--model gpt-5.6-luna` and `-c model_reasoning_effort="max"`; a composite effort OVERRIDES the `modelReasoningEffort` option; `CodexModelReasoningEffort` = `'low' | 'medium' | 'high' | 'xhigh' | 'max'`. The renderer dropdown gains a "Max" option automatically (labels are derived from the array).

- [ ] **Step 1: Write the failing tests**

In `electron/services/__tests__/CodexCliService.test.mjs`, add a new `describe` block after the existing `buildArgs` tests (~after line 141). Match the file's existing import style — it already imports the compiled `CodexCliService` and dynamically imports `CODEX` from the compiled registry (line ~14-17):

```js
describe('buildArgs — composite model ids ("#effort")', () => {
  test('splits the composite: --model gets the wire id only', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-luna#max');
    const mi = args.indexOf('--model');
    assert.notEqual(mi, -1);
    assert.equal(args[mi + 1], 'gpt-5.6-luna');
    assert.ok(!args.includes('gpt-5.6-luna#max'), 'composite must never reach argv');
  });

  test('composite effort is emitted and overrides the standalone setting', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol#xhigh', [], 'read-only', undefined, 'low');
    assert.ok(args.includes('model_reasoning_effort="xhigh"'));
    assert.ok(!args.includes('model_reasoning_effort="low"'));
  });

  test("standalone 'max' still applies when the id has no suffix", () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol', [], 'read-only', undefined, 'max');
    assert.ok(args.includes('model_reasoning_effort="max"'));
  });

  test('unknown composite effort is ignored; standalone setting wins', () => {
    const args = CodexCliService.buildArgs('gpt-5.6-sol#banana', [], 'read-only', undefined, 'high');
    const mi = args.indexOf('--model');
    assert.equal(args[mi + 1], 'gpt-5.6-sol');
    assert.ok(args.includes('model_reasoning_effort="high"'));
    assert.ok(!args.some((a) => a.includes('banana')));
  });

  test("every shipped CODEX preset builds a valid argv (wire id + its pinned effort)", () => {
    for (const preset of CODEX.presets) {
      const args = CodexCliService.buildArgs(preset.id);
      const mi = args.indexOf('--model');
      assert.ok(!String(args[mi + 1]).includes('#'), `${preset.id}: wire id must not contain '#'`);
      assert.ok(args.includes(`model_reasoning_effort="${preset.effort}"`), `${preset.id}: effort must be emitted`);
    }
  });

  test("normalizeConfig accepts 'max' for the standalone setting", () => {
    assert.equal(CodexCliService.normalizeConfig({ modelReasoningEffort: 'max' }).modelReasoningEffort, 'max');
  });
});
```

Also add to `electron/llm/__tests__/modelRegistry.test.mjs`, after the dropdown-composite invariant test added in Task 3 (import `CODEX` alongside the existing registry imports if not already there — it is, at line ~24):

```js
test("CODEX preset invariants: efforts valid for the Responses API and effort fields mirror id suffixes", () => {
  const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']; // Codex CLI uses the Responses API: max IS valid
  for (const preset of CODEX.presets) {
    const { effort } = splitEffortSelector(preset.id);
    assert.equal(preset.effort, effort, `CODEX preset ${preset.id}: effort field must mirror the '#' suffix`);
    assert.ok(CODEX_EFFORTS.includes(effort), `CODEX preset ${preset.id} carries invalid effort '${effort}'`);
  }
});
```

- [ ] **Step 2: Run to verify failure**

```bash
npm run build:electron && node --test electron/services/__tests__/CodexCliService.test.mjs electron/llm/__tests__/modelRegistry.test.mjs
```
Expected: FAIL — the new CodexCliService block fails (`--model` receives the composite; `'max'` dropped by `normalizeConfig`), and the new CODEX-preset invariant fails (presets are still the old non-composite ids without `effort` fields). Pre-existing tests pass, including the argv-ordering pin (`args[len-2]==='--model'` — that pin uses `'gpt-5.4'`, no suffix, no trailing effort flag).

- [ ] **Step 3: Implement**

3a0. `electron/llm/modelRegistry.ts` — the CODEX composite flip (moved here from Task 3 so it lands atomically with the argv split below). Add `CodexPreset` right after the `ModelChoice` interface:

```ts
/** A Codex CLI preset: a selectable model combo whose id may pin a reasoning effort. */
export interface CodexPreset extends ModelChoice {
  effort?: string; // mirrors the '#' suffix of `id` for direct access; guard-tested in sync
}
```

Then replace the `CODEX` const (~lines 102-117). Old gpt-5.5 / gpt-5.3-codex / gpt-5.3-codex-spark presets are dropped (gpt-5.3-codex is deprecated for ChatGPT sign-in). Codex CAN use `max` (Responses API):

```ts
// ── Codex CLI presets ──
// presets is CodexPreset[] so each combo carries its pinned reasoning effort.
// Codex CLI talks to the Responses API, where 'max' IS a valid effort
// (spike-verified 2026-07-24: codex 0.145.0 -c model=gpt-5.6-luna
// -c model_reasoning_effort=max works end-to-end).
// Requires codex CLI >=0.145.0 (validated 2026-07-24: effort 'max' needs
// >=0.144.1, correct gpt-5.6 metadata >=0.144.6; older CLIs fail with a
// visible codex error — no version probe in the app).
export const CODEX = {
  default: 'gpt-5.6-sol#low',
  fast: 'gpt-5.6-luna#max',
  // Named field (not presets[2].id) so consumers of the fastest Codex CLI
  // tier don't depend on preset array ordering staying stable. The old
  // spark tier (gpt-5.3-codex-spark) is retired; Luna@max is the fast tier.
  fastSpark: 'gpt-5.6-luna#max',
  presets: [
    { id: 'gpt-5.6-sol#xhigh', name: 'GPT 5.6 Sol (xhigh)', effort: 'xhigh' },
    { id: 'gpt-5.6-sol#low', name: 'GPT 5.6 Sol (low)', effort: 'low' },
    { id: 'gpt-5.6-luna#max', name: 'GPT 5.6 Luna (max)', effort: 'max' },
  ] as CodexPreset[],
};
```
(Match the file's existing `──` separator-comment width when writing the header line. Zero-import invariant still holds — pure data.)

3a. `electron/services/CodexCliService.ts` line ~5: `CODEX` is already imported, and `electron/services/__tests__/CodexCliServiceModelRegistryRepoint.test.mjs` (lines ~40-44) pins the exact single-symbol import shape with `/import\s*\{\s*CODEX\s*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/` — so do NOT merge `splitEffortSelector` into those braces. Leave the `{ CODEX }` import untouched and add a SEPARATE statement immediately below it:

```ts
import { splitEffortSelector } from '../llm/modelRegistry';
```

(the pin is a presence regex, so a second import from the same module breaks nothing — verified against every assertion in that test file).

3b. Lines ~13 and ~17:

```ts
export type CodexModelReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
// ...
export const CODEX_MODEL_REASONING_EFFORTS: readonly CodexModelReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
```

3c. In `buildArgs` (~line 122): first line of the body, before the `const args = [` literal, add:

```ts
    // '#'-composite preset ids pin a reasoning effort (e.g. 'gpt-5.6-luna#max').
    // Only the wire id goes to --model; a valid pinned effort overrides the
    // standalone modelReasoningEffort setting.
    const { wireId, effort } = splitEffortSelector(model);
```

Change the `--model` tail of the array literal (~135-136) from `'--model', model,` to:

```ts
      '--model',
      wireId,
```

Replace the effort block (~141-143):

```ts
    if (modelReasoningEffort) {
      args.push('-c', `model_reasoning_effort="${modelReasoningEffort}"`);
    }
```
with:

```ts
    const presetEffort = effort && (CODEX_MODEL_REASONING_EFFORTS as readonly string[]).includes(effort)
      ? (effort as CodexModelReasoningEffort)
      : undefined;
    const effectiveEffort = presetEffort ?? modelReasoningEffort;
    if (effectiveEffort) {
      args.push('-c', `model_reasoning_effort="${effectiveEffort}"`);
    }
```

3d. `electron/services/SettingsManager.ts` line ~21:

```ts
  codexCliModelReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
```

3e. `src/components/settings/AIProvidersSettings.tsx` line ~9 (renderer duplicate — MUST land in the same commit or `'max'` silently snaps back to "None" on save via `normalizeConfig` round-trip):

```tsx
const CODEX_MODEL_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
```
The dropdown at ~992-1004 derives its labels (`e.charAt(0).toUpperCase() + e.slice(1)` → "Max") — no other UI edit needed for the option.

3f. Same file, update the two `CodexCliModelField` placeholders (~965 and ~974) to match the new presets, keeping the exemption comments (verbatim comment text, em-dash is U+2014):

```tsx
                            /* placeholder is illustrative hint text, not a config default — exempt from modelRegistry */
                            placeholder="gpt-5.6-sol#low"
```
and
```tsx
                            /* placeholder is illustrative hint text, not a config default — exempt from modelRegistry */
                            placeholder="gpt-5.6-luna#max"
```

3g. `src/utils/modelUtils.ts`: NO change — the preset shape only gained an optional field; the pinned `.map((m) => ({ id: m.id, name: m.name }))` derivation stands.

3h. Consumer sweep (verify, don't assume): `grep -rn "CODEX\.\(default\|fast\|fastSpark\)\|codexCliModel\b" electron/ src/ --include='*.ts' --include='*.tsx'`. Every hit must either (a) end at `CodexCliService.buildArgs` (now splits) or (b) be display/storage only. Known hits: `electron/main.ts:980-981` (boot fallbacks → config → buildArgs ✓), `CodexCliService.ts:80-81` (defaults → buildArgs ✓), `AIProvidersSettings.tsx:179` (UI state ✓), `electron/services/screen/VisionProviderRegistry.ts:171-177` reads `codexCliModel` from credentials — READ that region: if the model string is passed to `CodexCliService`/`buildArgs` it is covered; if it is only display metadata, fine; if it hits any other wire, add a `splitEffortSelector` split there in the same style and note it in the commit body.

- [ ] **Step 4: Run tests**

```bash
npm run build:electron && node --test electron/services/__tests__/CodexCliService.test.mjs electron/services/__tests__/CodexCliHardening.test.mjs electron/services/__tests__/CodexCliServiceModelRegistryRepoint.test.mjs electron/llm/__tests__/modelRegistry.test.mjs
npm run typecheck:electron && npx tsc -p tsconfig.json
```
Expected: all PASS (repoint test pins `model: CODEX.default` / `fastModel: CODEX.fast` symbols AND the exact `{ CODEX }` import shape — both untouched because `splitEffortSelector` arrives via its own separate import statement per 3a; `tsc` clean — `CodexPreset extends ModelChoice`, so `CODEX_CLI_MODEL_PRESETS`'s `.map((m) => ({ id: m.id, name: m.name }))` in `src/utils/modelUtils.ts:50` compiles untouched).

Then run the uncovered source-text guards that pin CODEX symbols:

```bash
node --test src/utils/__tests__/modelUtilsModelRegistryRepoint.test.mjs electron/__tests__/mainCodexDefaultsModelRegistryRepoint.test.mjs
```
Expected: PASS (neither pins the preset VALUES, only the derivation expression / `CODEX.default`/`CODEX.fastSpark` symbol usage).

- [ ] **Step 5: Full covered suite**

Run the SUITE REGRESSION PROTOCOL (Global Constraints).
Expected: no NEW failing names vs the Task 1 baseline.

- [ ] **Step 6: Commit**

```bash
git add electron/llm/modelRegistry.ts electron/llm/__tests__/modelRegistry.test.mjs electron/services/CodexCliService.ts electron/services/SettingsManager.ts src/components/settings/AIProvidersSettings.tsx electron/services/__tests__/CodexCliService.test.mjs
git commit -m "feat(codex): flip CODEX presets to gpt-5.6 composites; honor '#'-pinned efforts in buildArgs; add 'max' effort option"
```

---

### Task 5: OpenAI becomes the out-of-box default (Gemini demoted, kept)

**Files:**
- Modify: `electron/services/CredentialsManager.ts` (~11, ~310-316)
- Modify: `electron/ipcHandlers.ts` (~4055)
- Modify: `src/components/settings/AIProvidersSettings.tsx` (~184)
- Modify: `src/components/IagoInterface.tsx` (~222 area, ~1300)
- Modify tests: `electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs`, `electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs`, `src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs`, `src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs`

**Interfaces:**
- Consumes: `MODELS` from the registry (Task 3 values). All four sites are pre-hydration/fallback defaults — the composite id round-trips byte-identical through `set-default-model` → CredentialsManager → `setModel` → `model-changed` broadcast, and the Task 2 split strips it at the wire.
- Produces: fresh installs (no stored key/model) default to `MODELS.openai.default` (`'gpt-5.6-sol#low'`). No Gemini cascade/rung is removed anywhere.

- [ ] **Step 1: Update the guard tests first (failing)**

1a. `electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs` — replace the three assertions at ~lines 37-58 (keep the fourth, `no live literal gemini-3.1-flash-lite`, and update the header comment block ~3-18 to describe the new invariant):

```js
  test("imports MODELS from '../llm/modelRegistry'", () => {
    assert.match(
      src,
      /import\s*\{[^}]*\bMODELS\b[^}]*\}\s*from\s*['"]\.\.\/llm\/modelRegistry['"]/,
      "expected an import of MODELS from '../llm/modelRegistry'"
    );
  });

  test('getDefaultModel() fallback references MODELS.openai.default, not a literal ID', () => {
    assert.match(
      src,
      /return this\.credentials\.defaultModel \|\| MODELS\.openai\.default;/
    );
  });

  test('low-latency OpenAI-default rationale comment is preserved', () => {
    assert.match(src, /Default to GPT 5\.6 Sol \(low\): ~0\.9-1\.2s median first-token/);
  });
```

1b. `src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs` — change the pinned regex at ~45-50 to:

```js
      /const \[defaultModel, setDefaultModel\] = useState<string>\(MODELS\.openai\.default\);/
```
and update the test name/header prose accordingly (the `doesNotMatch` sweeps at ~52-56 stay).

1c. `electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs` — this file pins the `get-default-model` error pair (`console.error` line adjacent to `return { model: GEMINI_ROLES.flash };`, ~lines 63-68). Update that regex to expect `MODELS\.openai\.default`:

```js
      /console\.error\('Error getting default model:', error\);\s*return \{ model: MODELS\.openai\.default \};/
```
Read the whole file while there and adjust any other assertion that names `GEMINI_ROLES.flash` for this handler.

1d. `src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs` — add two new tests at the end of the existing `describe` (the file does not currently guard line 1300 at all):

```js
  test('pre-hydration currentModel state is registry-derived, not a literal', () => {
    assert.match(
      src,
      /const \[currentModel, setCurrentModel\] = useState<string>\(MODELS\.openai\.default\);/
    );
  });

  test('the stale gemini-3-flash-preview literal is gone', () => {
    assert.doesNotMatch(src, /gemini-3-flash-preview/);
  });
```

- [ ] **Step 2: Run to verify failure**

```bash
node --test electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs
```
Expected: FAIL (all four, on the new/changed assertions).

- [ ] **Step 3: Implement the four repoints**

3a. `electron/services/CredentialsManager.ts`: run `grep -n "GEMINI_ROLES" electron/services/CredentialsManager.ts`. If the only hits are the import (line ~11) and `getDefaultModel` (~315), replace the import with `import { MODELS } from '../llm/modelRegistry';`. If GEMINI_ROLES has other live uses, keep it: `import { GEMINI_ROLES, MODELS } from '../llm/modelRegistry';` (the updated test regex from Step 1a accepts either form). Then replace `getDefaultModel` (~310-316):

```ts
    public getDefaultModel(): string {
        // Default to GPT 5.6 Sol (low): ~0.9-1.2s median first-token on Chat
        // Completions (measured 2026-07-24) — the low-latency interactive
        // target. Other providers remain user-selectable, and Gemini stays in
        // every cross-provider fallback ladder as the safety net.
        return this.credentials.defaultModel || MODELS.openai.default;
    }
```

3b. `electron/ipcHandlers.ts` ~4055 (inside the `get-default-model` handler's catch; `MODELS` already imported at line 19):

```ts
      return { model: MODELS.openai.default };
```

3c. `src/components/settings/AIProvidersSettings.tsx` ~184:

```tsx
    const [defaultModel, setDefaultModel] = useState<string>(MODELS.openai.default);
```

3d. `src/components/IagoInterface.tsx`: the file's `modelUtils` import at line ~222 is regex-pinned to EXACTLY two symbols — do NOT touch it. Add a separate import on the next line (precedent: `AIProvidersSettings.tsx:4` imports the registry directly):

```tsx
import { MODELS } from '../../electron/llm/modelRegistry';
```
and at ~1300 replace the orphan literal (`'gemini-3-flash-preview'` exists nowhere in the registry — it is dead):

```tsx
  const [currentModel, setCurrentModel] = useState<string>(MODELS.openai.default);
```

3e. KEEP-check (do not skip): `grep -n "streamGeminiTextCascade\|GEMINI_FLASH_LITE_MODEL\|GEMINI_ROLES" electron/LLMHelper.ts | head -30` — confirm no Gemini rung/cascade was touched by this task (this task edits no LLMHelper lines at all).

- [ ] **Step 4: Run tests**

```bash
node --test electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs
npm run typecheck:electron && npx tsc -p tsconfig.json
```
Expected: all PASS.

- [ ] **Step 5: Covered suite regression**

Run the SUITE REGRESSION PROTOCOL (Global Constraints).
Expected: no NEW failing names vs the Task 1 baseline.

- [ ] **Step 6: Commit**

```bash
git add electron/services/CredentialsManager.ts electron/ipcHandlers.ts src/components/settings/AIProvidersSettings.tsx src/components/IagoInterface.tsx electron/services/__tests__/CredentialsManagerModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs
git commit -m "feat(defaults): OpenAI gpt-5.6-sol#low is the out-of-box default; Gemini demoted to fallback"
```

---

### Task 6: OpenAI rung in the meeting-summary ladder

**Files:**
- Modify: `electron/LLMHelper.ts` — `generateMeetingSummary` (~5326-5524; insertion point between the Groq rung's closing brace ~5436 and `const contents = ...` ~5438)
- Test (create): `electron/llm/__tests__/MeetingSummaryOpenAiRung.test.mjs`

**Interfaces:**
- Consumes: `this.generateWithOpenai(userMessage, systemPrompt?, imagePaths?, modelId?)` — 4th param is the per-rung model override; it splits composites internally (Task 2) and already calls `assertOutboundScopes('openai', ...)`. `OPENAI_MODEL` module const (= `MODELS.openai.default` = `'gpt-5.6-sol#low'`). NOTE: the ladder is hand-rolled straight-line code; `generateWithFallback` is a Gemini-only proxy helper and is NOT used here — copy the Gemini Flash-Lite rung's ×3 linear-backoff shape instead.
- Produces: summaries succeed with only an OpenAI key configured (no Gemini key). Gemini rungs remain, after OpenAI.

- [ ] **Step 1: Write the failing source-text test**

Create `electron/llm/__tests__/MeetingSummaryOpenAiRung.test.mjs`:

```js
// Guard: generateMeetingSummary must try OpenAI after Groq and before the
// Gemini rungs, so post-call summaries work without a Gemini key. Source-text
// test (repoint style) because the ladder is hand-rolled straight-line code.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '..', '..', 'LLMHelper.ts'), 'utf8');

describe('generateMeetingSummary OpenAI rung', () => {
  test('OpenAI rung sits between the Groq rung and the Gemini Flash-Lite rung', () => {
    const groq = src.indexOf('Attempting Groq for summary');
    const openai = src.indexOf('Attempting OpenAI for summary');
    const flashLite = src.indexOf('Attempting Gemini Flash-Lite for summary');
    assert.ok(groq !== -1, 'Groq rung marker missing');
    assert.ok(openai !== -1, 'OpenAI rung marker missing');
    assert.ok(flashLite !== -1, 'Gemini Flash-Lite rung marker missing');
    assert.ok(groq < openai && openai < flashLite, 'rung order must be Groq -> OpenAI -> Gemini');
  });

  test('the rung uses the registry default via OPENAI_MODEL, gated on the client', () => {
    const rung = src.slice(src.indexOf('Attempting OpenAI for summary') - 400, src.indexOf('Attempting Gemini Flash-Lite for summary'));
    assert.ok(rung.includes('this.openaiClient'), 'rung must be gated on openaiClient');
    assert.ok(
      rung.includes('generateWithOpenai(`Context:\\n${context}`, systemPrompt, undefined, OPENAI_MODEL)'),
      'rung must call generateWithOpenai with the OPENAI_MODEL override'
    );
  });
});
```

- [ ] **Step 2: Run to verify failure**

```bash
node --test electron/llm/__tests__/MeetingSummaryOpenAiRung.test.mjs
```
Expected: FAIL — `OpenAI rung marker missing`.

- [ ] **Step 3: Implement the rung**

Insert between the Groq rung's closing `}` (the `else { if (tokenCount >= 100000) ... }` block, ~5436) and `const contents = [{ text: ... }];` (~5438):

```ts
    // ATTEMPT: OpenAI gpt-5.6 Sol @ low — inserted before the Gemini cascade so
    // post-call summaries work without a Gemini key. 3 attempts with linear
    // backoff, mirroring the Gemini Flash-Lite rung below.
    if (this.openaiClient && !this.isLocalOnlyMode) {
      console.log(`[LLMHelper] Attempting OpenAI for summary...`);
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const text = await this.withTimeout(
            this.generateWithOpenai(`Context:\n${context}`, systemPrompt, undefined, OPENAI_MODEL),
            60000,
            `OpenAI Summary (Attempt ${attempt})`
          );
          if (text.trim().length > 0) {
            console.log(`[LLMHelper] ✅ OpenAI summary generated successfully (Attempt ${attempt}).`);
            return this.processResponse(text);
          }
        } catch (e: any) {
          console.warn(`[LLMHelper] ⚠️ OpenAI summary attempt ${attempt}/3 failed: ${e.message}`);
          if (attempt < 3) {
            await new Promise(r => setTimeout(r, 1000 * attempt)); // Linear backoff
          }
        }
      }
    }
```

Also update the two stale comments so the documented ladder matches reality:
- The method doc comment (~5326-5333) — replace the `Strategy:` list with:

```ts
   * Strategy:
   * 0. Custom / cURL Provider (if user selected one — always takes priority)
   * 1. Codex CLI (if enabled)
   * 2. Groq (if context text < 100k tokens approx)
   * 3. OpenAI gpt-5.6 Sol @ low (Retry 3x) — works without a Gemini key
   * 4. Gemini Flash-Lite (3x) → Flash (3x) → Pro (5x)
   */
```
- The empty-context guard comment (~5338-5340) names the chain `(Codex → Groq → Gemini Flash-Lite → Flash → Pro)` — change to `(Codex → Groq → OpenAI → Gemini Flash-Lite → Flash → Pro)`.

- [ ] **Step 4: Run tests**

```bash
node --test electron/llm/__tests__/MeetingSummaryOpenAiRung.test.mjs
npm run typecheck:electron
```
Then run the SUITE REGRESSION PROTOCOL (Global Constraints).
Expected: rung test + typecheck PASS; no NEW failing names vs the Task 1 baseline.

- [ ] **Step 5: Commit**

```bash
git add electron/LLMHelper.ts electron/llm/__tests__/MeetingSummaryOpenAiRung.test.mjs
git commit -m "feat(summary): insert OpenAI rung before Gemini cascade in generateMeetingSummary"
```

---

### Task 7: Stragglers — vision metadata, key-test probe, discovery filter

**Files:**
- Modify: `electron/services/screen/VisionProviderRegistry.ts` (~68)
- Modify: `electron/ipcHandlers.ts` (~3825-3836)
- Modify: `electron/utils/modelFetcher.ts` (~50-58)
- Modify tests: `electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs`, `electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs` (probe pins, if any), `electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs`

**Interfaces:**
- Consumes: `MODELS.openai.default` (already imported in `VisionProviderRegistry.ts:22`).
- Produces: no live `'gpt-4o'`/`'gpt-4o-mini'` chat-model reference outside tests/STT/user-facing cURL example copy; discovery filter returns only `/gpt-[5-9]/` matches.

- [ ] **Step 1: Update/add guard tests first (failing)**

1a. `electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs` currently asserts five `modelId:` fields but NOT the openai one (that gap is how `'gpt-4o'` survived). Add alongside the existing modelId assertions, matching their style:

```js
  test('openai builder modelId references MODELS.openai.default, not a literal', () => {
    assert.match(src, /modelId:\s*MODELS\.openai\.default,/);
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /modelId:\s*['"`]gpt-4o['"`]/);
  });
```

1b. `electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs` — add:

```js
  test('OpenAI discovery filter allows only gpt-5.x+ (gpt-4o and o1/o3/o4 allowances removed)', () => {
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /includes\(\s*['"`]gpt-4o['"`]\s*\)/, 'gpt-4o allowance must be gone');
    assert.doesNotMatch(noComments, /\^o\[134\]/, 'o1/o3/o4 allowance must be gone');
    assert.match(src, /\/gpt-\[5-9\]\/\.test\(id\)/, 'gpt-5..9 allowance must remain');
  });
```
(If this file lacks a `stripComments` helper, copy the identical one every repoint test defines.)

1c. `electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs` — read it; if any assertion pins the OpenAI probe (`gpt-4o-mini`), update it to the new probe body below; if none exists, add:

```js
  test("OpenAI key-test probe targets gpt-5.6-luna with reasoning_effort 'none'", () => {
    assert.match(src, /model:\s*'gpt-5\.6-luna',\s*messages:\s*\[\{ role: 'user', content: 'Hello' \}\],\s*reasoning_effort:\s*'none',/);
    const noComments = stripComments(src);
    assert.doesNotMatch(noComments, /['"`]gpt-4o-mini['"`]/);
  });
```

- [ ] **Step 2: Run to verify failure**

```bash
node --test electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs
```
Expected: the three new/updated tests FAIL; the rest pass.

- [ ] **Step 3: Implement**

3a. `electron/services/screen/VisionProviderRegistry.ts` ~68 (matches siblings' registry-import style; `MODELS` already imported):

```ts
    modelId: MODELS.openai.default, // metadata for logs/UI only — vision calls route through LLMHelper, which splits '#'-composites
```

3b. `electron/ipcHandlers.ts` ~3825-3836 — replace the OpenAI probe branch body:

```ts
        } else if (provider === 'openai') {
          // Model ID here is a fixed connectivity-probe target, not a swappable
          // selection default -- exempted from modelRegistry repoint (same
          // rationale as the Gemini URL probe above). Probe gpt-5.6-luna with
          // reasoning_effort 'none' — the cheapest valid call in the family
          // this app now targets (live-verified 2026-07-24). NOTE: gpt-5.6
          // needs API usage tier 1+; free-tier keys get model_not_found here,
          // which correctly surfaces as a failed key test.
          response = await axios.post(
            'https://api.openai.com/v1/chat/completions',
            {
              model: 'gpt-5.6-luna',
              messages: [{ role: 'user', content: 'Hello' }],
              reasoning_effort: 'none',
            },
            {
              headers: { Authorization: `Bearer ${apiKey}` },
              timeout: 15000,
            },
          );
```
Keep the Gemini probe's exemption comment at ~3799-3801 as-is (it governs the Gemini branch).

3c. `electron/utils/modelFetcher.ts` ~50-58 — replace the filter body:

```ts
    // Only include gpt-5.x+ chat models — deliberate product steering toward
    // the gpt-5.6-era families this app targets (2026-07-24). The old gpt-4o
    // and o1/o3/o4 allowances are removed: o1 and o4-mini shut down 2026-10-23
    // (per OpenAI's deprecations page); base gpt-4o/gpt-4o-mini remain LIVE
    // API ids (kept valid for user-typed models) but are no longer surfaced
    // in discovery. '#'-composites never appear here: live API ids only.
    const filtered = models.filter((m: any) => {
        const id = (m.id || '').toLowerCase();
        return /gpt-[5-9]/.test(id);
    });
```

- [ ] **Step 4: Run tests**

```bash
node --test electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs electron/services/__tests__/VisionProviderRegistryOrder.test.mjs electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs
npm run typecheck:electron
```
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add electron/services/screen/VisionProviderRegistry.ts electron/ipcHandlers.ts electron/utils/modelFetcher.ts electron/services/__tests__/VisionProviderRegistryModelRegistryRepoint.test.mjs electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs
git commit -m "fix(models): retire gpt-4o-era stragglers (vision metadata, key probe, discovery filter)"
```

---

### Task 8: Full verification sweep

**Files:**
- No source changes expected. Fix-forward anything this sweep uncovers (small fixes fold into this task; anything structural goes back to the owning task's pattern).

**Interfaces:**
- Consumes: everything above.
- Produces: green full gate in WSL; a clean literal sweep. (Windows `npm run dist` + install + `npm run test:fixture-smoke` acceptance happens manually afterward, per AGENTS.md — NOT in this plan.)

- [ ] **Step 1: Typechecks**

```bash
npm run typecheck:electron
npx tsc -p tsconfig.json
```
Expected: both clean.

- [ ] **Step 2: Full covered suite** (~1-2 min; do NOT run plain `npm test` — it never exits)

Run the SUITE REGRESSION PROTOCOL (Global Constraints).
Expected: no NEW failing names vs the Task 1 baseline (main carries ~120 pre-existing failures — they are NOT this migration's concern), and the separately-run `IntelligenceEngineScreenContext.test.mjs` passes.

- [ ] **Step 3: All uncovered source-text guard tests** (npm test's globs skip these — run explicitly)

```bash
node --test \
  electron/__tests__/ipcHandlersModelRegistryRepoint.test.mjs \
  electron/__tests__/IntelligenceManagerModelRegistryRepoint.test.mjs \
  electron/__tests__/mainCodexDefaultsModelRegistryRepoint.test.mjs \
  electron/utils/__tests__/modelFetcherModelRegistryRepoint.test.mjs \
  electron/rag/__tests__/EmbeddingProvidersModelRegistryRepoint.test.mjs \
  src/utils/__tests__/modelUtilsModelRegistryRepoint.test.mjs \
  src/components/__tests__/IagoInterfaceModelRegistryRepoint.test.mjs \
  src/components/settings/__tests__/AIProvidersSettingsModelRegistryRepoint.test.mjs
```
Expected: PASS (8 files).

- [ ] **Step 4: Literal sweep**

```bash
grep -rn "gemini-3-flash-preview" electron/ src/ --include='*.ts' --include='*.tsx' ; \
grep -rn "'gpt-5\.4'\|\"gpt-5\.4\"" electron/ src/ --include='*.ts' --include='*.tsx' ; \
grep -rn "'gpt-4o\b\|\"gpt-4o\b" electron/ src/ --include='*.ts' --include='*.tsx'
```
Expected remaining hits ONLY: comments; `electron/audio/OpenAIStreamingSTT.ts` (STT — out of scope, untouched); `src/components/settings/AIProvidersSettings.tsx:~1241` (user-facing cURL example copy — untouched); `electron/llm/modelCapabilities.ts` open-world resolver branches for gpt-4o (still valid API ids for user-typed models — keep). Any OTHER live hit is a missed straggler: fix it in the pattern of Task 5/7 before committing.

- [ ] **Step 5: Scratch-file check + final commit (only if Step 1-4 required fixes)**

```bash
git status --short   # must show no untracked scratch/spike files
git add -A -- ':!.env' && git commit -m "chore(models): verification sweep fixes for gpt-5.6 migration"
```
If nothing changed, skip the commit.

---

## Self-Review Notes (spec → task map)

| Spec section | Covering task(s) |
|---|---|
| §1 Model registry (default/dropdown/fallback composites, `splitEffortSelector`, CODEX presets w/ effort, drop 5.3/5.5 presets, EMBEDDINGS+GEMINI_ROLES unchanged) | Tasks 1, 3 (MODELS.openai), 4 (CODEX — validation-driven reorder, atomic with the argv split) |
| §2 Composite parsing at the wire (`openaiReasoningParam`, 3 body sites, routing survey, capabilities: 5.6→'low', `'max'` in type, 128000 cap) + gpt-5.6 temperature gate (`openAiSupportsCustomTemperature`; validation-verified 400 on temperature != 1) | Tasks 2, 3 |
| §3 Vision `detail: 'high'` (OpenAI-bound sites only — verified: 2378 & 4289; 4067 is Groq, 2453/4240 LiteLLM) | Task 2 |
| §4 Codex CLI effort passthrough + 'max' dropdown + preset derivation + placeholder comments | Task 4 |
| §5 OpenAI default / Gemini demoted-not-deleted (CredentialsManager, ipcHandlers 4055, AIProvidersSettings 184, IagoInterface 1300; all Gemini rungs kept) | Task 5 |
| §6 Meeting-summary OpenAI rung before Gemini | Task 6 |
| §7 Stragglers (VisionProviderRegistry, key probe, modelFetcher filter; composites never come from the API listing — filter semantics unchanged) | Task 7 |
| §8 Tests (valid-set table, default-in-dropdown w/ composites, MODEL_ID_RE hint-key-only verification, repoint updates, GEMINI_ROLES guards intact) | Tasks 1-7 inline (TDD) + Task 8 sweep |
| STT out of scope; embeddingSpace frozen keys; no dist/start; commit style | Global Constraints |

No stubs/mocks stand in for required behavior: every user-facing requirement lands as production code in Tasks 2-7 with behavioral tests (compiled-module) where the repo's conventions allow, and source-text guard tests (the repo's established repoint pattern) where code paths only execute inside the Electron runtime. Final end-user acceptance (Windows build + fixture smoke) is the repo's standing manual gate per AGENTS.md and is explicitly out of this WSL plan's scope — not a deferral of any spec item.

### Stage-2 load-bearing validation adjustments (2026-07-24)

Ledger: `.worktrees/.the-usual-logs/gpt-5-6-model-config/load-bearing-ledger.md`. Falsified-and-fixed: WSL `npm test` never terminates and main carries ~120 pre-existing failures (→ Suite Regression Protocol); gpt-5.6 rejects non-default `temperature` (→ Task 2 gate); the CODEX flip in Task 3 would have put a composite on the codex argv before Task 4's split (→ flip moved to Task 4); the Task 7 retirement-date comments were wrong (→ rewritten to official deprecations-page facts); gpt-5.6 needs API tier 1+ (→ probe comment notes it); Codex CLI < 0.144.1 lacks `max` (→ >=0.145.0 documented in the CODEX comment, no version probe).

Accepted residuals (deliberate, validated decisions — do not "fix" during implementation): raw composite ids are visible in a few cosmetic surfaces (`HelpSettings.tsx:1166` shows `gpt-5.6-sol#low`; `prettifyModelId` renders `Codex CLI (Gpt 5.6 Sol#Low)` and the no-key Active Model as `Gpt 5.6 Sol#Low`) — accepted over a split-at-setModel redesign or editing the frozen `modelUtils.ts`; `VisionProviderRegistry.ts:171-177` reads `codexCliModel` from CredentialsManager though it persists in SettingsManager (likely always `undefined`, metadata-only — pre-existing latent bug, OUT OF SCOPE); the Groq summary rung has no outbound-scope assert (pre-existing asymmetry, out of scope).
