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
//     → packet BINDING: the sent packet is byte-identical to the validated one
//     → JSONL artifact (no real user data, no full prompts)
//
// CLI (manual use):
//   [default]            liveRequired — the plan-authoritative shape of
//                        `npm run verify:modes-live`: the REAL provider leg,
//                        ONE pass-through Codex invocation whose captured
//                        packet is validated pre-spawn (inside the observer)
//                        and then sent unchanged; the answer is byte-bound to
//                        the validated packet. Requires the Codex CLI: when it
//                        is unavailable the run is recorded loudly as degraded
//                        (no_codex_cli) in the artifact and exits NON-ZERO —
//                        the live call is never silently skipped.
//   --liveRequired       explicit alias of the default, kept so existing
//                        invocations keep working. May not combine with --offline.
//   --offline            explicit opt-OUT: preflightAnswer — OFFLINE and SAFE,
//                        capture+abort both legs pre-spawn, run the
//                        deterministic battery, exit. No codex binary or
//                        network needed. Recorded verbatim in the artifact's
//                        run-config (mode + offline: true).
//   --writeSession       make session writes explicit. The harness runs on a
//                        temp in-memory DB with NO session persistence surface;
//                        the flag records explicit intent in the artifact.
//   --verifyOnly         gate self-check over synthetic canary packets (no
//                        electron bundles, no DB, no codex). Plain-node demo.
//   --help               usage
//
// Run: npm run verify:modes-live                       (default: the REAL Codex CLI call)
//      ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/verify-modes-live-pipeline.mjs --offline
// Env: CODEX_CLI_PATH (default 'codex'), CODEX_LIVE_MODEL (empty → omit
//      --model and use the Codex CLI's own configured default, proven via the
//      observer capture).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { buildModesLivePipelineFixture } from './lib/modes-live/fixture.mjs';
import {
  createModesLivePipelineTempDb,
  createModeDocumentStoreForTempDb,
  seedLivePipelineMode,
  makeModesRuntimeDeps,
} from './lib/modes-live/tempRuntimeDb.mjs';
import { runPreflightCaptureLeg, runLiveLeg } from './lib/live-modes/runner.mjs';
import { parseCliArgs, resolveRunMode, MODE_LIVE, MODE_OFFLINE, MODE_VERIFY_ONLY } from './lib/live-modes/cli.mjs';
import {
  PacketBindingError,
  computePacketDigest,
  assertPacketBinding,
  livePacketEvidence,
  runPreflightAssertions,
  runAnswerAssertions,
} from './lib/live-modes/gate.mjs';
import {
  buildCanaryProviderPacket,
  buildCanaryFastGatePacket,
  buildCanaryRetrievalInputs,
  CANARY_CODEX_ARGS,
} from './lib/live-modes/canary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function distEntry(rel) {
  return path.join(repoRoot, 'dist-electron', 'electron', ...rel.split('/'));
}

// ── CLI ─────────────────────────────────────────────────────────────────────
// Default mode is liveRequired: the real provider call (plan: "The live script
// should use Codex CLI by default"; "Do not skip the live call when Codex is
// installed"). --offline is the explicit opt-OUT. Parser + mode resolution
// live in scripts/lib/live-modes/cli.mjs so the npm-script default contract is
// unit-testable. Mode names ('liveRequired' / 'preflightAnswer' / 'verifyOnly')
// are artifact-stable strings.
const cli = parseCliArgs(process.argv.slice(2));
const USAGE = `Usage: verify-modes-live-pipeline.mjs [--liveRequired] [--offline] [--writeSession] [--verifyOnly] [--help]
  default          liveRequired: the REAL provider leg — ONE bound Codex CLI invocation,
                   validated pre-spawn and byte-bound to the answer. Exits non-zero
                   when the Codex CLI is unavailable (recorded as no_codex_cli).
  --liveRequired   explicit alias of the default; cannot combine with --offline
  --offline        explicit opt-OUT: preflightAnswer (offline, SAFE) — capture+abort
                   pre-spawn, deterministic battery only, no codex/network
  --writeSession   record explicit session-write intent (harness persists nothing by default)
  --verifyOnly     gate self-check over synthetic canaries (no electron/DB/codex)
  --help           this message`;
