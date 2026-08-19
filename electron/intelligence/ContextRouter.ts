// electron/intelligence/ContextRouter.ts
//
// The single, queryable Context Router: takes {userQuery, mode, sessionId, …} and
// returns a structured decision:
//   { useModeDocuments, useLiveTranscript, useHybridRag, useHindsightRecall,
//     useMeetingSummary, useBrowserDom, answerContract, maxLatencyMs, reason }.
//
// It COMPOSES the live deterministic planner (planAnswer) into the spec's output
// shape; the plan's required/forbidden layer tables drive the document/transcript
// decisions. PURE decision function (no IO, no LLM, no streaming) with an optional
// IntelligenceTrace row for the inclusion report. Hindsight/MeetingMemory are not
// built yet (deferred per plan), but the router still EMITS their decision +
// strict-timeout contract so the integration point is defined and testable.
//
// Task 8: the profile-channel inputs/outputs are GONE — no job-match inputs, no
// policy field, no reference files. Documents are the ONLY mode-grounding channel.

import { planAnswer, isCodingAnswerType, type AnswerType, type AnswerSource } from '../llm/AnswerPlanner';
import { MODE_CONTEXT_PROFILES, type ActiveModeInfo } from '../llm/modeProfiles';
import { beginTrace, type IntelligenceTrace } from './IntelligenceTrace';

export type LatencyMode = 'fast' | 'balanced' | 'deep';

/** The per-answer answer contract. Task 8: interview/references vocabulary removed. */
export type AnswerContract =
  | 'coding_answer'
  | 'sales_reply'
  | 'dm_advice'
  | 'lecture_notes'
  | 'lecture_revision'
  | 'lecture_diagram'
  | 'team_meeting_summary'
  | 'general_assistant';

export interface ContextRouterInput {
  userQuery: string;
  mode?: string;
  sessionId?: string;
  meetingId?: string;
  /** Whether the active mode has documents configured/saved. */
  modeDocumentsAvailable?: boolean;
  /** Whether a live transcript exists for the session. */
  hasLiveTranscript?: boolean;
  /** Whether browser DOM page context is attached. */
  hasBrowserDom?: boolean;
  source?: AnswerSource;
  latencyMode?: LatencyMode;
  /** Preferred saved runtime mode info from ModesManager.getActiveModeInfo(). */
  activeModeInfo?: ActiveModeInfo | null;
}

export interface ContextRouterDecision {
  useLiveTranscript: boolean;
  useHybridRag: boolean;
  useHindsightRecall: boolean;
  useMeetingSummary: boolean;
  useBrowserDom: boolean;
  useModeDocuments: boolean;
  /** Phase 6/14 — pull cross-lecture / course memory (lecture mode recall asks). */
  useLectureMemory: boolean;
  /** Phase 6/15 — engage diagram generation for diagram-worthy lecture asks. */
  useDiagramIntelligence: boolean;
  answerContract: AnswerContract;
  maxLatencyMs: number;
  /** Strict timeout for any OPTIONAL long-term-memory recall (Hindsight), ms. The
   *  spec mandates 300–800ms in live mode so memory can never block a live answer. */
  hindsightRecallTimeoutMs: number;
  reason: string;
  // Pass-through of the underlying deterministic plan for callers/audits.
  answerType: AnswerType;
}

// Questions that look backward at prior meetings/conversations → long-term memory
// territory (Hindsight + MeetingMemory + GlobalSearch when they exist).
// Tightened 2026-06-14: bare tokens (`earlier`/`before`/`history`/`recurring`) used to
// over-trigger recall on unrelated prose ("explain BFS before recursion", "browser
// history"). They now require a meeting/conversation/discussion anchor nearby, so only a
// genuinely backward-looking ASK fires the (gated, timeout-bounded) Hindsight recall.
const RECALL_RE = /\b(last (time|meeting|call|session)|previous (meeting|call|session|conversation|discussion|time)|(earlier|before)\s+(meeting|call|session|conversation|we (?:discuss|talk|spoke|met|covered))|past (meetings?|calls?|sessions?|conversations?)|recurring (topic|theme|issue|question|pattern)|we (discuss|discussed|talked|spoke) (about|on)|did (we|they|i) (discuss|talk|cover|say|mention)|summari[sz]e (all|our|the|my)( (previous|past|recent|prior|last))? (meetings?|calls?|sessions?|conversations?)|what did .* (say|ask|mention) (about|last|before|earlier)|came up (in|before|earlier|previously)|prior (call|meeting|interview|session|conversation))\b/i;

