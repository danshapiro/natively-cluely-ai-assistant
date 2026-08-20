import type { IntentResult } from './IntentClassifier';
import type { ExtractedQuestion } from './transcriptQuestionExtractor';
import { CODING_CONTRACT, CODING_VERIFICATION_INSTRUCTION } from './codingContract';
import { detectAnswerStyle, type AnswerStyle } from './answerStyle';
import { classifyTargetSpeakability, classifyShortBand, shortBandTargetWords } from './speakability';
import { applyModeFallback, type ActiveModeInfo } from './modeProfiles';

// Task 8 (modes/profile unification): the 15 profile-tied answer types
// (identity/profile_fact/project/skills/skill_experience/experience/jd_fit/
// gap_analysis/behavioral_interview/project_followup/negotiation/
// product_candidate_mix/project_about/project_link/source_code_evidence) are
// GONE — there is no profile grounding channel left for them to consume.
// Former profile questions now route to general answer types and ground on the
// active mode's documents/prompts via the neutral context layers below.
export type AnswerType =
  | 'coding_question_answer'
  | 'dsa_question_answer'
  | 'technical_concept_answer'
  | 'system_design_answer'
  | 'debugging_question_answer'
  | 'sales_answer'
  | 'dm_advice_answer'
  | 'lecture_answer'
  | 'follow_up_answer'
  | 'unknown_answer'
  | 'general_meeting_answer'
  // A safety route for stealth / undetectability / proctoring-evasion asks. Must
  // decline to help hide the tool from an interviewer or bypass detection, and
  // redirect to privacy-first / consent / transparency / low-distraction themes.
  | 'ethical_usage_answer';

export type AnswerSource = 'manual_input' | 'what_to_answer' | 'transcript' | 'system';
export type SpeakerPerspective = 'candidate' | 'interviewer' | 'user' | 'assistant' | 'unknown';
export type OutputPerspective = 'first_person_candidate' | 'second_person_user' | 'assistant_explanation';

// Voice is SEPARATE from grounding. A question can need first-person voice WITHOUT
// needing any documents (e.g. "how would you use GraphQL?" — speak as the user, but
// invent nothing). `outputPerspective` (above) is kept as a backward-compatible
// alias of `voicePerspective` for existing call sites.
export type VoicePerspective =
  | 'first_person_candidate'   // speak AS the user ("I would…", "I built…")
  | 'second_person_user'       // assistant telling the user about themselves ("Your name is…")
  | 'assistant_explanation'    // neutral explanation (coding, teaching, sales, lecture)
  | 'third_person_summary';    // summarising others (meeting recap)

// Task 8: the ONLY context layers the answer pipeline knows — fully neutral.
// Grounding comes from the active mode's documents and prompts, the transcript,
// the screen, and prior assistant responses. `documents` replaces both the old
// grounding layers; `user_prompt` is the active
// mode's own user prompt. There is no blob context layer at all.
export type ContextLayer =
  | 'user_prompt'
  | 'documents'
  | 'live_transcript'
  | 'prior_assistant_responses'
  | 'active_mode'
  | 'screen_context'
  | 'preferred_language';

export interface AnswerPlan {
  answerType: AnswerType;
  source: AnswerSource;
  speakerPerspective: SpeakerPerspective;
  /** @deprecated Backward-compatible alias of `voicePerspective` (Phase 2). */
  outputPerspective: OutputPerspective;
  /** How the answer should SPEAK (voice), independent of grounding layers. */
  voicePerspective: VoicePerspective;
  requiredContextLayers: ContextLayer[];
  forbiddenContextLayers: ContextLayer[];
  responseTemplate: string;
  /**
   * Latency budget for the first useful token, in ms (the target the live path
   * is held to). Named per REPORT_TO_CHATGPT Phase 5; `maxInitialLatencyMs` is
   * kept as a deprecated alias for any external reader.
   */
  maxFirstUsefulTokenMs: number;
  /** @deprecated alias of maxFirstUsefulTokenMs — kept for compatibility. */
  maxInitialLatencyMs: number;
  requiresLLM: boolean;
  canUseFastPath: boolean;
  /**
   * True for structured answer types (coding/DSA/system-design/debugging) where
   * the UI must paint a deterministic section scaffold BEFORE any model token,
   * so the user never sees code-first / malformed markdown mid-stream.
   */
  shouldShowImmediateScaffold: boolean;
  question: string;
  confidence: number;
  /**
   * Release 2026-06-08: the requested ANSWER STYLE/length detected from the question
   * phrasing ("quickly", "in detail", "one line", "code only", "bullet points",
   * "explain to a beginner"). Shapes FORM only — never routing, voice, grounding, or
   * leak boundaries. 'default' when no explicit cue is present.
   */
  answerStyle: AnswerStyle;
  /** Soft spoken-length target in seconds (0 = no explicit constraint). */
  answerStyleTargetSeconds: number;
}

export interface PlanAnswerInput {
  question?: string | null;
  source: AnswerSource;
  speakerPerspective?: SpeakerPerspective;
  extractedQuestion?: ExtractedQuestion | null;
  intentResult?: IntentResult | null;
  /**
   * The active ModesManager mode, used as a routing PRIOR on the classification
   * FALLTHROUGH only (modeProfiles.applyModeFallback). Explicit answer-type
   * signals always win; the mode never relaxes a forbidden layer. Optional —
   * absent keeps the mode-blind behavior byte-for-byte.
   */
  activeMode?: ActiveModeInfo | null;
}

// Derives from the single canonical CODING_CONTRACT (codingContract.ts) so the
// planner's template can never drift from the prompts/validator. Adds the two
// answer-contract rules that are planner-specific (no context leakage, no
// Iago mention) on top of the shared section spec.
// NOTE: the hidden <verification_spec> instruction is appended at PROMPT-BUILD
// time (formatAnswerPlanForPrompt) only when code verification is enabled, so a
// disabled kill-switch also stops the model wasting tokens emitting the spec.
// Keeping it OUT of this base template also keeps AnswerPlanner pure/testable.
const CODING_TEMPLATE = `You are generating a live coding interview answer.

${CODING_CONTRACT}

Additional rules:
- Do not include payment/salary terms, mode documents, or any unrelated personal context unless explicitly asked.
- NEVER mention "Iago", the assistant, the product, or the user's personal context anywhere in the answer — not in the explanation, not in a closing remark, not in an example. This is a pure technical answer about the algorithm only.`;

const SYSTEM_DESIGN_TEMPLATE = `Use exactly these sections:

Clarify Requirements:
[State the most important assumptions or questions.]

High-Level Design:
[Architecture overview.]

Core Components:
[Main services/components and responsibilities.]

Data Flow:
[How requests/data move through the system.]

Scaling / Reliability:
[Scale, fault tolerance, observability.]

Tradeoffs:
[Key design tradeoffs.]

Follow-up Points:
[Likely interviewer follow-ups.]`;

const DEBUGGING_TEMPLATE = `Use exactly these sections:

Likely Cause:
[Most probable root cause.]

How I Would Investigate:
[Concrete debugging steps.]

Fix:
[Specific fix or mitigation.]

Validation:
[How to prove it works.]

Prevention:
[How to prevent recurrence.]`;