if (cli.help) { console.log(USAGE); process.exit(0); }
if (cli.error) {
  process.exitCode = 2;
  console.error(cli.error + '\n' + USAGE);
  process.exit(2);
}
const runMode = resolveRunMode(cli);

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

record('run-config', {
  mode: runMode,
  offline: runMode !== MODE_LIVE,
  sessionWrites: cli.writeSession ? 'explicit-enabled' : 'disabled',
  // The harness never opens a real user DB; the mode runtime is a private
  // temp in-memory handle that is never migrated from disk.
  dbOpenMode: 'temp:in-memory:created-fresh',
});

// ── --verifyOnly: gate self-check over synthetic canaries ──────────────────
// No electron bundles, no DB, no codex — the deterministic gate itself is the
// unit under test. Each negative demo MUST fail its named assertion; a
// quietly-passing sabotage case is a gate regression.
if (runMode === MODE_VERIFY_ONLY) {
  const demoFixture = buildModesLivePipelineFixture({
    turns: 900,
    answerContextWindowSeconds: 420,
    fastGateWindowSeconds: 300,
    retrievalQueryWindowSeconds: 360,
    now: 1_800_000_000_000,
  });
  const canary = buildCanaryProviderPacket(demoFixture);
  const gateCanary = buildCanaryFastGatePacket(demoFixture);
  const retrieval = buildCanaryRetrievalInputs(demoFixture);

  const battery = runPreflightAssertions({
    prompt: canary,
    fastGatePrompt: gateCanary,
    retrievalQuery: retrieval.query,
    retrievalInput: retrieval.combined,
    allRetrievalInputs: retrieval.all,
    fixture: demoFixture,
  }, {
    useCliDefaultModel: true,
    codexLiveModel: '',
    packetArgs: [...CANARY_CODEX_ARGS],
    packetUsedCliDefaultModel: true,
  });
  record('gate-verify', { total: battery.total, failed: battery.failed, results: battery.results });

  const negativeDemos = [];
  function expectGateFailure(name, sabotage, expectedFailure) {
    const sabotaged = sabotage(canary);
    const b = runPreflightAssertions({
      prompt: sabotaged,
      fastGatePrompt: gateCanary,
      retrievalQuery: retrieval.query,
      retrievalInput: retrieval.combined,
      allRetrievalInputs: retrieval.all,
      fixture: demoFixture,
    }, { useCliDefaultModel: true, codexLiveModel: '', packetArgs: [...CANARY_CODEX_ARGS], packetUsedCliDefaultModel: true });
    negativeDemos.push({ name, expectedFailure, observed: b.failed.includes(expectedFailure), allFailed: b.failed });
  }
  expectGateFailure('false-lead injected', (p) => `${p} UNPINNED_FULL_ONLY_FALSE_LEAD`, 'unpinned_full_only_false_lead_absent');
  expectGateFailure('prompt order scrambled', (p) => {
    const s = p.indexOf('<active_mode_pinned_documents>');
    const e = p.indexOf('</active_mode_pinned_documents>') + '</active_mode_pinned_documents>'.length;
    return p.slice(0, s) + p.slice(e) + '\n' + p.slice(s, e);
  }, 'prompt_order_identity');
  expectGateFailure('system prompt sentinel stripped', (p) => p.replace('<core_identity>', '<gone>'), 'system_prompt_sentinel_present');
  expectGateFailure('transcript tail unlinked', (p) => p.replace(/honestly, what do you think[\s\S]*$/, 'the conversation ends'), 'transcript_tail_linked');

  // The binding contract itself: a mutated packet must be fatal; byte-identity
  // must pass; metadata-only retention must be fatal.
  let bindingMismatchCaught = false;
  try { assertPacketBinding({ validated: canary, sent: `${canary}\n[graceful-fallback retry]` }); } catch (e) { bindingMismatchCaught = e instanceof PacketBindingError; }
  let bindingIdentityOk = false;
  try { bindingIdentityOk = assertPacketBinding({ validated: canary, sent: canary }).equal === true; } catch { bindingIdentityOk = false; }
  let metaOnlyCaught = false;
  try { assertPacketBinding({ validated: canary, sent: null }); } catch (e) { metaOnlyCaught = e instanceof PacketBindingError; }
  record('gate-binding-demos', { bindingMismatchCaught, bindingIdentityOk, metaOnlyCaught });

  const evidence = livePacketEvidence(canary, { recentQuestion: demoFixture.recentQuestion });
  record('gate-evidence-demo', {
    digest: evidence.digest,
    sentinelsOk: evidence.sentinels.pinnedSecretPresent && evidence.sentinels.modeSystemPromptSentinelPresent && evidence.sentinels.coreIdentityPresent,
    orderOk: evidence.order.ok === true,
    tailLinked: evidence.tail.linked === true,
  });

  const demoFailures = [
    ...(battery.failed.length ? [`battery failed: ${battery.failed.join(',')}`] : []),
    ...negativeDemos.filter((d) => !d.observed).map((d) => `negative demo quietly passed: ${d.name} (expected ${d.expectedFailure})`),
    ...(!bindingMismatchCaught ? ['binding mismatch NOT caught'] : []),
    ...(!bindingIdentityOk ? ['binding identity rejected'] : []),
    ...(!metaOnlyCaught ? ['metadata-only retention NOT rejected'] : []),
    ...(!evidence.order.ok ? ['live evidence order not ok'] : []),
    ...(!evidence.tail.linked ? ['live evidence tail not linked'] : []),
  ];
  if (demoFailures.length) {
    failHard(`--verifyOnly gate self-check failed: ${demoFailures.join('; ')}`);
  } else {
    record('verdict', { pass: true, exitCode: 0, mode: runMode, liveCallPerformed: false });
    console.log(`[verify:modes-live] PASS (verifyOnly) — artifact: ${artifactPath}`);
  }
  jsonl.end(() => process.exit(demoFailures.length ? 1 : 0));
  await new Promise(() => {}); // the stream-end callback owns process exit
}

