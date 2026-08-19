// electron/llm/gracefulRetry.ts
//
// Graceful retry — no more dead-end canned reply. Moved out of the deleted
// manualProfileIntelligence.ts in Task 8 (modes/profile unification); this
// helper is entirely neutral (it never reads any grounding source).
//
// "Could you repeat that? I want to make sure I address your question
// properly." was a single fixed string returned from THREE failure sites
// (empty stream, error catch, speculative empty). Users read it as a canned
// non-answer — especially when the same sentence appears twice in a session.
// buildGracefulRetry keeps the same safety contract (deterministic, no LLM, no
// document content, never fabricates) but:
//   - references the detected TOPIC when one is safely extractable, so the
//     retry reads as engaged ("…about the database design…") instead of deaf,
//   - varies phrasing deterministically (hash of question; not random — same
//     input → same output for testability),
//   - never echoes a question longer than a few words (no transcript dumping).

const RETRY_TEMPLATES: ReadonlyArray<(topic: string) => string> = [
  (t) => t
    ? `Could you say a bit more about ${t}? I want to make sure I answer the right thing.`
    : 'Could you repeat that? I want to make sure I address your question properly.',
  (t) => t
    ? `I didn't fully catch the question about ${t} — could you rephrase it?`
    : "I didn't fully catch that — could you rephrase the question?",
  (t) => t
    ? `Just to make sure I get this right — what specifically about ${t} would you like me to cover?`
    : 'Just to make sure I get this right — could you ask that once more?',
];

// Topic = a short noun-ish tail of the question. Conservative: strip leading
// question scaffolding, keep ≤5 words, drop if anything sensitive/odd remains.
const TOPIC_STOP_RE = /\b(salary|compensation|pay|offer|equity)\b/i;
const extractRetryTopic = (question: string): string => {
  const q = (question || '').trim().replace(/\?+$/, '');
  if (!q || q.length < 8 || q.length > 160) return '';
  if (TOPIC_STOP_RE.test(q)) return ''; // never echo money topics back
  const stripped = q
    .replace(/^(so|well|okay|ok|now|and|but|um|uh)[,\s]+/i, '')
    .replace(/^(can|could|would|will|do|does|did|are|is|was|were|have|has|had)\s+you\s+/i, '')
    .replace(/^(tell me|talk|walk me through|explain|describe)( (about|to me about|through))?\s*/i, '')
    .replace(/^(what|how|why|when|where|who)('s| is| are| was| were| do| does| did| about)?\s*/i, '')
    .trim();
  if (!stripped) return '';
  const words = stripped.split(/\s+/).slice(0, 5);
  if (words.length < 1) return '';
  const topic = words.join(' ').replace(/[.,;:!]+$/, '');
  // Reject anything that isn't a clean short noun phrase (review 2026-06-12):
  //  - pronouns ("you think we should…"),
  //  - internal punctuation (a comma means we sliced mid-clause — "John, given
  //    everything, what does" must never be echoed back),
  //  - residual question scaffolding ("…what does", "who/when/why …"),
  //  - a leading capitalized name-like token mid-question (don't echo people).
  if (/\b(you|your|we|our|i|my)\b/i.test(topic)) return '';
  if (/[,;:()]/.test(topic)) return '';
  if (/\b(what|how|why|who|when|where|which|does|do|did|think|say|said)\b/i.test(topic)) return '';
  if (/^[A-Z][a-z]+$/.test(words[0]) && !q.startsWith(words[0])) return '';
  return topic.toLowerCase();
};

/**
 * A deterministic, speakable retry line for when no answer could be produced.
 * Same input → same output (template chosen by question hash, not random).
 */
export const buildGracefulRetry = (questionHint?: string | null): string => {
  const q = (questionHint || '').trim();
  const topic = extractRetryTopic(q);
  let h = 0;
  for (let i = 0; i < q.length; i++) h = ((h << 5) - h + q.charCodeAt(i)) | 0;
  const template = RETRY_TEMPLATES[Math.abs(h) % RETRY_TEMPLATES.length];
  return template(topic);
};
