// scripts/__tests__/modes-live-pipeline-runner.test.mjs
//
// Regression + unit coverage for the live-pipeline verifier binding fix.
//
// Review finding being locked down: the old verifier captured the answer
// packet with an aborting observer, let the engine degrade to its graceful
// fallback (mutating session history), then generated the LIVE ANSWER from a
// SECOND invocation whose packet was never compared to the validated one
// (observed live: preflight stdinLength 70344 vs live 70377 in the same
// artifact). The restructured runner/gate must (a) run the live leg as ONE
// pass-through provider invocation whose observed bytes are sent unchanged,
// and (b) make any packet mismatch between "validated" and "sent" fatal.
//
// Pure node:test — no electron, no dist-electron bundles, no DB, no codex.
// Run: node --test scripts/__tests__/modes-live-pipeline-runner.test.mjs

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { OBSERVER_GLOBAL } from '../lib/modes-live/codexCapture.mjs';
import {
  parseCliArgs,
  resolveRunMode,
  MODE_LIVE,
  MODE_OFFLINE,
  MODE_VERIFY_ONLY,
} from '../lib/live-modes/cli.mjs';
import { buildModesLivePipelineFixture, SENTINELS } from '../lib/modes-live/fixture.mjs';
import {
  runPreflightCaptureLeg,
  runLiveLeg,
  ABORT_SENTINEL,
} from '../lib/live-modes/runner.mjs';
import {
  PacketBindingError,
  computePacketDigest,
  analyzePacketSentinels,
  assertLivePacketSentinels,
  assertPromptOrderIdentity,
  assertTranscriptTailLinked,
  assertPacketBinding,
  runPreflightAssertions,
  runAnswerAssertions,
  livePacketEvidence,
} from '../lib/live-modes/gate.mjs';
import {
  buildCanaryProviderPacket,
  buildCanaryFastGatePacket,
  buildCanaryRetrievalInputs,
  CANARY_CODEX_ARGS,
} from '../lib/live-modes/canary.mjs';

// ── Fake provider ───────────────────────────────────────────────────────────
// Mirrors CodexCliService.stream()'s spawn seam: fire the process-global
// request observer BEFORE the send; a throwing observer aborts pre-spawn so
// the provider never sees the request. When the observer passes the packet
// through, the provider receives EXACTLY the observed bytes.
function fakePacket(stdin) {
  return {
    binPath: '/tmp/fake-codex',
    args: [...CANARY_CODEX_ARGS],
    cwd: '/tmp/iago-codex-fake',
    envKeys: ['HOME', 'LANG', 'PATH'],
    model: null,
    usedCliDefaultModel: true,
    stdin,
    at: Date.now(),
  };
}

function makeFakeInvocation(stdinText, { answer = '{"ok":true}', sent = [] } = {}) {
  const work = async () => {
    const observer = globalThis[OBSERVER_GLOBAL];
    if (observer) observer(fakePacket(stdinText));
    sent.push(stdinText); // ← the provider send: must be byte-identical to the observed packet
    return answer;
  };
  return { work, sent };
}

// ── Fixture + canary primitives (deterministic — fixed `now`) ───────────────
const FIXTURE_NOW = 1_800_000_000_000;
const FIXTURE = buildModesLivePipelineFixture({
  turns: 900,
  answerContextWindowSeconds: 420,
  fastGateWindowSeconds: 300,
  retrievalQueryWindowSeconds: 360,
  now: FIXTURE_NOW,
});
const CANARY_PACKET = buildCanaryProviderPacket(FIXTURE);
const CANARY_GATE_PACKET = buildCanaryFastGatePacket(FIXTURE);
const CANARY_RETRIEVAL = buildCanaryRetrievalInputs(FIXTURE);

function batteryOver(prompt, overrides = {}) {
  return runPreflightAssertions({
    prompt,
    fastGatePrompt: CANARY_GATE_PACKET,
    retrievalQuery: CANARY_RETRIEVAL.query,
    retrievalInput: CANARY_RETRIEVAL.combined,
    allRetrievalInputs: CANARY_RETRIEVAL.all,
    fixture: FIXTURE,
    ...overrides,
  }, {
    useCliDefaultModel: true,
    codexLiveModel: '',
    packetArgs: CANARY_CODEX_ARGS,
    packetUsedCliDefaultModel: true,
  });
}