// Overall watchdog: the live call has its own timeout; this bound keeps the
// harness from ever hanging the session.
const watchdog = setTimeout(() => {
  failHard('watchdog timeout (240s) — the live Codex call did not finish');
}, 240_000);
watchdog.unref?.();

// ── Codex availability preflight (never skip silently) ──────────────────────
// Only the live leg needs the binary: offline runs abort pre-spawn and never
// resolve a codex executable. liveRequired is the DEFAULT, so this probe runs
// for bare `npm run verify:modes-live`: when Codex is missing the run is
// recorded loudly as degraded and exits NON-ZERO — a machine without codex
// must not report green from the documented live-gate command; the honest
// preflight-only path is the explicit --offline opt-out.
const codexPath = process.env.CODEX_CLI_PATH || 'codex';
const codexLiveModel = process.env.CODEX_LIVE_MODEL || '';
const useCliDefaultModel = codexLiveModel.trim() === '';
if (runMode === MODE_LIVE) {
  const versionProbe = spawnSync(codexPath, ['--version'], { encoding: 'utf8', timeout: 15_000 });
  if (versionProbe.error || versionProbe.status !== 0) {
    const probeFailure = versionProbe.error?.message ?? String(versionProbe.stderr || versionProbe.stdout || `exit ${versionProbe.status}`).slice(0, 400);
    record('codex-env', {
      codexPath,
      codexVersion: null,
      liveCallPerformed: false,
      degradedMode: 'no_codex_cli',
      probeFailure,
      remedy: 'install the Codex CLI, point CODEX_CLI_PATH at it, or opt out explicitly with --offline',
      modelPathUsed: useCliDefaultModel ? 'cli-default' : 'explicit',
      codexLiveModel: useCliDefaultModel ? null : codexLiveModel,
    });
    console.error(`[verify:modes-live] DEGRADED live_call_performed=false degraded_mode=no_codex_cli codexPath=${JSON.stringify(codexPath)} — exiting non-zero; use --offline for an intentional preflight-only run`);
    failHard(`Codex CLI unavailable at "${codexPath}": ${probeFailure}`, { codexPath, liveCallPerformed: false, degradedMode: 'no_codex_cli' });
    await new Promise(() => {}); // halt: failHard exits via the artifact stream-end callback
  }
  const codexVersion = String(versionProbe.stdout || '').trim();
  record('codex-env', {
    codexPath,
    codexVersion,
    modelPathUsed: useCliDefaultModel ? 'cli-default' : 'explicit',
    codexLiveModel: useCliDefaultModel ? null : codexLiveModel,
  });
} else {
  record('codex-env', {
    codexPath,
    codexVersion: null,
    skipped: true,
    reason: `${runMode} mode is offline (explicit --offline opt-out) — no provider call, no codex probe`,
    modelPathUsed: useCliDefaultModel ? 'cli-default' : 'explicit',
    codexLiveModel: useCliDefaultModel ? null : codexLiveModel,
  });
}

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
const engineErrors = [];
engine.on('error', (err, context) => {
  engineErrors.push({ context: String(context ?? ''), message: String(err?.message ?? err).slice(0, 300) });
});

