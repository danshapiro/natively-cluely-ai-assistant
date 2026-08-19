// electron/llm/streamContextPolicy.ts
//
// Optional routing info threaded from a caller that already computed an
// AnswerPlan down to the central execution choke-point (LLMHelper._streamChatInner).
//
// Task 8 removed the profile/knowledge intercept (there is no longer any
// knowledge-mode injection to gate — the only context a stream receives besides
// the transcript is the active mode's prompts + documents, and those are
// always-on when a mode is active). This module keeps ONLY the neutral route
// shape so existing callers keep compiling: no LLM, no I/O, purely a data
// carrier of already-computed plan values.

import type { AnswerType, ContextLayer } from './AnswerPlanner';

/**
 * Optional routing info threaded from a caller that already computed an
 * AnswerPlan. When absent, the execution path keeps its legacy behavior
 * (default answer type, no extra exclusion) so no existing caller breaks.
 */
export interface StreamRouteOptions {
  /** The plan's answer type. */
  answerType?: AnswerType;
  /** The plan's forbidden context layers — the authoritative exclusion list. */
  forbiddenContextLayers?: ContextLayer[];
}