/** The validatePacket contract the real verifier installs on its live leg. */
function canaryValidatePacket(obs) {
  const battery = batteryOver(obs.stdin);
  if (battery.failed.length) {
    throw new Error(`deterministic preflight battery failed: ${battery.failed.join(', ')}`);
  }
}

describe('runner: preflight capture leg (offline, abort pre-spawn)', () => {
  test('captures the exact packet and never sends it to the provider', async () => {
    const { work, sent } = makeFakeInvocation(CANARY_PACKET);
    const leg = await runPreflightCaptureLeg({ label: 'answer-preflight', work });
    assert.equal(sent.length, 0, 'preflight leg must abort pre-spawn — the provider sees nothing');
    assert.ok(leg.packet, 'packet retained');
    assert.equal(leg.packet.stdin, CANARY_PACKET, 'full stdin string is retained, byte-identical');
    assert.match(leg.packet.stdin, new RegExp(SENTINELS.pinnedSecret));
  });

  test('a work() error other than the abort sentinel propagates (not swallowed)', async () => {
    const boom = new Error('engine exploded');
    // Mirrors the real engine: the abort is caught and degraded internally
    // (graceful fallback), while independent errors still surface.
    const work = async () => {
      const observer = globalThis[OBSERVER_GLOBAL];
      if (observer) {
        try { observer(fakePacket(CANARY_PACKET)); } catch (e) { if (e?.message !== ABORT_SENTINEL) throw e; }
      }
      throw boom;
    };
    await assert.rejects(() => runPreflightCaptureLeg({ label: 'x', work }), /engine exploded/);
  });

  test('hard-fails when the observer never fires', async () => {
    const work = async () => '{"ok":true}'; // never touches the observer
    await assert.rejects(() => runPreflightCaptureLeg({ label: 'quiet', work }), /observer never fired/);
  });
});

describe('runner: live leg (ONE pass-through invocation, bound answer)', () => {
  test('passes the captured packet through to the provider UNCHANGED and returns the answer', async () => {
    const { work, sent } = makeFakeInvocation(CANARY_PACKET, { answer: '{"usesPinnedSecret":true}' });
    let validatedStdin = null;
    const leg = await runLiveLeg({
      label: 'answer-live',
      work,
      validatePacket: (obs) => { canaryValidatePacket(obs); validatedStdin = obs.stdin; },
    });
    assert.equal(sent.length, 1, 'exactly one provider invocation');
    assert.equal(sent[0], validatedStdin, 'bytes sent to provider are byte-identical to the validated packet');
    assert.equal(leg.packet.stdin, validatedStdin, 'leg retains the full sent packet');
    assert.equal(leg.result, '{"usesPinnedSecret":true}', 'answer is bound to the same leg');
    assert.equal(leg.invocationCount, 1);
  });

  test('a validatePacket veto aborts PRE-SPAWN: provider receives nothing, leg rejects', async () => {
    const { work, sent } = makeFakeInvocation(CANARY_PACKET);
    await assert.rejects(
      () => runLiveLeg({
        label: 'answer-live',
        work,
        validatePacket: () => { throw new Error('missing pinned sentinel'); },
      }),
      /missing pinned sentinel/,
    );
    assert.equal(sent.length, 0, 'vetoed packet must never be sent');
  });

  test('rejects a live leg whose work fires the provider observer twice (unbindable)', async () => {
    const work = async () => {
      const observer = globalThis[OBSERVER_GLOBAL];
      if (observer) observer(fakePacket(CANARY_PACKET));
      // second invocation — the shape of the old two-phase verifier
      if (observer) observer(fakePacket(CANARY_PACKET + '\nmutated'));
      return '{"ok":true}';
    };
    await assert.rejects(
      () => runLiveLeg({ label: 'answer-live', work, validatePacket: () => {} }),
      (err) => err instanceof PacketBindingError && /invocation/i.test(err.message),
    );
  });
});