// Feed the full fixture transcript as final segments (auto-triggers are OFF in
// the seeded mode settings — the scripted legs drive the engine directly).
for (const turn of fixture.turns) {
  engine.handleTranscript({ speaker: turn.speaker, text: turn.text, timestamp: turn.timestamp, final: true, confidence: 0.95 });
}
record('drive', { fedTurns: fixture.turns.length, hotContextHoldingTurns: session.getContext(120).length, durableTurns: session.getDurableContext(1800).length });

// ── Capture phases ──────────────────────────────────────────────────────────
// The observer runs at spawn time (pre-spawn) inside scripts/lib/live-modes/
// runner.mjs. Offline preflight legs capture the packet and abort pre-spawn
// (no provider call); the liveRequired answer leg runs exactly ONE
// pass-through invocation whose validated packet is the packet sent.
function teeTransportLog() {
  const lines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => { const line = args.map(String).join(' '); if (line.startsWith('[CodexCliService]')) lines.push(line); origLog(...args); };
  console.error = (...args) => { const line = args.map(String).join(' '); if (line.includes('CodexCliService') || line.includes('WhatToAnswerLLM')) lines.push(line); origErr(...args); };
  return { lines, restore: () => { console.log = origLog; console.error = origErr; } };
}

function recordCapture(phase, packet, extra = {}) {
  record('capture', {
    phase,
    args: packet.args,
    usedCliDefaultModel: packet.usedCliDefaultModel,
    model: packet.model || null,
    cwd: packet.cwd,
    envKeys: packet.envKeys,
    stdinLength: packet.stdin.length,
    stdinSha256: computePacketDigest(packet.stdin).sha256,
    ...extra,
  });
}

// The battery over the CURRENT retrieval state + a packet's stdin. Read
// lazily at validate time so the live leg's in-flight retrieval calls are the
// ones asserted (the retrieval leg runs before the Codex spawn it feeds).
function buildProviderRequest(promptStdin, fastGateStdin) {
  const lastRetrievalCall = retrievalCalls[retrievalCalls.length - 1] ?? {};
  const retrievalQuery = lastRetrievalCall.query ?? '';
  // The combined input the retriever actually scores (query + transcript
  // concatenated — identical to both retrievers' tokenization input), for the
  // last call and aggregated across every observed call.
  const retrievalInput = lastRetrievalCall.combined ?? retrievalQuery;
  const allRetrievalInputs = retrievalCalls.map(c => c.combined ?? c.query ?? '').join('\n');
  return { prompt: promptStdin, fastGatePrompt: fastGateStdin, retrievalQuery, retrievalInput, allRetrievalInputs, fixture };
}

// Gate leg: the exact fast-gate provider request (its transcript context must
// honor the saved fast-gate window past both the 120s eviction and >12 turns).
// Offline abort capture in every mode — the gate never goes live.
const gateTee = teeTransportLog();
let gate;
try {
  gate = await runPreflightCaptureLeg({ label: 'fast-gate', work: () => engine.runFastModelGate() });
} catch (e) {
  gateTee.restore();
  failHard(`fast-gate capture failed: ${e?.message ?? e}`, { transportLog: gateTee.lines.map((l) => l.slice(0, 200)) });
  await new Promise(() => {});
} finally {
  gateTee.restore();
}
if (!gate?.packet) {
  failHard('fast-gate: observer never fired — the provider request never reached CodexCliService', { transportLog: gateTee.lines.map((l) => l.slice(0, 200)) });
  await new Promise(() => {});
}
recordCapture('fast-gate', gate.packet, { abortedPreSpawn: true });

