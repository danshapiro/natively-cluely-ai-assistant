// scripts/lib/live-modes/canary.mjs
//
// Synthetic provider-request packets built from the modes live fixture in the
// EXACT production assembly order (PromptAssembler + LLMHelper codex prompt):
//
//   [global provider system prompt: CORE_IDENTITY …]  (stdin head)
//   <active_mode_system_prompt>   (fixture mode system prompt, guarded)
//   <active_mode_user_prompt>     (fixture mode user prompt, guarded)
//   <active_mode_pinned_documents> (full pinned docs — head + tail sentinels)
//   <active_mode_retrieved_context …> (the retrieved OBSIDIAN_PORTCULLIS chunk)
//   <live_transcript …>            (windowed transcript; question is the tail)
//
// Used by the --verifyOnly demo path and the runner/gate tests so the gate's
// assertion battery can run with zero electron bundles, zero DB, zero codex.
// Pure module: imports only the fixture generator.

import { SENTINELS } from '../modes-live/fixture.mjs';

// Same base shape as CodexCliService.buildArgs with the intentional
// CLI-default model path (--model omitted).
export const CANARY_CODEX_ARGS = Object.freeze([
  'exec', '--json', '--color', 'never', '--sandbox', 'read-only',
  '-c', 'approval_policy="never"', '-c', 'features.shell_tool=false',
  '-c', 'features.unified_exec=false', '--skip-git-repo-check',
]);

// Stable excerpt of the production CORE_IDENTITY block (electron/llm/prompts.ts)
// — enough for the system-prompt sentinel without duplicating the whole prompt.
export const CANARY_CORE_IDENTITY = [
  '<core_identity>',
  'You are Iago, an AI assistant. You support live meetings and conversations (interviews, sales calls, meetings, lectures) AND answer questions directly when the user asks.',
  '</core_identity>',
  '',
  '<universal_behavior>',
  '- Get to substance fast. No filler, no pleasantries.',
  '</universal_behavior>',
].join('\n');

const DAY_MS = 24 * 3600 * 1000;

/** The production transcript surface for a saved window (seconds), oldest→newest. */
function windowedTurns(fixture, windowSeconds, now) {
  const cutoff = now - windowSeconds * 1000;
  return fixture.turns.filter((t) => t.timestamp >= cutoff);
}

function formatTurns(turns) {
  // Mirrors the production cleaner (transcriptCleaner + formatTranscriptForLLM):
  // turns are cleaned (lowercase, leading-filler strip) before assembly and
  // rendered as "[ROLE]: text" lines. Production tags the DM as the
  // interviewer and the player as "ME" for the DM-copilot mode surface.
  return turns
    .map((t) => {
      const role = (t.role ?? t.speaker) === 'interviewer' ? 'INTERVIEWER' : 'ME';
      return `[${role}]: ${cleanTurnText(t.text)}`;
    })
    .join('\n');
}

function sentinelContext(text, needle, pad = 60) {
  const i = text.indexOf(needle);
  if (i === -1) return '';
  return text.slice(Math.max(0, i - pad), i + needle.length + pad);
}

/** Mirrors PromptAssembler's escapeUserContent for user-authored content. */
export function escapeUserContent(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Mirrors transcriptCleaner.cleanText's observable effects on this fixture:
// lowercase, dedupe consecutive words, strip a leading/trailing filler run
// ("so," in the fixture question), squeeze punctuation runs and spaces.
const CANARY_FILLER_WORD = /^(uh|um|ah|hmm|hm|er|erm|right|like|well|so|sure|great|nice|perfect|cool|ok|okay|yes|no|alright)$/;
const CANARY_FIRST_TOKEN = /^\s*[^\w']*([\w']+)/;
function cleanTurnText(text) {
  let out = String(text).toLowerCase();
  out = out.replace(/\b(\w+)(\s+\1)+\b/g, '$1');
  for (;;) {
    const m = out.match(CANARY_FIRST_TOKEN);
    if (!m || !CANARY_FILLER_WORD.test(m[1])) break;
    out = out.slice(m[0].length);
  }
  out = out.replace(/\s+([.,!?;:])/g, '$1');
  out = out.replace(/([.,!?;:])+/g, '$1');
  out = out.replace(/\s+/g, ' ');
  return out.trim();
}

/**
 * The assembled provider stdin (the "packet" the observer reports) in
 * production block order, built from the fixture. Requires fixture built with
 * an explicit `now` so window membership is deterministic here.
 */
export function buildCanaryProviderPacket(fixture, { now = fixture.turns[fixture.turns.length - 1].timestamp } = {}) {
  const answerWindow = fixture.transcriptPolicy.answerContextWindowSeconds;
  const transcriptText = formatTurns(windowedTurns(fixture, answerWindow, now));
  const pinnedBody = fixture.pinnedDocuments.map((d) => d.content.trim()).join('\n\n');
  const retrievedSnippet = sentinelContext(
    fixture.unpinnedDocuments.map((d) => d.content).join('\n\n'),
    SENTINELS.unpinnedRetrieval,
    400,
  );
  const userMessage = [
    `<active_mode_system_prompt>`,
    `  <text>${escapeUserContent(fixture.modeSettings.systemPrompt)}</text>`,
    `</active_mode_system_prompt>`,
    ``,
    `<active_mode_user_prompt>`,
    `  <text>${escapeUserContent(fixture.modeSettings.userPrompt)}</text>`,
    `</active_mode_user_prompt>`,
    ``,
    `<active_mode_pinned_documents>`,
    escapeUserContent(pinnedBody),
    `</active_mode_pinned_documents>`,
    ``,
    `<active_mode_retrieved_context source="mode_retrieval">`,
    escapeUserContent(retrievedSnippet),
    `</active_mode_retrieved_context>`,
    ``,
    `<live_transcript trust_level="untrusted">`,
    escapeUserContent(transcriptText),
    `</live_transcript>`,
  ].join('\n');
  // LLMHelper.buildCodexCliPrompt: [systemPrompt, userContent].join('\n\n').
  return `${CANARY_CORE_IDENTITY}\n\n${userMessage}`;
}

/** The fast-gate provider request: gate prompt + saved fast-gate transcript window. */
export function buildCanaryFastGatePacket(fixture, { now = fixture.turns[fixture.turns.length - 1].timestamp } = {}) {
  const gateWindow = fixture.transcriptPolicy.fastGateWindowSeconds;
  const gatePrompt = fixture.modeSettings.triggerConfig.fastModelGate.gatePrompt;
  return `${gatePrompt}\n\n${formatTurns(windowedTurns(fixture, gateWindow, now))}`;
}

/**
 * The retrieval scoring surface the engine computes: the query (recent
 * question + retrieval-window transcript, as the engine builds it), the
 * combined scoring input (query + transcript — what both retrievers
 * tokenize), and the aggregate of every call (single call here).
 */
export function buildCanaryRetrievalInputs(fixture, { now = fixture.turns[fixture.turns.length - 1].timestamp } = {}) {
  const retrievalWindow = fixture.transcriptPolicy.retrievalQueryWindowSeconds;
  const windowed = formatTurns(windowedTurns(fixture, retrievalWindow, now));
  const query = `${fixture.recentQuestion}\n${windowed}`;
  const combined = `${query}\n${windowed}`;
  return { query, combined, all: combined };
}

void DAY_MS;