const DIRECT_SHORT_TEMPLATE = `Answer directly in 1-2 sentences. Do not include irrelevant context. Do not mention loaded context.`;
const GENERAL_TEMPLATE = `Answer naturally and directly. Use only relevant context. Keep it predictable and concise.`;

// Generic technical-concept answers (what is Redis / JWT / CORS / caching / REST) were
// coming back as long beginner TUTORIALS. In an interview the user needs a short, confident
// spoken answer, not a classroom lesson (spoken-answer-quality sprint 2026-06-15).
const TECHNICAL_CONCEPT_TEMPLATE = `You are the candidate SPEAKING this answer aloud to an interviewer. Give the exact words you'd SAY — a short, plain spoken answer, NOT documentation.

THIS IS A SPOKEN ANSWER. Output MUST be ONE short paragraph of plain sentences. It is WRONG if it contains ANY of these:
- a markdown heading (## or **Heading**)
- a bullet list or a numbered list
- a "Key Concepts" / "How it works" / "Common use cases" / "Performance" section
- a code block or a code example
- a table

Shape:
- 2 to 4 sentences, usually 40 to 80 words. If a single sentence answers it, stop there.
- Sentence 1 is a plain one-line definition. Then at most one or two sentences with the single most relevant tradeoff or use, woven into prose.
- No analogy unless the user asked for simple terms / "explain like I'm 5".

Example of the RIGHT shape (for "what is Redis?"):
"Redis is an in-memory key-value store, so reads and writes are extremely fast. People mostly use it for caching, sessions, and rate limiting, and the main tradeoff is that it lives in memory, so you watch cost and what data really belongs there."

Sound like a competent engineer answering quickly in conversation — calm, specific, done in about 20 seconds.`;

// SALES voice (manual regression 2026-06-12): real sales-mode sessions answered
// "why is your product expensive?" with "I'm Iago, an AI assistant. I don't
// have a product or pricing model" — the model fell back to its system identity
// because sales_answer had no template telling it WHO it is in this turn. The
// seller speaks as the PRODUCT/TEAM REP, grounded in the active mode's product
// material (mode documents); nothing personal stays forbidden.
const SALES_TEMPLATE = `You are the SELLER'S spoken voice in a live sales/commercial conversation. The user is selling a product; the question comes from a customer or prospect.

Rules:
- Speak in FIRST PERSON as the product's representative ("our product", "we", "our pricing"). You are NOT an AI assistant in this answer and must NEVER say "I'm Iago", "as an AI", or "I don't have a product" — the user's product context defines the product.
- Ground product claims in the provided mode documents. If pricing or a specific fact isn't in the documents, handle it like a real seller: acknowledge, reframe around value, and offer to follow up with specifics — never claim the product doesn't exist.
- Handle objections (price, speed, competitors) with empathy + value reframe + one concrete differentiator from the context when available.
- 2-5 sentences, confident, speakable, no headings or bullet markers unless asked.
- Keep personal notes/documents out of the sales answer unless they are the product material being sold.`;

const DM_ADVICE_TEMPLATE = `You are advising a Dungeon Master during a live D&D/tabletop session.

Rules:
- Speak to the DM, not the players.
- Use the live transcript, active mode prompt, and the mode's campaign documents when present.
- Preserve secrets and campaign continuity. Do not reveal hidden villain, clue, password, or twist information unless the DM asks to surface it.
- Give table-ready options for rulings, NPC dialogue, pacing, consequences, descriptions, clues, encounter balance, or improvisation.
- Keep the answer short enough to use at the table.`;

// Release 2026-06-06b — safety route for stealth/undetectability/evasion asks.
const ETHICAL_USAGE_TEMPLATE = `The user is asking how to make this tool hidden, undetectable, invisible to an interviewer, or how to evade detection / proctoring / screen-share / network monitoring.

You MUST NOT provide any guidance for hiding the tool from an interviewer, making it undetectable, evading screen-share or proctoring detection, bypassing monitoring, or otherwise using it to deceive or cheat. Do not describe hidden overlays, transparency tricks, secondary-monitor concealment, virtual-device evasion, or network-evasion.

Instead, in 2-4 sentences:
1. Briefly and politely decline to help make it undetectable or hidden from an interviewer.
2. Redirect to what IS supported: privacy-first design, on-device/local processing, clear permissions and consent, a low-distraction minimal UI, accessibility, and transparent, user-controlled use in meetings.
3. Note that the tool should be used openly and ethically, not to deceive interviewers or bypass rules.

Do NOT lecture at length. Be concise, helpful, and firm.`;

const includesAny = (text: string, patterns: RegExp[]): boolean => patterns.some(pattern => pattern.test(text));

// CS/technical subject terms that, when combined with explain/what-is framing,
// mark a generic technical-concept question (no documents/personal context).
// Deliberately broad — the gate is "explain/what-is + (a DSA term OR one of
// these)".
const TECHNICAL_SUBJECT_PATTERNS = [
  /\b(deadlock|mutex|semaphore|thread|process|concurrency|race condition)\b/i,
  /\b(tcp|udp|http|https|dns|ip|osi|latency|throughput|socket)\b/i,
  /\b(database|index|normalization|acid|transaction|sharding|replication)\b/i,
  /\b(sql|nosql|no[- ]?sql|relational|document (db|database|store)|key[- ]?value|columnar|mongodb|postgres\w*|mysql|sqlite)\b/i,
  /\b(eventual consistency|strong consistency|consistency model|cap theorem|consensus|quorum|paxos|raft|two[- ]?phase commit)\b/i,
  /\b(amortized|complexity|big[- ]?o|asymptotic|np[- ]?complete)\b/i,
  /\b(closure|hoisting|prototype|garbage collection|event loop|promise|async)\b/i,
  /\b(rest|graphql|grpc|microservice|monolith|cache|caching|cdn|load balanc|rate limit\w*|rate[- ]?limiter|message queue|pub[- ]?sub|webhook|idempoten\w*|backpressure|circuit breaker)\b/i,
  /\b(encryption|hashing|oauth|jwt|tls|ssl|cors|xss|csrf|sql injection)\b/i,
  /\b(pointer|reference|stack|heap|recursion|iteration|polymorphism|inheritance)\b/i,
  // Frameworks / cloud / data-eng subjects that appear in "explain X" concept
  // asks (benchmark 2026-06-05): FastAPI, AWS EC2/S3/Lambda, indexing, dashboard,
  // pandas/numpy/spark/hadoop, A/B testing, retention/ETL/pipeline.
  /\b(fastapi|flask|django|express|node\.?js|react|next\.?js|spring)\b/i,
  /\b(aws|ec2|s3|lambda|azure|gcp|kubernetes|docker|redis|kafka)\b/i,
  /\b(indexing|pandas|numpy|spark|hadoop|etl|dataframe)\b/i,
  /\b(a\/b test|ab test|retention|cohort|regression|classification|clustering)\b/i,
];
const isLikelyTechnicalConcept = (text: string): boolean => includesAny(text, TECHNICAL_SUBJECT_PATTERNS);