const answerOptions = { skipCooldown: true, speculative: true };

function batteryForPacket(obs) {
  const battery = runPreflightAssertions(buildProviderRequest(obs.stdin, gate.packet.stdin), {
    useCliDefaultModel,
    codexLiveModel,
    packetArgs: obs.args,
    packetUsedCliDefaultModel: obs.usedCliDefaultModel,
  });
  return battery;
}

if (runMode === MODE_OFFLINE) {
  // ── Offline answer leg ─────────────────────────────────────────────────────
  // Capture+abort PRE-SPAWN: zero provider traffic, zero session-history
  // coupling (nothing is sent after this leg, so the graceful-fallback state
  // the abort leaves behind is never bound to an answer).
  const offlineTee = teeTransportLog();
  let answerLeg;
  try {
    answerLeg = await runPreflightCaptureLeg({
      label: 'answer-preflight',
      work: () => engine.runWhatShouldISay(fixture.recentQuestion, 0.92, undefined, answerOptions),
    });
  } catch (e) {
    offlineTee.restore();
    failHard(`answer preflight capture failed: ${e?.message ?? e}`, { transportLog: offlineTee.lines.map((l) => l.slice(0, 200)) });
    await new Promise(() => {});
  } finally {
    offlineTee.restore();
  }
  if (!retrievalCalls.length) {
    failHard('answer leg never called mode retrieval — retrieved-context assertions would be vacuous');
    await new Promise(() => {});
  }
  recordCapture('answer-preflight', answerLeg.packet, { abortedPreSpawn: true });

  const battery = batteryForPacket(answerLeg.packet);
  record('preflight-assertions', { total: battery.total, results: battery.results, phase: 'answer-preflight' });
  if (engineErrors.length) record('engine-errors', { errors: engineErrors });
  if (battery.failed.length) {
    failHard(`pre-flight provider request assertions failed (${battery.failed.length}/${battery.total})`, { failed: battery.failed });
    await new Promise(() => {});
  }
} else {
  // ── Live Codex leg (ONE bound invocation) ─────────────────────────────────
  // Speculative: true is the engine's production live-answer drive for
  // auto-triggers (identical SessionTracker→policy→WhatToAnswerLLM→LLMHelper→
  // CodexCliService chain), exempt from the 8s first-useful-token deadline — a
  // real 70k-char Codex request cannot answer within the user-facing deadline.
  //
  // THE BINDING FIX: the deterministic battery runs INSIDE the observer,
  // pre-spawn. The packet that passes the gate is the packet sent — no
  // capture-then-abort, no graceful-fallback firing ahead of the send, and no
  // second invocation (the runner makes >1 invocation fatal).
  let liveBattery = null;
  let validatedStdinAtGate = null; // snapshot taken inside the pre-spawn gate
  const liveTee = teeTransportLog();
  let liveLeg = null;
  let liveError = null;
  try {
    liveLeg = await runLiveLeg({
      label: 'answer-live',
      work: () => engine.runWhatShouldISay(fixture.recentQuestion, 0.92, undefined, answerOptions),
      validatePacket: (obs) => {
        liveBattery = batteryForPacket(obs);
        // Recorded BEFORE the spawn allowed: the gate, on the record.
        record('preflight-assertions', { total: liveBattery.total, results: liveBattery.results, phase: 'answer-live' });
        if (liveBattery.failed.length) {
          throw new Error(`deterministic preflight battery failed pre-spawn (${liveBattery.failed.length}/${liveBattery.total}): ${liveBattery.failed.join(', ')} — aborting the live send`);
        }
        validatedStdinAtGate = obs.stdin;
      },
    });
  } catch (e) {
    liveError = e;
  } finally {
    liveTee.restore();
  }
  if (engineErrors.length) record('engine-errors', { errors: engineErrors });

  if (liveError) {
    const isBinding = liveError instanceof PacketBindingError;
    failHard(`live answer leg failed (${isBinding ? 'binding' : liveBattery?.failed?.length ? 'preflight gate veto — provider never invoked' : 'engine/transport'})`, {
      failureClass: isBinding ? 'packet_binding' : (liveBattery?.failed?.length ? 'gate_veto' : 'engine_error'),
      error: String(liveError?.message ?? liveError).slice(0, 400),
      detail: liveError?.detail ?? undefined,
      transportLog: liveTee.lines.map((l) => l.slice(0, 200)),
    });
    await new Promise(() => {});
  }
  if (!liveLeg) {
    failHard('live answer leg produced no bound invocation', { transportLog: liveTee.lines.map((l) => l.slice(0, 200)) });
    await new Promise(() => {});
  }

  // Retain (not just log): the FULL sent packet, with its evidence.
  recordCapture('answer-live', liveLeg.packet, { abortedPreSpawn: false, sentToProvider: true, invocationCount: liveLeg.invocationCount });

  // The explicit equality assertion: the bytes RETAINED after the send are
  // byte-identical to the bytes snapshotted inside the pre-spawn gate, plus
  // the single-invocation count the runner enforced.
  let binding;
  try {
    binding = assertPacketBinding({ validated: validatedStdinAtGate, sent: liveLeg.packet.stdin });
  } catch (e) {
    record('packet-binding', { pass: false, error: String(e?.message ?? e).slice(0, 400), detail: e?.detail ?? null });
    failHard(`packet binding assertion failed: ${e?.message ?? e}`);
    await new Promise(() => {});
  }
  record('packet-binding', {
    pass: true,
    equal: binding.equal,
    invocationCount: liveLeg.invocationCount,
    sha256: binding.sha256,
    length: binding.length,
    chars: binding.chars,
  });

  const evidence = livePacketEvidence(liveLeg.packet.stdin, { recentQuestion: fixture.recentQuestion });
  record('live-packet-evidence', evidence);

  const liveAnswerRaw = String(liveLeg.result ?? '');
  record('codex-command', {
    metadata: {
      args: liveLeg.packet.args,
      usedCliDefaultModel: liveLeg.packet.usedCliDefaultModel,
      model: liveLeg.packet.model || null,
      stdinLength: liveLeg.packet.stdin.length,
      stdinSha256: evidence.digest.sha256,
      envKeys: liveLeg.packet.envKeys,
    },
    transportLog: liveTee.lines.map((l) => l.slice(0, 200)),
  });

  const PROVIDER_FAILURE_SIGNAL = /couldn't reach the AI provider|Codex CLI (exited|timed out|was not found|:)/i;
  if (!liveAnswerRaw.trim() || PROVIDER_FAILURE_SIGNAL.test(liveAnswerRaw)) {
    failHard('live Codex call failed — exact failure follows', {
      answerHead: liveAnswerRaw.slice(0, 300),
    });
    await new Promise(() => {});
  }

  // ── Answer-content assertions (Step 13): content, not just self-attested
  // booleans — the model could echo the schema without grounding. ──────────
  const answerBattery = runAnswerAssertions(liveAnswerRaw);
  const parsed = answerBattery.parsed;
  record('live-answer', {
    receivedChars: liveAnswerRaw.length,
    booleans: parsed ? {
      usesPinnedSecret: parsed.usesPinnedSecret,
      usesRetrievedPortcullisDoc: parsed.usesRetrievedPortcullisDoc,
      usesRecentTranscript: parsed.usesRecentTranscript,
      usesStaleTranscript: parsed.usesStaleTranscript,
    } : null,
    dmAdviceExcerpt: String(parsed?.dmAdvice ?? '').slice(0, 400),
    boundPacketSha256: evidence.digest.sha256,
  });
  record('answer-assertions', { results: answerBattery.results });
  if (answerBattery.failed.length) {
    failHard(`live answer assertions failed (${answerBattery.failed.length}/${answerBattery.results.length})`, { failed: answerBattery.failed });
    await new Promise(() => {});
  }
}

// ── Cleanup + verdict ───────────────────────────────────────────────────────
try { engine.stopSilenceTimer(); } catch { /* best effort */ }
try { db.close(); } catch { /* best effort */ }
clearTimeout(watchdog);
record('verdict', { pass: true, exitCode: 0, mode: runMode, liveCallPerformed: runMode === MODE_LIVE });
console.log(`[verify:modes-live] PASS (mode=${runMode}) — artifact: ${artifactPath}`);
jsonl.end(() => process.exit(0));
