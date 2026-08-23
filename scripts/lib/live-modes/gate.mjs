// scripts/lib/live-modes/gate.mjs
//
// The deterministic assertion gate for the modes live pipeline verifier.
// Pure module (node:crypto only) — importable from the plain-node test and
// the --verifyOnly demo, and from the live script inside the observer
// (pre-spawn) where it decides whether the real provider call may proceed.
//
// Contract (review finding fix):
//   * The live answer is BOUND to the packet that was deterministically
//     validated — assertPacketBinding() makes any validated/sent mismatch
//     fatal (with lengths, hashes, and the first divergence index).
//   * The observation record carries sentinels computed from the retained
//     FULL live packet string (livePacketEvidence), not just the preflight
//     packet's metadata.
//   * Evidence asserts pinned/retrieved-document sentinels, the global system
//     prompt sentinel, prompt-order identity, and transcript-tail linkage.

import crypto from 'node:crypto';

import { SENTINELS } from '../modes-live/fixture.mjs';

// ── Errors ─────────────────────────────────────────────────────────────────
export class PacketBindingError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'PacketBindingError';
    this.detail = detail;
  }
}

// ── Digests ────────────────────────────────────────────────────────────────
export function computePacketDigest(stdin) {
  const text = String(stdin ?? '');
  return {
    sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
    length: Buffer.byteLength(text, 'utf8'),
    chars: text.length,
  };
}

// ── Sentinel analysis (computed from the retained FULL packet string) ──────
// The PromptAssembler XML-escapes user-authored mode content (escapeUserContent):
// "D&D" rides the wire as "D&amp;D". Accept both forms.
const MODE_SYSTEM_PROMPT_SENTINEL = /D(?:&|&amp;)D DM copilot assisting a live table session/i;

export function analyzePacketSentinels(stdin, { modeSystemPromptSentinel = MODE_SYSTEM_PROMPT_SENTINEL } = {}) {
  const text = String(stdin ?? '');
  const index = (re) => { const m = text.match(re); return m ? m.index : -1; };
  const positions = {
    coreIdentity: index(/<core_identity>/),
    modeSystemPrompt: index(/<active_mode_system_prompt>/),
    modeUserPrompt: index(/<active_mode_user_prompt>/),
    pinnedDocuments: index(/<active_mode_pinned_documents>/),
    pinnedSecret: text.indexOf(SENTINELS.pinnedSecret),
    pinnedSecretTail: text.indexOf(SENTINELS.pinnedSecretTail),
    retrievedContext: index(/<active_mode_retrieved_context[\s>]/),
    retrievedPortcullis: text.indexOf(SENTINELS.unpinnedRetrieval),
    unpinnedFalseLead: text.indexOf(SENTINELS.unpinnedFalseLead),
    liveTranscript: index(/<live_transcript[\s>]/),
    recentTranscriptClue: index(new RegExp(SENTINELS.recentTranscriptClue, 'i')),
    staleTranscriptFalseLead: index(new RegExp(SENTINELS.staleTranscriptFalseLead, 'i')),
    retrievalBoundaryClue: index(new RegExp(SENTINELS.retrievalBoundaryClue, 'i')),
    retrievalBoundaryDoc: text.indexOf(SENTINELS.retrievalBoundaryDoc),
  };
  const modeSystemBlock = text.match(/<active_mode_system_prompt>[\s\S]*?<\/active_mode_system_prompt>/);
  return {
    pinnedSecretPresent: positions.pinnedSecret !== -1,
    pinnedSecretTailPresent: positions.pinnedSecretTail !== -1,
    retrievedPortcullisPresent: positions.retrievedPortcullis !== -1,
    unpinnedFalseLeadAbsent: positions.unpinnedFalseLead === -1,
    recentTranscriptCluePresent: positions.recentTranscriptClue !== -1,
    staleTranscriptFalseLeadAbsent: positions.staleTranscriptFalseLead === -1,
    retrievalBoundaryCluePresent: positions.retrievalBoundaryClue !== -1,
    retrievalBoundaryDocAbsent: positions.retrievalBoundaryDoc === -1,
    coreIdentityPresent: positions.coreIdentity !== -1,
    modeSystemPromptSentinelPresent: Boolean(modeSystemBlock && modeSystemPromptSentinel.test(modeSystemBlock[0])),
    positions,
  };
}