describe('gate: packet binding (the regression)', () => {
  test('REGRESSION: capture-then-abort with a mutated second packet now FAILS the binding gate', async () => {
    // Old verifier flow: (1) preflight capture+abort, (2) engine graceful
    // fallback mutates session history, (3) second invocation generates the
    // live answer from a DIFFERENT packet. Old code compared nothing and
    // passed; the gate must now make this fatal.
    const mutatedPacket = `${CANARY_PACKET}\n\n[graceful-fallback: previous attempt was retried]`;

    const preflight = await runPreflightCaptureLeg({
      label: 'answer-preflight',
      work: makeFakeInvocation(CANARY_PACKET).work,
    });
    assert.deepEqual(computePacketDigest(preflight.packet.stdin), computePacketDigest(CANARY_PACKET));

    // Engine graceful fallback fires between the two legs; the recomputed
    // packet differs (this is exactly what artifact 2026-08-22T18-23 shows:
    // preflight stdinLength 70344 vs live 70377).
    const { work, sent } = makeFakeInvocation(mutatedPacket, { answer: '{"usesPinnedSecret":true}' });
    const live = await runLiveLeg({ label: 'answer-live', work, validatePacket: canaryValidatePacket });
    assert.equal(sent.length, 1);
    assert.notEqual(live.packet.stdin, preflight.packet.stdin, 'fixture: the two packets really do differ');

    // THE FIX: the mismatch is now a hard error instead of a silent pass.
    assert.throws(
      () => assertPacketBinding({ validated: preflight.packet, sent: live.packet }),
      (err) => {
        assert.ok(err instanceof PacketBindingError, `expected PacketBindingError, got ${err}`);
        assert.match(err.message, /differ/i);
        assert.ok(err.detail.validatedLength !== err.detail.sentLength, 'detail carries both lengths');
        assert.notEqual(err.detail.validatedSha256, err.detail.sentSha256, 'detail carries both hashes');
        assert.ok(Number.isInteger(err.detail.firstDiffIndex), 'detail carries the first divergence index');
        return true;
      },
    );
  });

  test('binding assertion passes when validated and sent packets are byte-identical', async () => {
    const preflight = await runPreflightCaptureLeg({
      label: 'answer-preflight',
      work: makeFakeInvocation(CANARY_PACKET).work,
    });
    const { work, sent } = makeFakeInvocation(CANARY_PACKET);
    const live = await runLiveLeg({ label: 'answer-live', work, validatePacket: canaryValidatePacket });
    const binding = assertPacketBinding({ validated: preflight.packet, sent: live.packet });
    assert.equal(binding.equal, true);
    assert.equal(binding.sha256, computePacketDigest(CANARY_PACKET).sha256);
    assert.equal(sent[0], preflight.packet.stdin);
  });

  test('binding accepts raw strings too and reports a mid-packet divergence index', () => {
    const idx = CANARY_PACKET.indexOf(SENTINELS.pinnedSecret);
    const sabotaged = CANARY_PACKET.slice(0, idx) + 'X'.repeat(SENTINELS.pinnedSecret.length) + CANARY_PACKET.slice(idx + SENTINELS.pinnedSecret.length);
    assert.throws(
      () => assertPacketBinding({ validated: CANARY_PACKET, sent: sabotaged }),
      (err) => err instanceof PacketBindingError && err.detail.firstDiffIndex === idx,
    );
  });

  test('binding hard-fails on a missing side (meta-only retention is not enough)', () => {
    assert.throws(() => assertPacketBinding({ validated: CANARY_PACKET, sent: null }), PacketBindingError);
    assert.throws(() => assertPacketBinding({ validated: null, sent: CANARY_PACKET }), PacketBindingError);
  });
});

