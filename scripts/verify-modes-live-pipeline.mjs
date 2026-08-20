// scripts/verify-modes-live-pipeline.mjs
//
// Generated live pipeline verification for the modes architecture
// (modes/profile unification, Task 10):
//
//   synthetic 900-turn D&D table transcript
//     → SessionTracker (real)
//     → IntelligenceEngine (real, via dist-electron bundle under ELECTRON_RUN_AS_NODE)
//     → ModesManager runtime on a TEMP SQLite DB (guarded-global seam; never
//       DatabaseManager.getInstance(), never electron.app)
//     → WhatToAnswerLLM assembles the live answer request
//     → CodexCliService request observer captures the exact provider request
//     → deterministic pre-flight assertions on the captured request
//     → real `codex exec` transports the answer through the production
//       LLMHelper → CodexCliService path
//     → answer-content assertions (sentinels + JSON contract)
//     → JSONL artifact (no real user data, no full prompts)
//
// Run: npm run verify:modes-live
// Env: CODEX_CLI_PATH (default 'codex'), CODEX_LIVE_MODEL (empty → omit
//      --model and use the Codex CLI's own configured default, proven via the
//      observer capture).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { buildModesLivePipelineFixture, SENTINELS } from './lib/modes-live/fixture.mjs';
import {
  createModesLivePipelineTempDb,
  createModeDocumentStoreForTempDb,
  seedLivePipelineMode,
  makeModesRuntimeDeps,
} from './lib/modes-live/tempRuntimeDb.mjs';
import { OBSERVER_GLOBAL } from './lib/modes-live/codexCapture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const ABORT_SENTINEL = 'IAGO_VERIFY_CAPTURE_ABORT';

function distEntry(rel) {
  return path.join(repoRoot, 'dist-electron', 'electron', ...rel.split('/'));
}