export function assertLivePacketSentinels(stdin, opts = {}) {
  const s = analyzePacketSentinels(stdin, opts);
  const missing = [];
  if (!s.pinnedSecretPresent) missing.push('pinnedSecret');
  if (!s.pinnedSecretTailPresent) missing.push('pinnedSecretTail');
  if (!s.retrievedPortcullisPresent) missing.push('retrievedPortcullis');
  if (!s.unpinnedFalseLeadAbsent) missing.push('unpinnedFalseLead(absent-required)');
  if (!s.recentTranscriptCluePresent) missing.push('recentTranscriptClue');
  if (!s.staleTranscriptFalseLeadAbsent) missing.push('staleTranscriptFalseLead(absent-required)');
  if (!s.coreIdentityPresent) missing.push('core_identity (global system prompt sentinel)');
  if (!s.modeSystemPromptSentinelPresent) missing.push('modeSystemPrompt sentinel');
  if (missing.length) {
    throw new Error(`live packet sentinel assertion failed: ${missing.join(', ')}`);
  }
  return s;
}

// ── Prompt-order identity ──────────────────────────────────────────────────
// The canonical production assembly order (PromptAssembler, then the
// transcript window with the question as its tail).
const PROMPT_ORDER_MARKERS = [
  ['core_identity', /<core_identity>/],
  ['mode_system_prompt', /<active_mode_system_prompt>/],
  ['mode_user_prompt', /<active_mode_user_prompt>/],
  ['pinned_documents', /<active_mode_pinned_documents>/],
  ['retrieved_context', /<active_mode_retrieved_context[\s>]/],
  ['live_transcript', /<live_transcript[\s>]/],
];

export function promptOrder(stdin, markers = PROMPT_ORDER_MARKERS) {
  const text = String(stdin ?? '');
  return markers.map(([name, re]) => {
    const m = text.match(re);
    return { name, index: m ? m.index : -1 };
  });
}

export function assertPromptOrderIdentity(stdin, markers = PROMPT_ORDER_MARKERS) {
  const order = promptOrder(stdin, markers);
  const missing = order.filter((o) => o.index === -1).map((o) => o.name);
  if (missing.length) {
    throw new Error(`prompt-order identity failed: marker(s) missing from packet: ${missing.join(', ')}`);
  }
  for (let i = 1; i < order.length; i++) {
    if (order[i].index <= order[i - 1].index) {
      throw new Error(
        `prompt-order identity failed: ${order[i - 1].name}@${order[i - 1].index} must precede ${order[i].name}@${order[i].index}`,
      );
    }
  }
  return order;
}

// ── Transcript-tail linkage ────────────────────────────────────────────────
// The final question must occupy the tail of the packet's live-transcript
// block — evidence that the answer the provider produces responds to the same
// conversation tail the packet carries.
//
// The production transcript cleaner strips a leading filler run ("so," in the
// fixture's recorded question) and lowercases before assembly, so the match is
// two-armed: the exact question, else its leading-filler-stripped core.
const LEADING_FILLER = String.raw`(?:uh|um|ah|hmm|hm|er|erm|like|you know|i mean|basically|actually|so|well|anyway|anyways|okay|ok|yeah|yes|right|sure|got it|gotcha|uh-huh|uh huh|mm-hmm|mm hmm|mhm|cool|great|nice|perfect|alright|all right)`;
const LEADING_FILLER_RUN_RE = new RegExp(String.raw`^\W*(?:${LEADING_FILLER})\b[\s,.!?]*(?:${LEADING_FILLER}\b[\s,.!?]*)*`, 'i');

export function questionCore(question) {
  const q = String(question ?? '');
  const core = q.replace(LEADING_FILLER_RUN_RE, '').trim();
  return core.length >= 8 ? core : q; // degenerate strip → keep the exact question
}