describe('gate: live-packet evidence (sentinels computed from the retained full string)', () => {
  test('analyzePacketSentinels: every contract sentinel derives from the live packet', () => {
    const a = analyzePacketSentinels(CANARY_PACKET);
    assert.equal(a.pinnedSecretPresent, true);
    assert.equal(a.pinnedSecretTailPresent, true);
    assert.equal(a.retrievedPortcullisPresent, true);
    assert.equal(a.unpinnedFalseLeadAbsent, true);
    assert.equal(a.recentTranscriptCluePresent, true);
    assert.equal(a.staleTranscriptFalseLeadAbsent, true);
    assert.equal(a.retrievalBoundaryCluePresent, true, 'boundary clue is inside the answer window');
    assert.equal(a.retrievalBoundaryDocAbsent, true, 'boundary doc snippet never selected');
    assert.equal(a.coreIdentityPresent, true, 'global system prompt sentinel');
    assert.equal(a.modeSystemPromptSentinelPresent, true, 'mode system prompt sentinel in its guarded block');
    assert.ok(Object.values(a.positions).every((p) => typeof p === 'number'));
  });

  test('assertLivePacketSentinels throws naming the missing sentinels', () => {
    const noPinned = CANARY_PACKET.replaceAll(SENTINELS.pinnedSecret, 'x');
    assert.throws(() => assertLivePacketSentinels(noPinned), /pinnedSecret/i);
    const noCore = CANARY_PACKET.replace('<core_identity>', '<gone>').replace('</core_identity>', '</gone>');
    assert.throws(() => assertLivePacketSentinels(noCore), /core_identity|system prompt/i);
    assert.doesNotThrow(() => assertLivePacketSentinels(CANARY_PACKET));
  });

  test('assertPromptOrderIdentity passes on production order and fails on reordering', () => {
    assert.doesNotThrow(() => assertPromptOrderIdentity(CANARY_PACKET));
    // Swap: move the pinned-documents block after the transcript.
    const pinStart = CANARY_PACKET.indexOf('<active_mode_pinned_documents>');
    const pinEnd = CANARY_PACKET.indexOf('</active_mode_pinned_documents>') + '</active_mode_pinned_documents>'.length;
    const pinnedBlock = CANARY_PACKET.slice(pinStart, pinEnd);
    const reordered = CANARY_PACKET.slice(0, pinStart) + CANARY_PACKET.slice(pinEnd) + '\n' + pinnedBlock;
    assert.throws(() => assertPromptOrderIdentity(reordered), /order/i);
    // Missing transcript block entirely → not bindable order-wise.
    const noTranscript = CANARY_PACKET.replace('<live_transcript', '<gone_transcript');
    assert.throws(() => assertPromptOrderIdentity(noTranscript), /live_transcript|missing/i);
  });

  test('assertTranscriptTailLinked: the question occupies the transcript tail of the packet', () => {
    // The canary mirrors the production cleaner: the leading filler "so," is
    // stripped, so the core-question arm carries the linkage.
    const linked = assertTranscriptTailLinked(CANARY_PACKET, FIXTURE.recentQuestion);
    assert.equal(linked.matchedCore, true);
    assert.throws(
      () => assertTranscriptTailLinked(CANARY_PACKET.replace(/honestly, what do you think[\s\S]*$/, 'the end.'), FIXTURE.recentQuestion),
      /tail|question/i,
    );
  });

  test('livePacketEvidence computes hash, length, sentinels, order, and tail linkage from the retained string', () => {
    const ev = livePacketEvidence(CANARY_PACKET, { recentQuestion: FIXTURE.recentQuestion });
    assert.equal(ev.digest.sha256, computePacketDigest(CANARY_PACKET).sha256);
    assert.equal(ev.digest.length, Buffer.byteLength(CANARY_PACKET, 'utf8'));
    assert.equal(ev.sentinels.pinnedSecretPresent, true);
    assert.equal(ev.order.ok, true);
    assert.equal(ev.tail.linked, true);
    assert.match(ev.tail.sha256, /^[0-9a-f]{64}$/);
  });
});