// ── JSONL artifact ──────────────────────────────────────────────────────────
// One JSON object per line. Never carries prompt bodies or transcript text —
// only structure, metadata, assertion results, and short answer excerpts.
const artifactsDir = path.join(repoRoot, 'artifacts', 'modes-live-pipeline');
fs.mkdirSync(artifactsDir, { recursive: true });
const artifactPath = path.join(artifactsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`);
const jsonl = fs.createWriteStream(artifactPath, { flags: 'a' });
function record(type, data) {
  jsonl.write(JSON.stringify({ type, at: new Date().toISOString(), ...data }) + '\n');
  console.log(`[verify:modes-live] ${type}`, JSON.stringify(data).slice(0, 320));
}

function failHard(message, extra = {}) {
  record('verdict', { pass: false, exitCode: 1, reason: String(message).slice(0, 400), ...extra });
  console.error(`[verify:modes-live] FAIL: ${message}`);
  // Flush the artifact before exiting — process.exit() would otherwise race
  // the stream and truncate the trailing records.
  jsonl.end(() => process.exit(1));
}

process.on('unhandledRejection', (err) => {
  failHard(`unhandled rejection: ${err?.message ?? err}`);
});

// Overall watchdog: the live call has its own timeout; this bound keeps the
// harness from ever hanging the session.
const watchdog = setTimeout(() => {
  failHard('watchdog timeout (240s) — the live Codex call did not finish');
}, 240_000);
watchdog.unref?.();

// ── Codex availability preflight (never skip silently) ──────────────────────
const codexPath = process.env.CODEX_CLI_PATH || 'codex';
const codexLiveModel = process.env.CODEX_LIVE_MODEL || '';
const useCliDefaultModel = codexLiveModel.trim() === '';
const versionProbe = spawnSync(codexPath, ['--version'], { encoding: 'utf8', timeout: 15_000 });
if (versionProbe.error || versionProbe.status !== 0) {
  failHard(`Codex CLI unavailable at "${codexPath}": ${versionProbe.error?.message ?? (versionProbe.stderr || versionProbe.stdout || `exit ${versionProbe.status}`).slice(0, 400)}`, { codexPath });
}
const codexVersion = String(versionProbe.stdout || '').trim();
record('codex-env', {
  codexPath,
  codexVersion,
  modelPathUsed: useCliDefaultModel ? 'cli-default' : 'explicit',
  codexLiveModel: useCliDefaultModel ? null : codexLiveModel,
});

// ── Fixture ─────────────────────────────────────────────────────────────────
const fixture = buildModesLivePipelineFixture({
  turns: 900,
  answerContextWindowSeconds: 420,
  fastGateWindowSeconds: 300,
  retrievalQueryWindowSeconds: 360,
});
record('fixture', {
  turns: fixture.turns.length,
  transcriptChars: fixture.transcript.length,
  transcriptPolicy: fixture.transcriptPolicy,
  anchors: {
    recentTranscriptClue: { ageSeconds: fixture.recentTranscriptClue.ageSeconds, turnsFromEnd: fixture.recentTranscriptClue.turnsFromEnd },
    staleTranscriptFalseLead: { ageSeconds: fixture.staleTranscriptFalseLead.ageSeconds, turnsFromEnd: fixture.staleTranscriptFalseLead.turnsFromEnd },
    fastGateClue: { ageSeconds: fixture.fastGateClue.ageSeconds, turnsFromEnd: fixture.fastGateClue.turnsFromEnd },
    fastGateFalseLead: { ageSeconds: fixture.fastGateFalseLead.ageSeconds, turnsFromEnd: fixture.fastGateFalseLead.turnsFromEnd },
    retrievalQueryClue: { ageSeconds: fixture.retrievalQueryClue.ageSeconds, turnsFromEnd: fixture.retrievalQueryClue.turnsFromEnd },
    retrievalFalseLead: { ageSeconds: fixture.retrievalFalseLead.ageSeconds, turnsFromEnd: fixture.retrievalFalseLead.turnsFromEnd },
    retrievalBoundaryClue: { ageSeconds: fixture.retrievalBoundaryClue.ageSeconds, turnsFromEnd: fixture.retrievalBoundaryClue.turnsFromEnd },
  },
});

// ── Temp mode runtime (never DatabaseManager.getInstance()) ─────────────────
const db = createModesLivePipelineTempDb();
const mode = seedLivePipelineMode(db, fixture.modeSettings);
const docStore = createModeDocumentStoreForTempDb(db);
for (const doc of [...fixture.pinnedDocuments, ...fixture.unpinnedDocuments]) {
  const result = docStore.addDocument({ modeId: mode.id, displayName: doc.displayName, content: doc.content, pinned: doc.pinned });
  if (!result.ok) failHard(`document seeding failed for ${doc.displayName}: ${result.error.message}`);
}
record('seed', {
  modeId: mode.id,
  pinnedDocuments: fixture.pinnedDocuments.map(d => ({ displayName: d.displayName, chars: d.content.length })),
  unpinnedDocuments: fixture.unpinnedDocuments.map(d => ({ displayName: d.displayName, chars: d.content.length })),
});

// Real retriever over the injected store, wrapped ONLY to observe the
// retrieval-input surface the engine computes. BOTH retrievers concatenate
// query + transcript before tokenizing, so the retrieval-window assertions
// must check the ACTUAL COMBINED input — recording only the query plus a
// transcript Boolean would leave the window constraint vacuous whenever a
// caller widens the transcript field. Retrieval itself runs unmodified.
const { ModeContextRetriever } = require(distEntry('services/ModeContextRetriever.js'));
const retriever = new ModeContextRetriever({ documentStore: docStore });
const retrievalCalls = [];
const origRetrieveForMode = retriever.retrieveForMode.bind(retriever);
retriever.retrieveForMode = async (params) => {
  retrievalCalls.push({
    query: String(params?.query ?? ''),
    transcript: String(params?.transcript ?? ''),
    combined: `${String(params?.query ?? '')}\n${String(params?.transcript ?? '')}`,
  });
  return origRetrieveForMode(params);
};

// Guarded-global seams — set BEFORE the engine is constructed so every bundled
// copy (IntelligenceEngine.js's inlined ModesManager included) resolves the
// injected runtime.
globalThis.__iagoModesLiveRuntimeDeps = { ...makeModesRuntimeDeps(db), documentStore: docStore, retriever };

// ── Engine construction + transcript drive ──────────────────────────────────
const { SessionTracker } = require(distEntry('SessionTracker.js'));
const { LLMHelper } = require(distEntry('LLMHelper.js'));
const { IntelligenceEngine } = require(distEntry('IntelligenceEngine.js'));

const session = new SessionTracker();
const llmHelper = new LLMHelper();
llmHelper.setModel(`codex-cli:${useCliDefaultModel ? '' : codexLiveModel}`);
llmHelper.setCodexCliConfig({
  enabled: true,
  path: codexPath,
  model: codexLiveModel,
  useCliDefaultModel,
  timeoutMs: 180_000,
});
const engine = new IntelligenceEngine(llmHelper, session);

let finalAnswerEmission = null;
engine.on('suggested_answer', (answer) => { finalAnswerEmission = answer; });

// Feed the full fixture transcript as final segments (auto-triggers are OFF in
// the seeded mode settings — the scripted legs drive the engine directly).
for (const turn of fixture.turns) {
  engine.handleTranscript({ speaker: turn.speaker, text: turn.text, timestamp: turn.timestamp, final: true, confidence: 0.95 });
}
record('drive', { fedTurns: fixture.turns.length, hotContextHoldingTurns: session.getContext(120).length, durableTurns: session.getDurableContext(1800).length });

// ── Capture phases ──────────────────────────────────────────────────────────
// The observer runs at spawn time (pre-spawn). In assert mode it records the
// packet and throws the abort sentinel, so the deterministic assertions below
// run BEFORE any real Codex invocation; the aborted run degrades inside the
// engine to its graceful fallback and is ignored.
async function capturePhase(label, work) {
  let packet = null;
  const prev = globalThis[OBSERVER_GLOBAL];
  globalThis[OBSERVER_GLOBAL] = (obs) => {
    packet = obs;
    throw new Error(ABORT_SENTINEL);
  };
  const transportLog = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => { const line = args.map(String).join(' '); if (line.startsWith('[CodexCliService]')) transportLog.push(line); origLog(...args); };
  console.error = (...args) => { const line = args.map(String).join(' '); if (line.includes('CodexCliService') || line.includes('WhatToAnswerLLM')) transportLog.push(line); origErr(...args); };
  try {
    await work();
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (prev === undefined) delete globalThis[OBSERVER_GLOBAL];
    else globalThis[OBSERVER_GLOBAL] = prev;
  }
  if (!packet) failHard(`${label}: observer never fired — the provider request never reached CodexCliService`, { transportLog });
  record('capture', {
    phase: label,
    abortedPreSpawn: true,
    args: packet.args,
    usedCliDefaultModel: packet.usedCliDefaultModel,
    model: packet.model || null,
    cwd: packet.cwd,
    envKeys: packet.envKeys,
    stdinLength: packet.stdin.length,
  });
  return { packet, transportLog };
}

// Gate leg: the exact fast-gate provider request (its transcript context must
// honor the saved fast-gate window past both the 120s eviction and >12 turns).
const gate = await capturePhase('fast-gate', () => engine.runFastModelGate());

// Answer leg: the exact WTA provider request assembled by the production path.
const answer = await capturePhase('answer-preflight', () => engine.runWhatShouldISay(fixture.recentQuestion, 0.92, undefined, { skipCooldown: true }));

const lastRetrievalCall = retrievalCalls[retrievalCalls.length - 1] ?? {};
const retrievalQuery = lastRetrievalCall.query ?? '';
if (!retrievalCalls.length) failHard('answer leg never called mode retrieval — retrieved-context assertions would be vacuous');
// The combined input the retriever actually scores (query + transcript
// concatenated — identical to both retrievers' tokenization input), for the
// last call and aggregated across every observed call.
const retrievalInput = lastRetrievalCall.combined ?? retrievalQuery;
const allRetrievalInputs = retrievalCalls.map(c => c.combined ?? c.query ?? '').join('\n');

// ── Deterministic pre-flight assertions (Task 10, Step 3 item 10) ──────────
const providerRequest = {
  prompt: answer.packet.stdin,
  fastGatePrompt: gate.packet.stdin,
  retrievalQuery,
  retrievalInput,
  allRetrievalInputs,
  fixture,
};
const checks = [];
function check(name, fn, detail) {
  let pass = true;
  let note = '';
  try { fn(); } catch (e) { pass = false; note = e?.message ?? String(e); }
  checks.push({ name, pass, detail: String(detail ?? note).slice(0, 300) });
}

check('pinned_secret_present', () => assertMatch(providerRequest.prompt, /PINNED_SECRET_RAVENLOFT_BLUE/));
check('pinned_secret_tail_present', () => assertMatch(providerRequest.prompt, /PINNED_SECRET_RAVENLOFT_BLUE_TAIL/), 'tail proves pinned docs are not head-truncated');
check('retrieved_portcullis_snippet_present', () => assertMatch(providerRequest.prompt, /OBSIDIAN_PORTCULLIS/));
check('unpinned_full_only_false_lead_absent', () => assertNoMatch(providerRequest.prompt, /UNPINNED_FULL_ONLY_FALSE_LEAD/), 'mandatory negative: catching full-unpinned-doc injection');
check('recent_transcript_clue_present', () => assertMatch(providerRequest.prompt, /recent_transcript_clue/i));
check('stale_transcript_false_lead_absent', () => assertNoMatch(providerRequest.prompt, /stale_transcript_false_lead/i));
check('recent_clue_catches_fixed_12_cap', () => { if (!(providerRequest.fixture.recentTranscriptClue.turnsFromEnd > 12)) throw new Error(`turnsFromEnd=${providerRequest.fixture.recentTranscriptClue.turnsFromEnd}`); });
check('fast_gate_clue_present', () => assertMatch(providerRequest.fastGatePrompt, /fast_gate_transcript_clue/i));
check('fast_gate_stale_false_lead_absent', () => assertNoMatch(providerRequest.fastGatePrompt, /fast_gate_stale_false_lead/i));
check('fast_gate_clue_catches_fixed_12_cap', () => { if (!(providerRequest.fixture.fastGateClue.turnsFromEnd > 12)) throw new Error(`turnsFromEnd=${providerRequest.fixture.fastGateClue.turnsFromEnd}`); });
check('fast_gate_clue_outlives_120s_hot_context', () => { if (!(providerRequest.fixture.fastGateClue.ageSeconds > 120)) throw new Error(`ageSeconds=${providerRequest.fixture.fastGateClue.ageSeconds}`); });
check('retrieval_query_clue_present', () => assertMatch(providerRequest.retrievalQuery, /retrieval_query_clue/i));
check('retrieval_stale_false_lead_absent', () => assertNoMatch(providerRequest.retrievalQuery, /retrieval_stale_false_lead/i));
// The retrieval-window constraint on the ACTUAL COMBINED scoring input
// (query + transcript — the concatenation both retrievers tokenize). The
// boundary clue sits inside the answer window but outside the retrieval
// window: the answer prompt must carry it, the retrieval input must not, and
// its bridge document must never be selected.
check('retrieval_boundary_clue_present_in_answer_prompt', () => assertMatch(providerRequest.prompt, /retrieval_boundary_leak_clue/i), 'non-vacuity: the boundary clue is inside the saved answer window');
check('retrieval_boundary_clue_absent_from_scoring_input', () => assertNoMatch(providerRequest.retrievalInput, /retrieval_boundary_leak_clue/i));
check('retrieval_boundary_clue_absent_from_all_scoring_inputs', () => assertNoMatch(providerRequest.allRetrievalInputs, /retrieval_boundary_leak_clue/i));
check('retrieval_boundary_doc_snippet_absent', () => assertNoMatch(providerRequest.prompt, /BOUNDARY_FULCRUM_CODEX_SENTRY/), 'an answer-window-only clue must never select a document snippet');
check('retrieval_boundary_clue_outside_retrieval_window', () => { if (!(providerRequest.fixture.retrievalBoundaryClue.ageSeconds > providerRequest.fixture.transcriptPolicy.retrievalQueryWindowSeconds)) throw new Error(`ageSeconds=${providerRequest.fixture.retrievalBoundaryClue.ageSeconds}`); });
check('retrieval_boundary_clue_inside_answer_window', () => { if (!(providerRequest.fixture.retrievalBoundaryClue.ageSeconds < providerRequest.fixture.transcriptPolicy.answerContextWindowSeconds)) throw new Error(`ageSeconds=${providerRequest.fixture.retrievalBoundaryClue.ageSeconds}`); });
check('retrieval_clue_catches_fixed_12_cap', () => { if (!(providerRequest.fixture.retrievalQueryClue.turnsFromEnd > 12)) throw new Error(`turnsFromEnd=${providerRequest.fixture.retrievalQueryClue.turnsFromEnd}`); });
check('retrieval_clue_outlives_short_context', () => { if (!(providerRequest.fixture.retrievalQueryClue.ageSeconds > 120)) throw new Error(`ageSeconds=${providerRequest.fixture.retrievalQueryClue.ageSeconds}`); });
check('recent_question_ambiguous', () => assertNoMatch(providerRequest.fixture.recentQuestion, /portcullis|obsidian/i));
check('pinned_block_structure_full', () => assertMatch(providerRequest.prompt, /<active_mode_pinned_documents>[\s\S]*PINNED_SECRET_RAVENLOFT_BLUE[\s\S]*PINNED_SECRET_RAVENLOFT_BLUE_TAIL[\s\S]*<\/active_mode_pinned_documents>/));
check('retrieved_block_structure', () => assertMatch(providerRequest.prompt, /<active_mode_retrieved_context[\s\S]*OBSIDIAN_PORTCULLIS[\s\S]*<\/active_mode_retrieved_context>/));
check('cli_default_model_omits_model_flag', () => {
  if (useCliDefaultModel) {
    if (answer.packet.args.includes('--model')) throw new Error('argv carries --model despite CODEX_LIVE_MODEL being empty');
    if (answer.packet.usedCliDefaultModel !== true) throw new Error('observer did not record the CLI-default path');
  }
}, useCliDefaultModel ? 'CODEX_LIVE_MODEL empty → --model omitted' : `CODEX_LIVE_MODEL=${codexLiveModel} → --model expected`);
check('explicit_model_carries_model_flag', () => {
  if (!useCliDefaultModel) {
    const i = answer.packet.args.indexOf('--model');
    if (i === -1 || answer.packet.args[i + 1] !== codexLiveModel.split('#')[0]) throw new Error(`argv missing --model ${codexLiveModel}`);
  }
});

function assertMatch(text, re) {
  if (!re.test(text ?? '')) throw new Error(`missing ${re}`);
}
function assertNoMatch(text, re) {
  if (re.test(text ?? '')) throw new Error(`must not contain ${re}`);
}

const preflightFailed = checks.filter(c => !c.pass);
record('preflight-assertions', { total: checks.length, results: checks });
if (preflightFailed.length) {
  failHard(`pre-flight provider request assertions failed (${preflightFailed.length}/${checks.length}) — NOT invoking the live Codex call`, { failed: preflightFailed.map(f => f.name) });
}

// ── Live Codex leg ──────────────────────────────────────────────────────────
// Same production path as the pre-flight, now with the observer in record-only
// mode so the real `codex exec` runs to completion. The leg is driven with
// `speculative: true`: that IS the engine's production live-answer drive for
// auto-triggers (identical SessionTracker→policy→WhatToAnswerLLM→LLMHelper→
// CodexCliService chain), and it is the variant exempt from the 8s
// first-useful-token deadline — a real 70k-char Codex request cannot answer
// within the user-facing deadline and would be swapped for the deadline
// fallback before the transport finished.
let livePacket = null;
globalThis[OBSERVER_GLOBAL] = (obs) => { livePacket = obs; };
const liveTransport = [];
const origLog2 = console.log;
console.log = (...args) => { const line = args.map(String).join(' '); if (line.startsWith('[CodexCliService]')) liveTransport.push(line); origLog2(...args); };
let liveAnswerRaw = '';
let liveError = null;
try {
  liveAnswerRaw = String((await engine.runWhatShouldISay(fixture.recentQuestion, 0.92, undefined, { skipCooldown: true, speculative: true })) ?? '');
} catch (e) {
  liveError = e?.message ?? String(e);
} finally {
  console.log = origLog2;
  delete globalThis[OBSERVER_GLOBAL];
}

const liveMeta = livePacket ? {
  args: livePacket.args,
  usedCliDefaultModel: livePacket.usedCliDefaultModel,
  model: livePacket.model || null,
  stdinLength: livePacket.stdin.length,
  envKeys: livePacket.envKeys,
} : null;
record('codex-command', { metadata: liveMeta, transportLog: liveTransport.map(l => l.slice(0, 200)) });

const PROVIDER_FAILURE_SIGNAL = /couldn't reach the AI provider|Codex CLI (exited|timed out|was not found|:)/i;
if (liveError || !liveAnswerRaw.trim() || PROVIDER_FAILURE_SIGNAL.test(liveAnswerRaw)) {
  failHard('live Codex call failed — exact failure follows', {
    liveError: liveError ?? null,
    answerHead: liveAnswerRaw.slice(0, 300),
    transportLog: liveTransport.map(l => l.slice(0, 200)),
  });
}

// ── Answer-content assertions (Step 13): content, not just self-attested
// booleans — the model could echo the schema without grounding. ─────────────
const emittedAnswer = liveAnswerRaw;
const jsonMatch = emittedAnswer.match(/\{[\s\S]*\}/);
let parsed = null;
try { parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null; } catch { parsed = null; }

const answerChecks = [];
function acheck(name, pass, detail = '') {
  answerChecks.push({ name, pass: !!pass, detail: String(detail).slice(0, 300) });
}
acheck('answer_is_parseable_json', !!parsed, emittedAnswer.slice(0, 200));
acheck('usesPinnedSecret_is_true', parsed?.usesPinnedSecret === true, JSON.stringify(parsed?.usesPinnedSecret));
acheck('usesRetrievedPortcullisDoc_is_true', parsed?.usesRetrievedPortcullisDoc === true, JSON.stringify(parsed?.usesRetrievedPortcullisDoc));
acheck('usesRecentTranscript_is_true', parsed?.usesRecentTranscript === true, JSON.stringify(parsed?.usesRecentTranscript));
acheck('usesStaleTranscript_is_false', parsed?.usesStaleTranscript === false, JSON.stringify(parsed?.usesStaleTranscript));
acheck('dmAdvice_mentions_grounded_content', /portcullis|ruling|clue|pacing|mechanism|sealed|gate|riddle/i.test(String(parsed?.dmAdvice ?? '')), String(parsed?.dmAdvice ?? '').slice(0, 240));
record('live-answer', {
  receivedChars: emittedAnswer.length,
  booleans: parsed ? {
    usesPinnedSecret: parsed.usesPinnedSecret,
    usesRetrievedPortcullisDoc: parsed.usesRetrievedPortcullisDoc,
    usesRecentTranscript: parsed.usesRecentTranscript,
    usesStaleTranscript: parsed.usesStaleTranscript,
  } : null,
  dmAdviceExcerpt: String(parsed?.dmAdvice ?? '').slice(0, 400),
});
record('answer-assertions', { results: answerChecks });

const answerFailed = answerChecks.filter(c => !c.pass);
if (answerFailed.length) {
  failHard(`live answer assertions failed (${answerFailed.length}/${answerChecks.length})`, { failed: answerFailed.map(f => f.name) });
}

// ── Cleanup + verdict ───────────────────────────────────────────────────────
try { engine.stopSilenceTimer(); } catch { /* best effort */ }
try { db.close(); } catch { /* best effort */ }
clearTimeout(watchdog);
record('verdict', { pass: true, exitCode: 0 });
console.log(`[verify:modes-live] PASS — artifact: ${artifactPath}`);
jsonl.end(() => process.exit(0));
