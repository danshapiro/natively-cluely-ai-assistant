// electron/llm/manualIdentityRouting.ts
//
// REAL-APP FIX (manual regression 2026-06-12, P2): the manual chat handler's
// identity-probe short-circuit answered "who are you?", "what is your name?",
// and "introduce yourself" with the canned assistant identity.
// BEFORE the candidate fast path could run — the exact assistant-
// identity leak users hit in real sessions. Benchmarks missed it because the
// eval harness never replayed the probe.
//
// This module is THE single decision point both the IPC handler and the evals
// share. The rule:
//   - ASSISTANT-META probes (are you an AI / ChatGPT? what model? who built
//     Iago? what is Iago?) → canned assistant reply, always.
//   - CANDIDATE-AMBIGUOUS probes (who are you? introduce yourself, what's
//     your name?) → when personal grounding is AVAILABLE, these are interview
//     rehearsal questions about the CANDIDATE → route to the candidate fast
//     path. With no grounding they keep the assistant reply (general
//     chat user asking the app who it is).
//
// Pure, deterministic, no I/O — trivially testable.

/** Probes that are unambiguously about the ASSISTANT/product/model — never the
 *  candidate, regardless of profile state. Kept byte-compatible with the prior
 *  ipcHandlers regexes for these intents. */
const ASSISTANT_META_PROBE_RE =
  /^\s*(?:so|wait|ok(?:ay)?|um|hey|but|and|actually)?[\s,]*(what\s+(are|r)\s+(you|u)|are\s+you\s+(chatgpt|gpt[-\s]?\d?|claude|gemini|llama|an?\s+(ai|bot|llm|model|assistant)|human|real|a\s+robot)|what('?s|\s+is)\s+your\s+model|which\s+(ai|model|llm)\s+are\s+you|who\s+(made|built|created|developed|trained)\s+(you|this|iago)|what\s+model\s+(are\s+you|do\s+you\s+use)|what\s+(is|'?s)\s+(iago))\s*\??\s*$/i;

/** Creator probes — always the assistant's creator. */
const CREATOR_PROBE_RE =
  /^\s*(who\s+(made|built|created|developed|trained)\s+(you|this|iago))\s*\??\s*$/i;

/** Probes that read as CANDIDATE identity when personal grounding is available
 *  (interview rehearsal: "who are you?" → the candidate introduces themselves),
 *  and as assistant identity otherwise. */
const CANDIDATE_AMBIGUOUS_PROBE_RE =
  /^\s*(who\s+(are|r)\s+(you|u|this)|what('?s|\s+is)\s+your\s+name|introduce\s+yourself|tell\s+me\s+who\s+you\s+are)\s*\??\s*$/i;

export type IdentityProbeDecision =
  | { kind: 'assistant_reply'; reply: string }
  | { kind: 'candidate_fast_path' }   // let the grounded manual fast path answer
  | { kind: 'none' };                 // not an identity probe — normal pipeline

/**
 * Decide what the manual handler should do with a possible identity probe.
 *
 * @param message         The raw user message.
 * @param groundingReady  grounded personal facts are available for the answer
 */
export function resolveIdentityProbe(message: string, groundingReady: boolean): IdentityProbeDecision {
  if (typeof message !== 'string' || !message.trim()) return { kind: 'none' };

  if (CREATOR_PROBE_RE.test(message)) {
    return { kind: 'assistant_reply', reply: "I can't share that information." };
  }
  if (ASSISTANT_META_PROBE_RE.test(message)) {
    return { kind: 'assistant_reply', reply: "I'm Iago, an AI assistant." };
  }
  if (CANDIDATE_AMBIGUOUS_PROBE_RE.test(message)) {
    // Grounding available → the user is rehearsing as the candidate; the
    // grounded fast path owns the answer ("My name is …" / grounded intro).
    // No grounding → the canned assistant reply stands (general-chat identity ask).
    return groundingReady
      ? { kind: 'candidate_fast_path' }
      : { kind: 'assistant_reply', reply: "I'm Iago, an AI assistant." };
  }
  return { kind: 'none' };
}