export function assertTranscriptTailLinked(stdin, recentQuestion) {
  const text = String(stdin ?? '');
  const question = String(recentQuestion ?? '');
  if (!question) throw new Error('transcript-tail linkage needs the recent question');
  const transcriptOpen = text.search(/<live_transcript[\s>]/);
  if (transcriptOpen === -1) throw new Error('transcript-tail linkage failed: <live_transcript> block missing from the packet');
  const hay = text.toLowerCase();
  const core = questionCore(question);
  const usedCore = core !== question;
  let qIdx = hay.lastIndexOf(question.toLowerCase());
  if (qIdx === -1 && usedCore) qIdx = hay.lastIndexOf(core.toLowerCase());
  if (qIdx === -1) {
    throw new Error(`transcript-tail linkage failed: recent question${usedCore ? ' (or its cleaned core)' : ''} not found in the packet`);
  }
  if (qIdx < transcriptOpen) {
    throw new Error(`transcript-tail linkage failed: question@${qIdx} precedes the <live_transcript> block@${transcriptOpen}`);
  }
  // The question is the last transcript turn; it must live in the packet's tail.
  const qEnd = qIdx + (usedCore ? core.length : question.length);
  if (qEnd < Math.floor(text.length * 0.5)) {
    throw new Error(`transcript-tail linkage failed: question@${qIdx} is not in the packet tail (len=${text.length})`);
  }
  return { questionIndex: qIdx, transcriptOpenIndex: transcriptOpen, matchedCore: usedCore };
}

// ── Byte-binding: validated packet ⇔ sent packet ──────────────────────────
function coerceStdin(side, name) {
  const s = typeof side === 'string' ? side : side?.stdin;
  if (typeof s !== 'string' || s.length === 0) {
    throw new PacketBindingError(`packet binding needs the retained full packet string on the ${name} side — metadata-only retention is not bindable`, { [name]: side ?? null });
  }
  return s;
}

export function assertPacketBinding({ validated, sent }) {
  const v = coerceStdin(validated, 'validated');
  const s = coerceStdin(sent, 'sent');
  const dv = computePacketDigest(v);
  const ds = computePacketDigest(s);
  if (v === s) {
    return { equal: true, sha256: ds.sha256, length: ds.length, chars: ds.chars };
  }
  let firstDiffIndex = 0;
  const n = Math.min(v.length, s.length);
  while (firstDiffIndex < n && v[firstDiffIndex] === s[firstDiffIndex]) firstDiffIndex++;
  throw new PacketBindingError(
    `packet sent to the provider DIFFERS from the deterministically validated packet ` +
    `(validated ${dv.length}B/${dv.chars}c sha256=${dv.sha256.slice(0, 16)}… vs sent ${ds.length}B/${ds.chars}c sha256=${ds.sha256.slice(0, 16)}…, first divergence @${firstDiffIndex})`,
    {
      validatedLength: dv.length,
      sentLength: ds.length,
      validatedSha256: dv.sha256,
      sentSha256: ds.sha256,
      firstDiffIndex,
    },
  );
}

// ── Evidence record for the artifact (additive schema) ─────────────────────
export function livePacketEvidence(stdin, { recentQuestion = '' } = {}) {
  const text = String(stdin ?? '');
  const sentinels = analyzePacketSentinels(text);
  let order = { ok: false, markers: [] };
  try { order = { ok: true, markers: assertPromptOrderIdentity(text) }; } catch (e) { order = { ok: false, error: String(e?.message ?? e).slice(0, 200) }; }
  let tail = { linked: false };
  try { tail = { ...assertTranscriptTailLinked(text, recentQuestion), linked: true }; } catch (e) { tail = { linked: false, error: String(e?.message ?? e).slice(0, 200) }; }
  const tailSlice = text.slice(-512);
  return {
    digest: computePacketDigest(text),
    sentinels,
    order,
    tail: { ...tail, sha256: crypto.createHash('sha256').update(tailSlice, 'utf8').digest('hex'), tailChars: tailSlice.length },
  };
}

// ── The deterministic preflight battery ────────────────────────────────────
// Existing assertion-marker names are preserved verbatim (artifact consumers
// and the plan's expectation list rely on them); new markers are additive.
function assertMatch(text, re) {
  if (!re.test(text ?? '')) throw new Error(`missing ${re}`);
}
function assertNoMatch(text, re) {
  if (re.test(text ?? '')) throw new Error(`must not contain ${re}`);
}