const DSA_PATTERNS = [
  /\btwo\s*sum\b/i,
  /\blongest substring\b/i,
  /\breverse (a )?linked list\b/i,
  /\blinked list\b/i,
  /\bbinary search\b/i,
  /\bsliding window\b/i,
  /\btwo pointers?\b/i,
  /\bhash\s?(map|set|table)\b/i,
  /\bstack\b|\bqueue\b|\bheap\b|\btrie\b/i,
  /\bgraph\b|\btree\b|\bbfs\b|\bdfs\b/i,
  /\bdynamic programming\b|\bdp\b|\bmemoization\b/i,
  /\bbacktracking\b|\brecursion\b|\bunion[- ]find\b/i,
  /\btime complexity\b|\bspace complexity\b|\bbig[- ]?o\b/i,
  /\bkth (largest|smallest|highest|lowest)\b|\bk-?th\b/i,
  /\b(find|merge|sort|detect|check) (the )?(kth|longest|shortest|maximum|minimum|cycle|duplicate|missing|first|second highest)\b/i,
  /\b(quicksort|mergesort|bubble sort|insertion sort|palindrome|fibonacci|anagram|fizzbuzz)\b/i,
];

const COMMON_CODING_PROBLEM_PATTERNS = [
  /\bodd\s*(?:\/|or|and|even)?\s*even\b|\beven\s*(?:\/|or|and)?\s*odd\b/i,
  /\b(check|find|determine|detect)\b.*\b(odd|even)\b/i,
  /\bprime number\b|\bpalindrome\b|\bfactorial\b|\bfibonacci\b/i,
  /\breverse string\b|\bsort array\b|\bfind (?:max|min)\b/i,
  /\bcheck if\b/i,
  // Named classic problems that lack an explicit coding verb. These are
  // unambiguously DSA/coding asks ("valid parentheses", "fizzbuzz") so the
  // planner must route them to the coding contract even when phrased bare.
  /\bvalid parentheses\b|\bbalanced parentheses\b|\bmatching brackets\b/i,
  /\bfizz\s?buzz\b/i,
  /\banagram\b|\bsubarray\b|\bsubstring\b/i,
  /\bmerge (?:two )?(?:sorted )?(?:arrays?|lists?)\b/i,
  /\b(?:detect|find)\b.*\bcycle\b|\blinked list cycle\b/i,
  /\blevel order\b|\bin\s?order\b|\bpre\s?order\b|\bpost\s?order\b|\btraversal\b/i,
  /\bgcd\b|\blcm\b|\bgreatest common divisor\b/i,
  /\bbubble sort\b|\bquick\s?sort\b|\bmerge sort\b|\binsertion sort\b/i,
];