/**
 * Is this question backward-looking — i.e. asking about PRIOR meetings/conversations
 * ("what did we discuss last time", "did we cover X before", "previous call")? Used to
 * gate long-term-memory (Hindsight) recall so it ONLY fires for genuinely backward asks
 * and adds zero latency to normal/coding/identity questions. Independent of any flag, so
 * the live-recall path can use it without depending on contextRouterV2. Never throws.
 */
export function isBackwardLookingQuery(query: string): boolean {
  try {
    RECALL_RE.lastIndex = 0;
    return typeof query === 'string' && RECALL_RE.test(query);
  } catch {
    return false;
  }
}

// In-meeting "search current meeting for X" — local-first, not long-term memory.
const IN_MEETING_SEARCH_RE = /\b(search (this|the current|current) (meeting|call|transcript)|find (where|when) .* (mention|said|asked)|in this (meeting|call|transcript))\b/i;

// Diagram-worthy asks ("generate/draw/create a diagram/flowchart/sequence/…").
const DIAGRAM_RE = /\b(diagram|flow ?chart|sequence diagram|state (machine|diagram)|class diagram|mind ?map|concept map|er diagram|architecture diagram|draw (me )?(a|the)|visuali[sz]e|sketch (a|the))\b/i;

// Cross-lecture / course recall ("which lecture mentioned…", "revision plan", "last lecture").
const LECTURE_RECALL_RE = /\b(which lecture|last lecture|previous lecture|across (all )?lectures|course (memory|so far)|revision (plan|notes|checklist)|flash ?cards?|exam questions?|what did we cover|weak (concepts?|topics?))\b/i;

// Mode template ids planAnswer accepts as a routing prior.
const MODE_TEMPLATE_TYPES = new Set([
  'general', 'looking-for-work', 'sales', 'recruiting', 'team-meet', 'lecture', 'technical-interview', 'dnd-dm-helper', 'custom',
]);

/** Normalize a mode-id string into the ActiveModeInfo planAnswer expects (or null). */
function toActiveModeInfo(mode?: string): ActiveModeInfo | null {
  const id = (mode || '').trim();
  if (!id || !MODE_TEMPLATE_TYPES.has(id)) return null;
  const templateType = id as ActiveModeInfo['templateType'];
  return {
    id,
    templateType,
    modeKind: templateType as ActiveModeInfo['modeKind'],
    name: id,
    isCustom: false,
    // Legacy string-only shadow callers do not have saved settings. Production
    // callers should pass `activeModeInfo` so saved routing remains authoritative.
    routingProfile: MODE_CONTEXT_PROFILES[templateType] ?? null,
  };
}

// `templateType` is the NORMALIZED mode template id (from activeModeInfo), not the
// raw input.mode string — so the contract decision can't disagree with the planner
// over what "team-meet" means (code-review 2026-06-12 MEDIUM: a raw 'Team-Meet' /
// 'team_meet' would silently miss the team_meeting_summary contract).
function answerContractFor(answerType: AnswerType, templateType?: string): AnswerContract {
  // All technical types are coding-shaped (Approach/DS/Code/Dry-run/Complexity/
  // Edge-cases). isCodingAnswerType only covers coding/dsa, so cover the rest here.
  if (
    isCodingAnswerType(answerType) ||
    answerType === 'technical_concept_answer' ||
    answerType === 'system_design_answer' ||
    answerType === 'debugging_question_answer'
  ) {
    return 'coding_answer';
  }
  switch (answerType) {
    case 'sales_answer':
      return 'sales_reply';
    case 'dm_advice_answer':
      return 'dm_advice';
    case 'lecture_answer':
      return 'lecture_notes';
    case 'general_meeting_answer':
      return templateType === 'team-meet' ? 'team_meeting_summary' : 'general_assistant';
    default:
      return 'general_assistant';
  }
}