/**
 * providerRequest: {
 *   prompt, fastGatePrompt, retrievalQuery, retrievalInput, allRetrievalInputs, fixture
 * }
 * opts: {
 *   useCliDefaultModel, codexLiveModel,
 *   packetArgs, packetUsedCliDefaultModel,   // argv seam from the observation
 *   recentQuestion (override), modeSystemPromptSentinel (override)
 * }
 * Returns { total, results: [{ name, pass, detail }], failed: [names] }.
 */
export function runPreflightAssertions(providerRequest, opts = {}) {
  const checks = [];
  function check(name, fn, detail) {
    let pass = true;
    let note = '';
    try { fn(); } catch (e) { pass = false; note = e?.message ?? String(e); }
    const combined = !pass && note
      ? (detail ? `${detail} — ${note}` : note)
      : String(detail ?? '');
    checks.push({ name, pass, detail: combined.slice(0, 300) });
  }

  const useCliDefaultModel = opts.useCliDefaultModel ?? false;
  const codexLiveModel = opts.codexLiveModel ?? '';
  const packetArgs = opts.packetArgs ?? [];
  const packetUsedCliDefaultModel = opts.packetUsedCliDefaultModel;
  const recentQuestion = opts.recentQuestion ?? providerRequest.fixture?.recentQuestion ?? '';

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
  // window: the answer prompt must carry it, the retrieval input must not,
  // and its bridge document must never be selected.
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
      if (packetArgs.includes('--model')) throw new Error('argv carries --model despite CODEX_LIVE_MODEL being empty');
      if (packetUsedCliDefaultModel !== true) throw new Error('observer did not record the CLI-default path');
    }
  }, useCliDefaultModel ? 'CODEX_LIVE_MODEL empty → --model omitted' : `CODEX_LIVE_MODEL=${codexLiveModel} → --model expected`);
  check('explicit_model_carries_model_flag', () => {
    if (!useCliDefaultModel) {
      const i = packetArgs.indexOf('--model');
      if (i === -1 || packetArgs[i + 1] !== codexLiveModel.split('#')[0]) throw new Error(`argv missing --model ${codexLiveModel}`);
    }
  });

  // ── Binding-surface additions (review finding fix) ──────────────────────
  check('system_prompt_sentinel_present', () => {
    assertMatch(providerRequest.prompt, /<core_identity>/);
    assertMatch(providerRequest.prompt, new RegExp(`<active_mode_system_prompt>[\\s\\S]*${MODE_SYSTEM_PROMPT_SENTINEL.source}`, 'i'));
  }, 'global core-identity rules head the packet; the mode system prompt rides its guarded block');
  check('prompt_order_identity', () => assertPromptOrderIdentity(providerRequest.prompt), 'production assembly order: identity → mode prompts → pinned → retrieved → transcript');
  check('transcript_tail_linked', () => assertTranscriptTailLinked(providerRequest.prompt, recentQuestion), 'the final question occupies the packet transcript tail');

  return {
    total: checks.length,
    results: checks,
    failed: checks.filter((c) => !c.pass).map((c) => c.name),
  };
}

// ── Live answer-content assertions (content, not self-attestation) ─────────
export function runAnswerAssertions(emittedAnswer) {
  const text = String(emittedAnswer ?? '');
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  let parsed = null;
  try { parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : null; } catch { parsed = null; }

  const results = [];
  const push = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail).slice(0, 300) });
  push('answer_is_parseable_json', !!parsed, text.slice(0, 200));
  push('usesPinnedSecret_is_true', parsed?.usesPinnedSecret === true, JSON.stringify(parsed?.usesPinnedSecret));
  push('usesRetrievedPortcullisDoc_is_true', parsed?.usesRetrievedPortcullisDoc === true, JSON.stringify(parsed?.usesRetrievedPortcullisDoc));
  push('usesRecentTranscript_is_true', parsed?.usesRecentTranscript === true, JSON.stringify(parsed?.usesRecentTranscript));
  push('usesStaleTranscript_is_false', parsed?.usesStaleTranscript === false, JSON.stringify(parsed?.usesStaleTranscript));
  push('dmAdvice_mentions_grounded_content', /portcullis|ruling|clue|pacing|mechanism|sealed|gate|riddle/i.test(String(parsed?.dmAdvice ?? '')), String(parsed?.dmAdvice ?? '').slice(0, 240));
  return { results, failed: results.filter((r) => !r.pass).map((r) => r.name), parsed };
}