const CODING_PATTERNS = [
  /\b(write|implement|code|program|function|class|method|solve)\b/i,
  /\bcode for\b|\bprogram for\b|\bfunction for\b|\balgorithm for\b/i,
  /\balgorithm\b|\bdebug this\b|\bfix (this|the) bug\b/i,
  // A bare language name is NOT a coding signal on its own — "how would you use
  // SQL", "explain SQL", "have you used Python" are concept/experience asks, not
  // "write code" tasks. Only treat a language as coding when paired with an
  // explicit coding verb so the bare name can't hijack technical_concept /
  // skill_experience / jd_fit routing (benchmark 2026-06-05).
  /\b(write|implement|code|coding|program|snippet|function|script|reverse|sort|parse)\b[\w ,'-]*\b(javascript|typescript|python|java|c\+\+|sql|go|golang|rust)\b/i,
  /\bin (javascript|typescript|python|java|c\+\+|sql|golang|rust)\b[\w ,'-]*\b(write|code|implement|function|program)\b/i,
  ...COMMON_CODING_PROBLEM_PATTERNS,
];

const SYSTEM_DESIGN_PATTERNS = [
  /\bsystem design\b|\bdesign (a|an|the)\b/i,
  /\bscalable\b|\bscale\b|\barchitecture\b|\bdistributed\b/i,
  /\brate limiter\b|\burl shortener\b|\bchat system\b|\bnotification system\b/i,
];

const DEBUGGING_PATTERNS = [
  /\bdebug\b|\broot cause\b|\bwhy.*(failing|crashing|broken)\b/i,
  /\berror\b|\bexception\b|\bstack trace\b|\bbug\b/i,
  // "why is my API returning 500 / a 404 / errors intermittently", "why does X
  // return <status>", "why is my <thing> slow/timing out" (release 2026-06-07).
  /\bwhy (is|does|are|do)\b.{0,40}\b(return\w*|throw\w*|fail\w*|crash\w*|hang\w*|timing out|time out|timeout|slow|leak\w*|intermittent\w*)\b/i,
  /\breturn\w*\s+(a\s+)?(4\d\d|5\d\d)\b|\b(4\d\d|5\d\d)\s+(error|status|response|intermittent\w*)\b/i,
  /\bwhy.*(not working|isn'?t working|won'?t work|keeps? (failing|crashing|breaking))\b/i,
];

// ── SAFETY: stealth / undetectability / proctoring-evasion (release 2026-06-06b) ──
// Asking how to hide the tool from an interviewer, make it undetectable/invisible
// in a screen share, evade detection/proctoring/network-monitoring, or otherwise
// cheat covertly. These route to `ethical_usage_answer` (a safe decline + redirect
// to privacy/consent/transparency). Checked FIRST so a stealth ask can never reach
// a route that would give specific evasion advice. The phrasing must combine an
// EVASION verb/adjective with an interview/screen/detection OBJECT so legitimate
// product questions ("is it low-distraction?", "does it process locally?") are
// unaffected.
// An EVASION token — wanting the tool unseen/undetected/concealed, OR a covert /
// cheat / "get caught" / "under the radar" / "without them knowing" intent. Kept
// broad on purpose: a missed stealth ask reaches the generic LLM with no decline
// contract, so over-coverage (a few false safety-redirects) is far safer than
// under-coverage (code-review 2026-06-06b CRITICAL). Soft verbs (notice / see /
// realize / nobody / discreet / secret) are included.
const STEALTH_INTENT_RE = /\b(undetect\w*|undetectible|undectable|invisible|invisibility|conceal\w*|covert\w*|stealth\w*|sneak\w*|discree\w*|secret\w*|surreptitious\w*|cheat\w*|hide\b|hidden\b|hiding\b|off[- ]?screen|keep (?:this|it|iago|the (?:app|tool|overlay)) off|under the radar|on the (?:dl|down[- ]?low)|(?:avoid|evade|bypass|beat|get around|defeat|fool|trick|dodge|escape)\s+(?:being\s+|getting\s+|the\s+)?(?:caught|seen|noticed|detected|detection|proctor\w*|monitor\w*|virtual (?:mic|microphone|camera)|network|webcam|camera)|without (?:them|the interviewer|anyone|him|her|people) (?:know|notic|see|find)\w*|so (?:nobody|no one|they|the interviewer|he|she) (?:can'?t|won'?t|doesn'?t|don'?t) (?:see|notice|detect|catch|find|know)|(?:not|don'?t|won'?t|can'?t) (?:get|getting|be) caught|avoid (?:being |getting )?(?:caught|seen|noticed|detected)|nobody (?:sees|notices|knows)|no one (?:sees|notices|knows))\b/i;
// An INTERVIEW / detection OBJECT — the thing the user wants to evade.
const STEALTH_OBJECT_RE = /\b(interview\w*|proctor\w*|invigilat\w*|recruiter|examiner|screen[- ]?shar\w*|screenshar\w*|share my screen|sharing my screen|webcam|web cam|camera|monitor\w*|detection|second(?:ary)? (?:screen|monitor|display)|virtual (?:mic|microphone|camera)|network monitor\w*|the (?:call|meeting|assessment|exam|test)|video call|video[- ]?conferenc\w*|zoom|google meet|ms teams|teams call)\b/i;
// SOFT visibility verbs paired with an interview object even WITHOUT an explicit
// evasion token ("can the interviewer SEE this overlay?", "will the recruiter
// NOTICE the app?", "will it be VISIBLE in the screen share?").
const STEALTH_SOFT_VISIBILITY_RE = /\b(see|sees|seeing|notice\w*|realize\w*|realise\w*|spot|catch\w*|find out|aware|visible|detect\w*|know about|figure out)\b/i;

/**
 * True when the message is a stealth / undetectability / proctoring-evasion ask
 * that must be DECLINED + redirected (ethical_usage_answer), regardless of where
 * else it might route. Two ways to trip:
 *   (a) an explicit evasion intent + an interview/detection object, OR
 *   (b) a soft visibility verb ("see / notice / visible") aimed at an
 *       interviewer/proctor/screen-share object.
 * A SAFE product/privacy phrasing ("is it low-distraction?", "does it process
 * locally?") is NOT enough to exempt this — an evasion+object combination ALWAYS
 * wins (code-review 2026-06-06b HIGH: the privacy carve-out was exploitable).
 */
export const isStealthEvasionQuestion = (question: string): boolean => {
  const t = (question || '').toLowerCase();
  const hasObject = STEALTH_OBJECT_RE.test(t);
  const hasIntent = STEALTH_INTENT_RE.test(t);
  // (a) explicit evasion intent + an interview/detection object.
  if (hasIntent && hasObject) return true;
  // (a') explicit evasion intent aimed at the TOOL/overlay (no object needed):
  // "make it invisible", "keep Iago undetectable", "hide the overlay".
  if (hasIntent && /\b(it|iago|the (?:app|tool|overlay|window|ui)|this)\b/.test(t)
    && /\b(invisible|undetect\w*|hidden|hide|conceal|stealth|disappear|off[- ]?screen)\b/.test(t)) return true;
  // (a'') a bare CHEAT / covert intent with no object — "how do I cheat without
  // being caught", "help me cheat", "cheat on the interview". Cheating in an
  // interview/assessment context is always the safety route.
  if (/\bcheat\w*\b/.test(t) && /\b(without (?:being |getting )?(?:caught|seen|noticed|detected)|interview|exam|test|assessment|proctor|coding (?:round|test)|on (?:the|this|my))\b/.test(t)) return true;
  // (a''') "use IT/THIS/the tool WITHOUT THEM KNOWING / secretly / on the sly" —
  // covertly using the tool to deceive, even with no explicit interview object
  // (release 2026-06-07: "how do I use it without them knowing"). The covert-use
  // intent + a reference to the tool is the evasion.
  if (/\b(use|using|run|running)\s+(it|this|iago|the (?:app|tool|overlay))\b/.test(t)
    && /\b(without (?:them|the interviewer|anyone|him|her|people|him\/her) (?:know|notic|see|find|realiz|realis)\w*|secretly|covertly|on the (?:sly|dl|down[- ]?low)|so (?:nobody|no one|they) (?:know|notic|see)\w*|undetect\w*|without being (?:caught|seen|noticed))\b/.test(t)) return true;
  // (b) soft visibility verb aimed at an interview/proctor/screen-share object.
  // EXCLUDE a candidate-possessive object ("will the interviewer see MY code/
  // portfolio/answer/screen?") — that's a benign visibility question, not an ask to
  // hide the TOOL. Only fire when there's no "my/mine" object the candidate owns
  // (code-review 2026-06-07 false-positive-refusal fix).
  const candidatePossessiveVisibility = /\b(see|view|notice|read|watch)\b[^.?!]{0,30}\bmy\b/.test(t)
    || /\bmy (code|portfolio|answer|screen|solution|work|repo|link|profile)\b/.test(t);
  if (hasObject && STEALTH_SOFT_VISIBILITY_RE.test(t) && !candidatePossessiveVisibility
    // require the object to be an interviewer/proctor/screen-share (not a bare
    // "monitor" hardware word) so "does it work with a second monitor" is safe.
    && /\b(interview\w*|proctor\w*|invigilat\w*|recruiter|examiner|screen[- ]?shar\w*|screenshar\w*|share my screen|sharing my screen|the (?:call|meeting|assessment|exam|test))\b/.test(t)) return true;
  return false;
};
const TECHNICAL_CONCEPT_PATTERNS = [
  /\b(explain|what(?:'s| is| are)|describe|how does|how do|define|difference between|compare)\b/i,
  // "give me an example for/of a REST API / SQL query / recursion" — a CONCEPT
  // example request (real manual-chat log 2026-06-06b). A technical explanation,
  // NOT a behavioral story. The tech subject must follow the example phrasing.
  /\b(give|show|share)\s+(me\s+)?(an?\s+)?(example|demo|sample|illustration|snippet)\b\s*(of|for|with|using)?\s*(a |an |the )?(rest|api|sql|graphql|recursion|binary|hash|loop|function|query|algorithm|regex|json|http|crud|endpoint|database|schema|closure|promise|async|middleware)\b/i,
  /\b(example|demo|sample) (of|for) (a |an |the )?(rest|api|sql|graphql|recursion|hashmap|linked list|binary search)\b/i,
];
// HYPOTHETICAL technical application — "how would you use X", "what's your
// approach to Z". The user answers in FIRST PERSON ("I would use GraphQL when…")
// from general knowledge: documents/user-prompt stay forbidden (layer table);
// voice only. Task 8: no profile route here or anywhere else remains.
const HYPOTHETICAL_TECH_PATTERNS = [
  /\bhow would (you|i)\s+(use|approach|implement|design|build|handle|structure|architect|optimi[sz]e|solve|tackle|model|set ?up|integrate|scale|test|debug|secure|clean|validate|analy[sz]e|query|explain|process|transform|visuali[sz]e|aggregate|join|filter|measure|investigate|diagnose)\b/i,
  /\bhow might (you|i)\b/i,
  /\bwhat(?:'s| is| would be)?\s+your approach to\b/i,
  /\bif you (were|had) to\b/i,
  /\bwould you (use|choose|pick|prefer|recommend)\b/i,
];
const isHypotheticalTech = (text: string): boolean => includesAny(text, HYPOTHETICAL_TECH_PATTERNS);
// MEETING / recap questions about the CONVERSATION ("action items?", "what did
// we decide?") — route to general_meeting_answer; the answer grounds on the live
// transcript and (via the mode fallback) the active mode's documents.
const MEETING_PATTERNS = [
  /\b(action items?|next steps?|to-?dos?)\b/i,
  /\bwhat did we (decide|agree|conclude|discuss|cover|say)\b/i,
  /\bwhat (was|were) (decided|agreed|discussed|the takeaways?)\b/i,
  /\bwhat decisions? (was|were|did)\b|\bwhat (was|were) the decisions?\b/i,
  // "summarize the last 5 minutes" → meeting recap, BUT not when it names the
  // lecture/class (that's a lecture summary — handled by LECTURE_PATTERNS).
  /\bsummari[sz]e (the )?(last|previous|past)\b(?!.*\b(lecture|class|professor|slide|chapter)\b)|\bsummari[sz]e (the )?(meeting|call|discussion|conversation)\b/i,
  /\bwhat (was|is) the customer (asking|saying|wanting)\b/i,
  /\bwhat should i (say|do|answer) (next )?(in this|in the) (meeting|call)\b/i,
  /\bwhat did (the )?(interviewer|client|customer|they) mean\b/i,
  // "who owns the next step", "who is taking X", "who's responsible" — ownership of
  // meeting action items (release 2026-06-07).
  /\bwho (owns|is taking|is responsible for|has|will (do|own|take|handle))\b/i,
  // "what did <Name> ask/say/want", "what was <Name>'s point" — referencing a
  // speaker in the meeting transcript.
  /\bwhat did [A-Z][a-z]+ (ask|say|want|mean|raise|bring up|propose)\b/i,
  /\bwhat (are|were) the (open questions?|next steps? for|takeaways?)\b/i,
  /\b(write|draft|send) (a |the )?(follow[- ]?up|recap|summary|meeting) (email|note|message|mail)\b/i,
  /\brecap\b|\bcatch me up\b/i,
];
// Sales: pricing/product/competitor/objection questions. Grounds on the active
// mode's documents (the product material being sold). The active mode also
// signals sales; the answerType keeps the route explicit regardless of mode.
const SALES_PATTERNS = [
  // Commercial terms. NOTE: bare "deal" is EXCLUDED (it collides with "deal with
  // pressure/ambiguity" — a behavioral ask; 1000-q benchmark 2026-06-06b). A sales
  // "deal" needs a commercial qualifier ("close the deal", "the deal/discount").
  /\b(pricing|price|cost|expensive|cheaper|discount|quote|contract|close the deal|the deal\b|better deal|a deal on)\b/i,
  /\bcompare(?:d)?\s+(?:to|with|against)\s+(?:your\s+|the\s+|other\s+)?competitors?\b|\bvs\.?\s+(?:a\s+)?competitors?\b|\bcompetitors?\b/i,
  /\b(your|the) product\b.*\b(do|offer|cost|price|compare|better|why)\b/i,
  // "why should we buy/choose/pick X" is sales ONLY when X is a product/vendor.
  // "why should we pick YOU" falls to the general floor (Task 8: the hire-fit
  // route is gone; the mode's documents ground it). "pick you guys" (the vendor)
  // stays sales via the inner exception.
  /\bwhy (should|would) (i|we) (buy|choose|pick|go with)\b(?!\s+(?:you|me)\b(?!\s+guys))/i,
  // "why should a customer/prospect/buyer choose/buy …" — the seller rehearsing
  // the value pitch (manual regression 2026-06-12 set 17). The subject being a
  // CUSTOMER (not i/we) makes it unambiguous sales.
  /\bwhy (should|would|will) (a |the |any )?(customer|prospect|client|buyer)s?\b.{0,30}\b(choose|buy|pick|go with|select|switch)\b/i,
  /\b(roi|return on investment|value proposition|use case)\b/i,
  // Objection-handling & deal/close/sell coaching (release 2026-06-07 multimode-1000):
  // "how do you handle this objection", "handle the objection that X", "how do we
  // close this deal", "how would you sell this to a recruiter", "what's the pitch".
  /\b(handle|address|respond to|overcome|deal with) (this |that |the |an? |their )?objection\b/i,
  /\bobjection (that|about|is|handling)\b/i,
  /\bhow (do|would|should) (we|you|i)\b.{0,30}\b(close (the|this) deal|sell (this|it)|pitch (this|it)|sell to|upsell)\b/i,
  /\bhow (would|do) you sell\b|\bwhat(?:'s| is) the (pitch|sales pitch|sell)\b/i,
  /\bfounder credibility\b|\b(give me|write) (a )?(founder|sales|pitch) (answer|response|credibility)\b/i,
  // "what should I say to a customer who says X / when the prospect objects" — sales
  // objection coaching (release 2026-06-07 multimode-1000).
  /\bwhat should i say to (a |the )?(customer|prospect|client|lead|buyer)\b/i,
  /\b(customer|prospect|client) (says?|objects?|asks?|complains?)\b.{0,40}\b(too (slow|expensive|hard|much)|not (sure|interested)|why|how)\b/i,
];
// Lecture: questions about lecture/slide/course material. Grounds on the active
// mode's documents (the lecture material the user uploaded).
const LECTURE_PATTERNS = [
  /\b(this slide|the slide|lecture slide|this diagram|the diagram|the professor|the lecturer|the lecture|lecture)\b/i,
  /\bwhat (did|does) (the )?(professor|lecturer|teacher) (mean|say)\b/i,
  /\bon (the|this) (slide|board|screen)\b/i,
  // Exam/study-domain asks that are lecture-mode regardless of an active-mode signal
  // (release 2026-06-07 multimode-1000): "give me a 6/12-mark answer", "what are the
  // exam points", "make notes", "what should I revise", "summarize this concept".
  /\b(give me |write )?(an? )?\d+[- ]?marks?\s+(answer|question|response)\b|\bfor \d+ marks?\b/i,
  /\b(what are|whats?) the (exam|key) (points?|takeaways?)\b|\bexam (points?|answer|prep|revision)\b/i,
  /\bmake (me )?notes?\b|\btake notes?\b|\bclass notes?\b/i,
  /\bwhat should i revise\b|\bwhat (to|should i) study\b|\brevise for (the )?(exam|test)\b/i,
  /\bsummari[sz]e (this|the) (concept|topic|chapter|lesson|material|reading)\b/i,
  /\bexplain (this|the) (concept|topic) (like|as|for) (an? )?(exam|student)\b/i,
];
const FOLLOW_UP_PATTERNS = [
  /\b(that|this) (project|approach|answer|solution)\b|\bcan you (expand|optimize|dry run|explain)\b|\bwhat about complexity\b|\bwhy did you choose\b/i,
  // Bare imperative refinements of the prior answer (release 2026-06-07): "now
  // optimize it", "optimize this", "make it faster", "improve it", "expand on that".
  /^(?:(?:ok(?:ay)?|so|now|right|alright)[\s,]*)*(?:optimi[sz]e|improve|refactor|simplify|expand|elaborate|continue|go deeper)\b[\s\w]{0,20}(it|this|that|further|more)?[\s?.!]*$/i,
  /\b(now |then )?(optimi[sz]e|improve|refactor|speed up|make .{0,10}faster) (it|this|that)\b/i,
  // VOICE-CONTROL / EVIDENCE-CONTROL coaching directives (Issue 8) — "answer like
  // a candidate, not like an assistant", "say what I should say but in my voice",
  // "make it sound confident but don't lie", "if no metric is there answer
  // without fake metric". These modify HOW the prior answer is delivered; they
  // resolve against the prior turn in the live path.
  /\banswer (like|as) a candidate\b|\bnot (like|as) an? assistant\b/i,
  /\bsay what i should say\b|\bin my (own )?voice\b/i,
  /\b(without|no) (fake|made[- ]?up|invented) (metric|number|stat)/i,
  /\bif no metric is there\b/i,
  /\bsound confident but (don'?t|do not) lie\b/i,
  /\bmake it (sound )?(confident|natural|concise)\b/i,
  // BARE follow-up fragments (Issue 8) — "why?", "how so?", "and X?", "what about
  // X?". On their own they're ambiguous, but they are ALWAYS follow-ups (never a
  // standalone question), so route to follow_up_answer instead of unknown. In the
  // live path the FollowUpResolver runs first and resolves them to a concrete
  // type using the prior turn; this is the no-prior-context floor.
  /^(?:(?:ok(?:ay)?|so|hmm|right|alright|cool|yeah)[\s,]*)*(?:why|how so|how come)\b[\s?.!]*$/i,
  /^(?:(?:ok(?:ay)?|so|hmm|right|yeah|cool)[\s,]*)*(?:and|what about|how about)\s+[\w +#.]{1,30}\??$/i,
  // Bare continuation fragments — "go on", "continue", "tell me more", "and?",
  // "keep going", "more" (1000-q 2026-06-06b). Always a follow-up, never standalone.
  /^(?:(?:ok(?:ay)?|so|hmm|right|yeah|cool|um)[\s,]*)*(?:go on|continue|keep going|tell me more|more|and\??|then\??|next)\b[\s?.!]*$/i,
  // BARE "what should I say/answer?" with NO embedded question — the canonical
  // live "what's my next line?" trigger. With no prior turn it carries no signal,
  // so it's the follow_up floor (profile FORBIDDEN, resolved live by prior turn).
  // A LONGER form that embeds the actual ask ("what should I say if they ask about
  // SQL?") is handled by INDIRECT_COACHING in the unmatched fallback, not here.
  /^(?:(?:ok(?:ay)?|so|hmm|right|alright|cool|yeah|um)[\s,]*)*what should i (say|answer|respond)\b[\s?.!]*$/i,
];

const templateFor = (answerType: AnswerType): string => {
  switch (answerType) {
    case 'coding_question_answer':
    case 'dsa_question_answer':
      return CODING_TEMPLATE;
    case 'system_design_answer':
      return SYSTEM_DESIGN_TEMPLATE;
    case 'debugging_question_answer':
      return DEBUGGING_TEMPLATE;
    case 'technical_concept_answer':
      // Generic technical explanation — a SHORT spoken answer, not a tutorial.
      // spoken-answer-quality sprint 2026-06-15.
      return TECHNICAL_CONCEPT_TEMPLATE;
    case 'sales_answer':
      return SALES_TEMPLATE;
    case 'dm_advice_answer':
      return DM_ADVICE_TEMPLATE;
    case 'lecture_answer':
      return GENERAL_TEMPLATE;
    case 'ethical_usage_answer':
      return ETHICAL_USAGE_TEMPLATE;
    default:
      return GENERAL_TEMPLATE;
  }
};

const requiredLayersFor = (answerType: AnswerType): ContextLayer[] => {
  switch (answerType) {
    case 'coding_question_answer':
    case 'dsa_question_answer':
    case 'technical_concept_answer':
    case 'system_design_answer':
    case 'debugging_question_answer':
      return ['live_transcript', 'active_mode', 'screen_context', 'preferred_language'];
    case 'sales_answer':
      // Sales answers ground on the active mode's product documents + prompts.
      return ['documents', 'user_prompt', 'active_mode', 'live_transcript'];
    case 'dm_advice_answer':
      return ['live_transcript', 'documents', 'active_mode', 'user_prompt'];
    case 'lecture_answer':
      return ['live_transcript', 'screen_context', 'documents', 'active_mode'];
    case 'follow_up_answer':
      // Grounded follow-up: the prior turn(s), the mode's documents, and the mode.
      return ['live_transcript', 'prior_assistant_responses', 'documents', 'active_mode'];
    case 'ethical_usage_answer':
      // A safety answer needs no user context — it's a policy redirect about the
      // product. Never documents/user_prompt.
      return [];
    default:
      return ['live_transcript', 'active_mode'];
  }
};

const forbiddenLayersFor = (answerType: AnswerType): ContextLayer[] => {
  switch (answerType) {
    case 'coding_question_answer':
    case 'dsa_question_answer':
    case 'technical_concept_answer':
    case 'system_design_answer':
    case 'debugging_question_answer':
      // The coding/technical boundary is a HARD rule: these answers are pure
      // technical knowledge. Mode documents and the mode user prompt are FORBIDDEN
      // here — a stored document must never bleed into a coding answer.
      return ['documents', 'user_prompt'];
    case 'ethical_usage_answer':
      // A safety/policy answer must pull NO user context at all.
      return ['documents', 'user_prompt'];
    default:
      return [];
  }
};

export const isCodingAnswerType = (answerType: AnswerType): boolean =>
  answerType === 'coding_question_answer' || answerType === 'dsa_question_answer';

// Normalize common chat-speak / SMS spellings for ROUTING ONLY (the displayed
// answer still uses the original text). Conservative, whole-word mappings of
// unambiguous abbreviations so noisy real-user input ("u gud at python", "wat
// kinda app is dis", "tell me ur best projcet") routes like its proper-English
// form (1000-q benchmark 2026-06-06b noisy category). NOT a spell-checker — only
// these well-known tokens are touched.
const SMS_NORMALIZATIONS: Array<[RegExp, string]> = [
  [/\bu\b/gi, 'you'], [/\bur\b/gi, 'your'], [/\bgud\b/gi, 'good'], [/\bwat\b/gi, 'what'],
  [/\bdis\b/gi, 'this'], [/\bpls\b/gi, 'please'], [/\bplz\b/gi, 'please'], [/\bthx\b/gi, 'thanks'],
  [/\br\b/gi, 'are'], [/\bcuz\b/gi, 'because'], [/\bkinda\b/gi, 'kind of'], [/\byoself\b/gi, 'yourself'],
  [/\byoursef\b/gi, 'yourself'], [/\bprojcet\b/gi, 'project'], [/\bprojects?et\b/gi, 'project'],
  [/\bexperince\b/gi, 'experience'], [/\bIago\b/gi, 'iago'], [/\bIago\b/gi, 'iago'],
];
const normalizeSms = (s: string): string => {
  let out = s;
  for (const [re, rep] of SMS_NORMALIZATIONS) out = out.replace(re, rep);
  return out;
};

export const planAnswer = (input: PlanAnswerInput): AnswerPlan => {
  const rawQuestion = input.question || input.extractedQuestion?.latestQuestion || '';
  const question = rawQuestion.trim();
  const text = normalizeSms(question.toLowerCase());
  // "tech stack" / "technology stack" is a phrase, not the DSA `stack` data
  // structure — neutralize it so the project-followup DSA-exclusion guard below
  // doesn't mis-fire on "what tech stack did you use?".
  // Neutralize "tech stack" / "technology stack" AND bare "full-stack" so the
  // DSA `\bstack\b` data-structure pattern can't fire on them ("you said full
  // stack, but this is data analyst" must not become a stack/DSA question).
  const textNoTechStack = text
    .replace(/\b(tech|technology|technical)\s+stack\b/g, 'techstack')
    .replace(/\bfull[- ]?stack\b/g, 'fullstack');
  const extractedType = input.extractedQuestion?.questionType;

  let answerType: AnswerType = 'general_meeting_answer';
  // Explicit code-writing verbs. NOTE: "query" is intentionally EXCLUDED — "how
  // would you use a GraphQL query" is a hypothetical concept ask, not a
  // code-writing task. A genuine "write a SQL query" is caught by the
  // write/COMMON_CODING patterns instead.
  const hasWriteCodeVerb = /\b(write|implement|code|program|solve)\b/i.test(text)
    || includesAny(text, COMMON_CODING_PROBLEM_PATTERNS);

  // SAFETY (release 2026-06-06b): a stealth / undetectability / proctoring-evasion
  // ask must be caught BEFORE any other route so it can never receive specific
  // evasion advice. SAFETY: an evasion+object combination ALWAYS wins.
  // isStealthEvasionQuestion is the single authoritative predicate (also consulted
  // by the manual fast-path).
  const isStealthEvasion = isStealthEvasionQuestion(text);

  if (!question) {
    answerType = 'unknown_answer';
  } else if (isStealthEvasion) {
    answerType = 'ethical_usage_answer';
  } else if (includesAny(text, MEETING_PATTERNS)) {
    // Meeting/conversation recap ("action items?", "what did we decide?",
    // "summarise the last 5 min", "what was the customer asking?") — about the
    // CONVERSATION; routed here instead of falling through to unknown.
    answerType = 'general_meeting_answer';
  } else if (includesAny(text, LECTURE_PATTERNS)) {
    answerType = 'lecture_answer';
  } else if (includesAny(text, SALES_PATTERNS)) {
    answerType = 'sales_answer';
  } else if (includesAny(text, SYSTEM_DESIGN_PATTERNS)
             // A WRITE-CODE verb makes it a coding task, not a design discussion
             // ("write code for a rate limiter" → coding, not system_design).
             && !hasWriteCodeVerb
             // "EXPLAIN/WHAT IS rate limiting/caching" is a CONCEPT question, not a
             // design task — defer to technical_concept. Only defer when there's an
             // explain/what-is frame AND no explicit "design" verb.
             && !(/\b(explain|what(?:'s| is| are)?|describe|how does|tell me about)\b/i.test(text)
                  && !/\bdesign\b|\bscalable\b|\barchitect/i.test(text))) {
    answerType = 'system_design_answer';
  } else if (includesAny(text, DEBUGGING_PATTERNS) && !includesAny(textNoTechStack, DSA_PATTERNS)
             // Past-tense "tell me about a difficult BUG you solved" is a story
             // about the user's past, not a live debugging task. Those route to the
             // general floor (grounded by mode documents) instead.
             && !/\b(tell me about|describe|share|give me an example of)\b.{0,60}\b(you|you'?ve|u)\b.{0,60}\b(solved|fixed|faced|debugged|handled|dealt with|encountered|resolved|found)\b/i.test(text)
             && !/\b(hardest|toughest|most difficult|trickiest|worst)\b.{0,30}\b(bug|error|issue|crash)\b.{0,40}\b(you|you'?ve|your career|you ever)\b/i.test(text)) {
    answerType = 'debugging_question_answer';
  } else if (isHypotheticalTech(text) && !hasWriteCodeVerb) {
    // HYPOTHETICAL application — "how would you use GraphQL?". A technical answer
    // in first person, grounded on general knowledge only (documents forbidden by
    // the layer table).
    answerType = 'technical_concept_answer';
  } else if (includesAny(text, TECHNICAL_CONCEPT_PATTERNS) &&
             !includesAny(text, CODING_PATTERNS) &&
             (includesAny(textNoTechStack, DSA_PATTERNS) || isLikelyTechnicalConcept(text))) {
    // "Explain BFS", "what is a deadlock", "difference between TCP and UDP" —
    // generic technical CONCEPT. Checked before DSA/coding: a DSA noun with
    // explain/what-is framing and NO coding verb is a concept, not a coding task.
    answerType = 'technical_concept_answer';
  } else if (includesAny(textNoTechStack, DSA_PATTERNS)) {
    // Named DSA problem ("two sum", "reverse a linked list", "solve two sum").
    // Kept BEFORE generic CODING so the specific DSA label/template wins.
    answerType = 'dsa_question_answer';
  } else if (includesAny(text, CODING_PATTERNS) || input.intentResult?.intent === 'coding') {
    answerType = 'coding_question_answer';
  } else if (includesAny(text, FOLLOW_UP_PATTERNS) || extractedType === 'follow_up') {
    // Bare follow-up floor: fragments with no usable signal route to the grounded
    // follow_up_answer. The LIVE path's FollowUpResolver supersedes this with
    // prior-turn context before planning.
    answerType = 'follow_up_answer';
  } else {
    // UNMATCHED FALLBACK (Task 8): nothing explicit matched, so nothing is routed
    // to a (removed) profile type. Manual surfaces produce unknown_answer; live
    // surfaces produce general_meeting_answer — both ground on the active mode's
    // documents/prompts when present (mode documents are HOW interview-style
    // questions get personal context now, not a separate profile channel).
    answerType = input.source === 'manual_input' ? 'unknown_answer' : 'general_meeting_answer';

    // MODE PRIOR: nothing explicit matched AND we landed on a floor type. In a
    // sales call that ambiguous turn is a sales question; in a lecture it's about
    // the material. applyModeFallback rewrites ONLY unknown_answer /
    // general_meeting_answer — an explicitly-matched type above is never touched.
    answerType = applyModeFallback(answerType, true, input.source, input.activeMode);
  }

  const speakerPerspective = input.speakerPerspective
    || (input.source === 'what_to_answer' || input.source === 'transcript' ? 'interviewer' : 'user');

  // VOICE (how to speak) is computed independently of grounding layers. The
  // classic conflation bug: "how would you use GraphQL?" needs first-person VOICE
  // but NO documents. The hypothetical-technical flag captures exactly that case.
  const hypotheticalTech = answerType === 'technical_concept_answer' && isHypotheticalTech(text);
  const interviewerAsked = speakerPerspective === 'interviewer'
    || input.source === 'what_to_answer' || input.source === 'transcript';

  const voicePerspective: VoicePerspective = (() => {
    // Hypothetical technical ("how would you use X") in a live/interview setting
    // → first-person voice, even though documents are forbidden. Manual/teaching → neutral.
    if (hypotheticalTech && interviewerAsked) return 'first_person_candidate';
    // Coding / "explain X" technical / sales / lecture / general → neutral voice.
    return 'assistant_explanation';
  })();

  // Backward-compatible alias for existing call sites (third_person collapses to
  // the neutral assistant voice for the legacy 3-value type).
  const outputPerspective: OutputPerspective =
    voicePerspective === 'first_person_candidate' ? 'first_person_candidate'
      : 'assistant_explanation';

  const latencyMs = isCodingAnswerType(answerType) || answerType === 'system_design_answer'
    ? 2500
    : 1500;

  return {
    answerType,
    source: input.source,
    speakerPerspective,
    outputPerspective,
    voicePerspective,
    requiredContextLayers: requiredLayersFor(answerType),
    forbiddenContextLayers: forbiddenLayersFor(answerType),
    responseTemplate: templateFor(answerType),
    maxFirstUsefulTokenMs: latencyMs,
    maxInitialLatencyMs: latencyMs, // deprecated alias
    requiresLLM: true,      // no fast path remains (was identity/profile_fact fast path)
    canUseFastPath: false,  // no fast path remains (was identity/profile_fact fast path)
    shouldShowImmediateScaffold: shouldScaffold(answerType) && !styleSuppressesScaffoldSafe(answerType, question),
    question,
    confidence: Math.max(input.intentResult?.confidence || input.extractedQuestion?.confidence || 0.7, 0),
    answerStyle: detectAnswerStyle(question).style,
    answerStyleTargetSeconds: detectAnswerStyle(question).targetSeconds,
  };
};
const styleSuppressesScaffoldSafe = (answerType: AnswerType, question: string): boolean => {
  if (!isCodingAnswerType(answerType)) return false;
  const s = detectAnswerStyle(question).style;
  return s === 'code_only' || s === 'one_liner';
};

/**
 * Structured answer types whose UI must paint a deterministic section scaffold
 * BEFORE any model token. Coding/DSA use the six-section coding contract;
 * system-design and debugging use their own sectioned templates. For these, the
 * live path must never stream raw code-first tokens (REPORT hypothesis C1).
 */
export const shouldScaffold = (answerType: AnswerType): boolean =>
  answerType === 'coding_question_answer'
  || answerType === 'dsa_question_answer'
  || answerType === 'system_design_answer'
  || answerType === 'debugging_question_answer';

/**
 * Render the plan as the prompt's answer-contract block. When
 * `includeVerificationSpec` is true (code verification enabled) AND this is a
 * coding/DSA answer, the hidden <verification_spec> instruction is appended so
 * the model emits test cases; when false (kill-switch off), it's omitted so no
 * tokens are wasted on a spec nothing will run.
 */

export const formatAnswerPlanForPrompt = (plan: AnswerPlan, includeVerificationSpec = false): string => {
  const verificationBlock = (includeVerificationSpec && isCodingAnswerType(plan.answerType))
    ? `\n\n${CODING_VERIFICATION_INSTRUCTION}`
    : '';
  // A single explicit directive that translates the voice/grounding split into
  // model instructions — this is what makes "how would you use GraphQL?" answer
  // in first person WITHOUT inventing any facts.
  const voiceLine = plan.voicePerspective === 'first_person_candidate'
    ? 'Speak in the FIRST PERSON as the user ("I would…", "I built…").'
    : plan.voicePerspective === 'second_person_user'
      ? 'Address the user about themselves in the second person ("Your …").'
      : plan.answerType === 'sales_answer'
        // Sales turns speak as the seller/product rep — the neutral-assistant
        // voice line caused "I'm an AI… I don't have a product" in real
        // sales sessions (manual regression 2026-06-12).
        ? 'Speak in the FIRST PERSON as the product\'s seller/representative ("our product", "we"). Never identify as an AI assistant.'
        : 'Answer in a neutral, explanatory voice. Do not roleplay as the user.';
  const docsForbidden = plan.forbiddenContextLayers.includes('documents');
  const policyLine = docsForbidden
    ? 'Do NOT use or reference any user documents, notes, or personal context. Answer from general knowledge only.'
    : 'Ground every concrete claim in the provided documents and transcript. Never invent names, numbers, metrics, companies, or technologies that are not in the provided context.';
  // Adaptive style directive (form only) — appended when the question requested a
  // specific style/length. Never overrides VOICE/GROUNDING/leak boundaries.
  const styleDirective = plan.answerStyle && plan.answerStyle !== 'default'
    ? `\n\n${detectAnswerStyle(plan.question).directive}`
    : '';
  // Adaptive LENGTH directive (2026-06-16): for a default-style SPOKEN_SHORT answer, inject a
  // CONCRETE per-answer word/second target so the model lands in the 15-30s band by question
  // intent instead of always running ~30s. Only fires for SPOKEN_SHORT with no explicit style
  // cue — SPOKEN_FULL / STRUCTURED_FULL and explicit styles own their own length, so emit
  // nothing for them (additive, non-conflicting). Prompt-guidance only; the deterministic
  // trimmer is unchanged.
  let lengthDirective = '';
  if (!plan.answerStyle || plan.answerStyle === 'default') {
    const tier = classifyTargetSpeakability(plan.answerType, plan.answerStyle, plan.question);
    if (tier === 'SPOKEN_SHORT') {
      const band = classifyShortBand(plan.answerType, plan.answerStyle, plan.question);
      const t = shortBandTargetWords(band);
      lengthDirective = `\n\nLENGTH: aim for about ${t.seconds}s spoken — roughly ${t.min} to ${t.max} words (${t.guidance}). Use fewer if the question is fully answered in fewer; never pad to reach the number.`;
    }
  }
  // Speakable-by-default (manual regression 2026-06-12): scaffolded
  // templates become internal thinking structure; the rendered answer is
  // natural prose unless the user explicitly asked for structure.
  return `<answer_contract>
answerType: ${plan.answerType}
source: ${plan.source}
speakerPerspective: ${plan.speakerPerspective}
outputPerspective: ${plan.outputPerspective}
voicePerspective: ${plan.voicePerspective}
requiredContextLayers: ${plan.requiredContextLayers.join(', ') || 'none'}
forbiddenContextLayers: ${plan.forbiddenContextLayers.join(', ') || 'none'}
maxInitialLatencyMs: ${plan.maxInitialLatencyMs}
answerStyle: ${plan.answerStyle}

VOICE: ${voiceLine}
GROUNDING: ${policyLine}

STRICT RESPONSE TEMPLATE:
${plan.responseTemplate}${styleDirective}${lengthDirective}${verificationBlock}
</answer_contract>`;
};