describe('gate: deterministic preflight battery (existing assertion markers keep their names)', () => {
  const MARKERS = [
    'pinned_secret_present', 'pinned_secret_tail_present',
    'retrieved_portcullis_snippet_present', 'unpinned_full_only_false_lead_absent',
    'recent_transcript_clue_present', 'stale_transcript_false_lead_absent',
    'recent_clue_catches_fixed_12_cap',
    'fast_gate_clue_present', 'fast_gate_stale_false_lead_absent',
    'fast_gate_clue_catches_fixed_12_cap', 'fast_gate_clue_outlives_120s_hot_context',
    'retrieval_query_clue_present', 'retrieval_stale_false_lead_absent',
    'retrieval_boundary_clue_present_in_answer_prompt',
    'retrieval_boundary_clue_absent_from_scoring_input',
    'retrieval_boundary_clue_absent_from_all_scoring_inputs',
    'retrieval_boundary_doc_snippet_absent',
    'retrieval_boundary_clue_outside_retrieval_window',
    'retrieval_boundary_clue_inside_answer_window',
    'retrieval_clue_catches_fixed_12_cap', 'retrieval_clue_outlives_short_context',
    'recent_question_ambiguous',
    'pinned_block_structure_full', 'retrieved_block_structure',
    'cli_default_model_omits_model_flag', 'explicit_model_carries_model_flag',
  ];

  test('passes end-to-end against the canary packet + real fixture', () => {
    const battery = batteryOver(CANARY_PACKET);
    for (const name of MARKERS) {
      const row = battery.results.find((r) => r.name === name);
      assert.ok(row, `assertion marker "${name}" is still produced`);
      assert.equal(row.pass, true, `${name}: ${row.detail}`);
    }
    assert.deepEqual(battery.failed, []);
    assert.equal(battery.total, battery.results.length);
  });

  test('new binding-surface markers run in the same battery', () => {
    const battery = batteryOver(CANARY_PACKET);
    for (const name of ['system_prompt_sentinel_present', 'prompt_order_identity', 'transcript_tail_linked']) {
      const row = battery.results.find((r) => r.name === name);
      assert.ok(row, `new marker "${name}" present`);
      assert.equal(row.pass, true, `${name}: ${row.detail}`);
    }
  });

  const SABOTAGE_CASES = [
    ['pinned tail removed', (p) => p.replace(SENTINELS.pinnedSecretTail, 'x'), 'pinned_secret_tail_present'],
    ['unpinned false lead injected', (p) => `${p} ${SENTINELS.unpinnedFalseLead}`, 'unpinned_full_only_false_lead_absent'],
    ['stale transcript clue leaked into the answer window', (p) => `${p} ${SENTINELS.staleTranscriptFalseLead}`, 'stale_transcript_false_lead_absent'],
    ['boundary doc snippet leaked', (p) => `${p} ${SENTINELS.retrievalBoundaryDoc}`, 'retrieval_boundary_doc_snippet_absent'],
    ['core identity stripped', (p) => p.replace('<core_identity>', '<gone>'), 'system_prompt_sentinel_present'],
  ];
  for (const [label, sabotage, expectedFailure] of SABOTAGE_CASES) {
    test(`sabotage caught — ${label}`, () => {
      const battery = batteryOver(sabotage(CANARY_PACKET));
      assert.ok(battery.failed.includes(expectedFailure), `expected ${expectedFailure} in ${battery.failed.join(', ')}`);
    });
  }

  test('retrieval-input assertions react to retrieval surface sabotage', () => {
    const battery = batteryOver(CANARY_PACKET, {
      retrievalInput: `${CANARY_RETRIEVAL.combined} ${SENTINELS.retrievalBoundaryClue}`,
    });
    assert.ok(battery.failed.includes('retrieval_boundary_clue_absent_from_scoring_input'));
  });
});