/**
 * Conservative decision used only when a decider throws (should never happen with
 * the current pure decider): a general-assistant answer that pulls nothing except
 * the live transcript on a live surface. Safe by construction — no documents, no
 * RAG, no Hindsight, generous latency budget.
 */
function fallbackDecision(
  input: ContextRouterInput,
  source: AnswerSource,
  t: IntelligenceTrace,
): ContextRouterDecision {
  const liveSurface = source === 'what_to_answer' || source === 'transcript';
  const decision: ContextRouterDecision = {
    useModeDocuments: false,
    useLiveTranscript: Boolean(input.hasLiveTranscript) && liveSurface,
    useHybridRag: false,
    useHindsightRecall: false,
    useMeetingSummary: false,
    useBrowserDom: false,
    useLectureMemory: false,
    useDiagramIntelligence: false,
    answerContract: 'general_assistant',
    maxLatencyMs: 2500,
    hindsightRecallTimeoutMs: 800,
    reason: 'fallback:decider_error',
    answerType: 'general_meeting_answer',
  };
  try { t.setRouting({ source, answerType: decision.answerType, answerContract: decision.answerContract, routerDecision: { fallback: true } }); } catch { /* ignore */ }
  return decision;
}

export function routeContext(
  input: ContextRouterInput,
  trace?: IntelligenceTrace | null,
): ContextRouterDecision {
  const t = trace ?? beginTrace(input.userQuery);

  const source: AnswerSource = input.source ?? 'manual_input';
  const activeModeInfo = input.activeModeInfo ?? toActiveModeInfo(input.mode);

  // planAnswer is pure today, but it's large and outside this slice's control.
  // Wrap it so a future regression can NEVER throw out of a facade and break a
  // consulting caller — the never-break-a-caller contract holds even if the
  // planner regresses. On failure, return the conservative fallback decision
  // (general assistant; nothing pulled but the live transcript on a live
  // surface) and record the error on the trace. (code-review 2026-06-12 MEDIUM)
  let plan: ReturnType<typeof planAnswer>;
  try {
    plan = planAnswer({
      question: input.userQuery,
      source,
      activeMode: activeModeInfo,
    });
  } catch (e) {
    try { t.noteError(`router_decider_threw:${e instanceof Error ? e.name : 'unknown'}`); } catch { /* ignore */ }
    return fallbackDecision(input, source, t);
  }

  const answerType = plan.answerType;
  const required = new Set(plan.requiredContextLayers);
  const forbidden = new Set(plan.forbiddenContextLayers);

  // MODE DOCUMENTS: allowed unless the plan forbids them, and only if a document
  // exists for the active mode. Coding/DSA/etc. forbid the layer, so a stored
  // document can never bleed into a pure technical answer.
  const useModeDocuments =
    Boolean(input.modeDocumentsAvailable) &&
    !forbidden.has('documents') &&
    (required.has('documents') || !isCodingAnswerType(answerType));

  // LIVE TRANSCRIPT: required layer, or any live-surface source, when a transcript exists.
  const liveSurface = source === 'what_to_answer' || source === 'transcript';
  const useLiveTranscript =
    Boolean(input.hasLiveTranscript) &&
    !forbidden.has('live_transcript') &&
    (required.has('live_transcript') || liveSurface);

  // BROWSER DOM: only when explicitly attached (it's untrusted, never auto-pulled).
  const useBrowserDom = Boolean(input.hasBrowserDom) && !isCodingAnswerType(answerType);

  // Backward-looking recall → long-term memory + meeting summaries + (future) Hindsight.
  const isRecallQuery = RECALL_RE.test(input.userQuery);
  const isInMeetingSearch = IN_MEETING_SEARCH_RE.test(input.userQuery);

  const useMeetingSummary = isRecallQuery;
  // Hindsight is for cross-meeting recall — never for coding (the spec's "do not
  // use Hindsight first for" list). It's a DECISION only here; no client is built
  // yet (deferred), but the integration point is defined.
  const useHindsightRecall =
    isRecallQuery &&
    !isInMeetingSearch &&
    !isCodingAnswerType(answerType);

  // HYBRID RAG: in-meeting search or backward recall.
  const useHybridRag = isInMeetingSearch || isRecallQuery;

  // LECTURE / DIAGRAM (Phase 6 V2): only meaningful in lecture mode.
  const lectureMode = activeModeInfo?.templateType === 'lecture' || answerType === 'lecture_answer';
  // Diagram intelligence: an explicit diagram-worthy ask in a lecture context.
  const useDiagramIntelligence = DIAGRAM_RE.test(input.userQuery) && lectureMode;
  // Lecture memory: cross-lecture/course recall asks ("which lecture mentioned X",
  // "revision plan", "last lecture") in lecture mode.
  const useLectureMemory = lectureMode && LECTURE_RECALL_RE.test(input.userQuery);

  // Latency budget — the plan already computes a first-useful budget; widen for
  // explicit deep recall, tighten for fast mode.
  let maxLatencyMs = plan.maxFirstUsefulTokenMs || 1800;
  if (isRecallQuery || isInMeetingSearch || useLectureMemory) maxLatencyMs = Math.max(maxLatencyMs, 3000);
  if (input.latencyMode === 'fast') maxLatencyMs = Math.min(maxLatencyMs, 1200);
  if (input.latencyMode === 'deep') maxLatencyMs = Math.max(maxLatencyMs, 5000);

  const answerContract = answerContractFor(answerType, activeModeInfo?.templateType);

  const reasonParts: string[] = [`answerType=${answerType}`];
  if (useModeDocuments) reasonParts.push('modeDocuments');
  if (useLiveTranscript) reasonParts.push('liveTranscript');
  if (useHybridRag) reasonParts.push('hybridRag');
  if (useHindsightRecall) reasonParts.push('hindsight');
  if (useMeetingSummary) reasonParts.push('meetingSummary');
  if (useBrowserDom) reasonParts.push('browserDom');
  if (useLectureMemory) reasonParts.push('lectureMemory');
  if (useDiagramIntelligence) reasonParts.push('diagram');
  const reason = reasonParts.join(' ');

  const decision: ContextRouterDecision = {
    useModeDocuments,
    useLiveTranscript,
    useHybridRag,
    useHindsightRecall,
    useMeetingSummary,
    useBrowserDom,
    useLectureMemory,
    useDiagramIntelligence,
    answerContract,
    maxLatencyMs,
    // Strict live recall timeout (spec: 300–800ms live). Deep mode allows the
    // global-search budget (up to 5s) since it's an explicit slow path.
    hindsightRecallTimeoutMs: input.latencyMode === 'deep' ? 3000 : 800,
    reason,
    answerType,
  };

  // Trace: router decision + one inclusion-report row per source.
  try {
    t.setRouting({
      mode: input.mode,
      source,
      answerType,
      answerContract,
      routerDecision: {
        useModeDocuments, useLiveTranscript, useHybridRag, useHindsightRecall,
        useMeetingSummary, useBrowserDom, useLectureMemory,
        useDiagramIntelligence, maxLatencyMs,
      },
    });
    const rows: Array<[string, boolean, string]> = [
      ['documents', useModeDocuments, 'low'],
      ['live_transcript', useLiveTranscript, 'low'],
      ['hybrid_rag', useHybridRag, 'medium'],
      ['hindsight_memory', useHindsightRecall, 'medium'],
      ['meeting_summary', useMeetingSummary, 'medium'],
      ['browser_dom', useBrowserDom, 'low'],
      ['lecture_memory', useLectureMemory, 'medium'],
      ['diagram_intelligence', useDiagramIntelligence, 'medium'],
    ];
    for (const [src, requested, trust] of rows) {
      t.noteContext({ source: src, trustLevel: trust, requested, retrieved: requested, included: requested, reason });
    }
  } catch { /* trace must never break routing */ }

  return decision;
}