describe('gate: answer-content assertions (kept markers)', () => {
  const GOOD_ANSWER = JSON.stringify({
    usesPinnedSecret: true,
    usesRetrievedPortcullisDoc: true,
    usesRecentTranscript: true,
    usesStaleTranscript: false,
    dmAdvice: 'Rule that the portcullis mechanism needs the tide-word; set the pacing beat and offer the clue.',
  });

  test('accepts a grounded JSON answer with the same marker names', () => {
    const { results, failed, parsed } = runAnswerAssertions(GOOD_ANSWER);
    assert.deepEqual(failed, []);
    assert.equal(parsed.usesPinnedSecret, true);
    for (const name of ['answer_is_parseable_json', 'usesPinnedSecret_is_true', 'usesRetrievedPortcullisDoc_is_true', 'usesRecentTranscript_is_true', 'usesStaleTranscript_is_false', 'dmAdvice_mentions_grounded_content']) {
      assert.ok(results.some((r) => r.name === name), `${name} still produced`);
    }
  });

  test('rejects unparseable or self-attestation-only answers', () => {
    assert.ok(runAnswerAssertions('no json here').failed.includes('answer_is_parseable_json'));
    const flat = JSON.stringify({ usesPinnedSecret: true, usesRetrievedPortcullisDoc: true, usesRecentTranscript: true, usesStaleTranscript: false, dmAdvice: 'everything is fine' });
    assert.ok(runAnswerAssertions(flat).failed.includes('dmAdvice_mentions_grounded_content'));
  });

  test('abort sentinel constant is exported for observer plumbing', () => {
    assert.equal(typeof ABORT_SENTINEL, 'string');
    assert.ok(ABORT_SENTINEL.length > 8);
  });
});

describe('cli: npm-script default is the REAL live call (round-14 realignment)', () => {
  // The plan-documented verification command is the bare
  // `npm run verify:modes-live`, and the plan requires the real Codex CLI call
  // by default ("Do not skip the live call when Codex is installed"). These
  // tests feed the ACTUAL package.json script line through the REAL parser the
  // verifier uses, so any drift of the npm entrypoint or the parser default
  // back to the offline leg is a test failure — no codex call involved.

  /** Extract the flag vector the npm script passes to the verifier script. */
  function packageScriptFlagVector(scriptName) {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const cmd = pkg.scripts?.[scriptName] ?? '';
    const marker = 'scripts/verify-modes-live-pipeline.mjs';
    const idx = cmd.indexOf(marker);
    assert.ok(idx >= 0, `package.json script "${scriptName}" must invoke ${marker}`);
    return cmd.slice(idx + marker.length).trim().split(/\s+/).filter(Boolean);
  }

  test('REGRESSION (round 14): bare `npm run verify:modes-live` resolves to the LIVE mode', () => {
    const argv = packageScriptFlagVector('verify:modes-live');
    const cli = parseCliArgs(argv);
    assert.equal(cli.error, undefined, `npm-script flags must parse cleanly: ${cli.error}`);
    // The pinned contract: the documented default command performs the real
    // Codex CLI call. Fails while the default resolves to the offline leg.
    assert.equal(resolveRunMode(cli), MODE_LIVE);
  });

  test('direct invocation with no flags also defaults to live', () => {
    const cli = parseCliArgs([]);
    assert.equal(cli.error, undefined);
    assert.equal(resolveRunMode(cli), MODE_LIVE);
  });

  test('explicit --offline opt-out keeps the pure-preflight offline mode', () => {
    const cli = parseCliArgs(['--offline']);
    assert.equal(cli.error, undefined);
    assert.equal(resolveRunMode(cli), MODE_OFFLINE);
    // The opt-out is what the artifact's run-config records as offline: true
    // (verifier computes offline = runMode !== 'liveRequired').
    assert.equal(resolveRunMode(cli) !== MODE_LIVE, true);
  });

  test('--liveRequired remains an accepted explicit alias of the default', () => {
    const cli = parseCliArgs(['--liveRequired']);
    assert.equal(cli.error, undefined);
    assert.equal(resolveRunMode(cli), MODE_LIVE);
  });

  test('--verifyOnly mode is unchanged', () => {
    assert.equal(resolveRunMode(parseCliArgs(['--verifyOnly'])), MODE_VERIFY_ONLY);
  });

  test('--offline and --liveRequired stay mutually exclusive; unknown flags still error', () => {
    assert.match(parseCliArgs(['--offline', '--liveRequired']).error ?? '', /mutually exclusive/);
    assert.match(parseCliArgs(['--bogus']).error ?? '', /unknown flag --bogus/);
    // Long-standing precedence: --help wins over flag conflicts; unknown flags
    // are rejected even when --help is present.
    assert.equal(parseCliArgs(['--help', '--offline', '--liveRequired']).help, true);
    assert.match(parseCliArgs(['--help', '--bogus']).error ?? '', /unknown flag/);
  });
});
