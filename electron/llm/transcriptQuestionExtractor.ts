// electron/llm/transcriptQuestionExtractor.ts
//
// Deterministic (NO LLM) extractor that pulls the latest meaningful
// interviewer question out of the last ~180s of meeting transcript and
// classifies its perspective/shape. Runs on the "What to answer?" hot path,
// so it must be fast (<500ms p95 — in practice sub-millisecond, it's pure
// string work) and never block on a model.
//
// Why this exists: the live answer pipeline previously fed the whole sparsified
// transcript to the LLM and relied on it to infer "what is being asked". That
// (a) wastes prompt tokens, (b) lets transcription noise/greetings dominate, and
// (c) loses the speaker perspective — so an interviewer's "tell me about your
// projects" could be answered as if the *assistant* were asked about *its* work.
// Extracting the question deterministically lets us route context correctly
// (plan the real question, ground on the active mode's documents) and answer in
// the user's first-person voice.
//
// Fully dynamic: no persona-, company- or fixture-specific strings. Everything
// is derived from the transcript turns and generic question/role grammar.
// Task 8: the question shapes are fully neutral (behavioral / technical /
// follow_up / general) — there is no profile-era shape for
// routing anymore.

import { TranscriptTurn, cleanTranscript } from './transcriptCleaner';

export type DetectedSpeaker = 'interviewer' | 'candidate' | 'unknown';

export type ExtractedQuestionType =
    | 'behavioral'      // "tell me about a time" / STAR
    | 'technical'       // explain / implement / how does X work
    | 'follow_up'       // "can you explain that in more detail" — depends on prior turn
    | 'general';        // anything else meaningful

export interface ExtractedQuestion {
    /** Who spoke the latest meaningful turn we keyed on. */
    detectedSpeaker: DetectedSpeaker;
    /** The latest meaningful interviewer question (cleaned). '' if none found. */
    latestQuestion: string;
    /** Coarse shape used for context routing + answer framing. */
    questionType: ExtractedQuestionType;
    /** True when the question refers back to a prior turn rather than standing alone.
     *  (neutral shapes only — see ExtractedQuestionType) */
    isFollowUp: boolean;
    /** Best-effort noun/topic the follow-up refers to (e.g. a project name said earlier). '' if none. */
    followUpTarget: string;
    /** 0..1 confidence that latestQuestion is a real, answerable interviewer question. */
    confidence: number;
    /** Small window of surrounding turns (most-recent few) used as background. */
    relevantTranscriptWindow: string;
    /** Cleaned-away turns (filler/greetings/noise) — for safe debug only. */
    ignoredTranscriptNoise: string[];
}

// Pure greetings / acknowledgements that are never the "question" even if they
// land on an interviewer turn. cleanTranscript already strips most filler; this
// catches whole-turn greetings that survive as short meaningful-looking turns.
const GREETING_ONLY = /^(hi|hello|hey|good (morning|afternoon|evening)|how are you|nice to meet you|thanks?|thank you|welcome|let'?s (get )?started|can you hear me|are you there)[\s!.,?]*$/i;

// Interrogative signal: a question mark, or a leading wh-/aux question word.
const QUESTION_MARK = /\?/;
const INTERROGATIVE_LEAD = /^(\s*)(what|who|why|where|when|which|how|whose|whom|can|could|would|will|do|did|does|are|is|were|was|have|has|had|tell me|walk me|describe|explain|give me|share|let'?s talk about|talk about|i'?d like to (hear|know)|i want to (hear|know))\b/i;

// Follow-up markers: the turn leans on a previously-mentioned thing.
const FOLLOW_UP_MARKERS = /\b(that|this|it|those|these|the (project|one|system|approach|role|company)|in more detail|more about (that|it|this)|elaborate|go deeper|expand on|you (just )?(said|mentioned)|the previous|earlier)\b/i;

// Demonstrative-only openers that strongly imply a follow-up ("can you explain that?").
const DEMONSTRATIVE_FOLLOW_UP = /\b(explain|elaborate on|tell me more about|go deeper into|expand on)\s+(that|this|it|those|these)\b/i;

// Capitalized words that are NOT meaningful follow-up targets even when they
// appear capitalized (sentence-initial fillers, pronouns, common openers).
const CAPITALIZED_STOPWORDS = new Set([
    'so', 'well', 'right', 'okay', 'ok', 'yeah', 'yes', 'no', 'sure', 'and', 'but',
    'the', 'a', 'an', 'i', 'we', 'they', 'he', 'she', 'it', 'this', 'that', 'then',
    'also', 'basically', 'actually', 'now', 'first', 'second', 'third', 'finally',
    'my', 'our', 'their', 'his', 'her', 'its', 'you', 'your', 'me', 'us', 'them',
    'when', 'where', 'what', 'who', 'why', 'how', 'because', 'after', 'before',
]);

/**
 * Pick the most salient product/topic-like token from a turn for follow-up
 * grounding. Prefers an explicit CamelCase token (e.g. a product name), then a
 * capitalized word that is NOT a sentence-initial filler/stopword. Returns ''
 * when nothing salient is found (caller falls back to last long content word).
 */
function pickSalientToken(text: string): string {
    // 1. CamelCase / internal-capital tokens are almost always product/proper
    //    names (CamelCase products) regardless of sentence position. When a
    //    turn names several, prefer the LAST one — it's the most recently
    //    mentioned topic, which is what a follow-up ("go deeper on that") refers to.
    const camelAll = text.match(/\b[A-Z][a-z0-9]+[A-Z][a-zA-Z0-9]*\b/g);
    if (camelAll && camelAll.length > 0) return camelAll[camelAll.length - 1];

    // 2. Otherwise scan capitalized tokens and skip the first word of each
    //    sentence (which is capitalized by convention) plus known stopwords.
    const sentences = text.split(/(?<=[.!?])\s+/);
    let best = '';
    for (const sentence of sentences) {
        const tokens = sentence.split(/\s+/);
        for (let i = 0; i < tokens.length; i++) {
            const raw = tokens[i].replace(/[^A-Za-z0-9]/g, '');
            if (!raw) continue;
            const isCapitalized = /^[A-Z][a-zA-Z0-9]+$/.test(raw);
            if (!isCapitalized) continue;
            if (i === 0) continue; // sentence-initial → capitalized by grammar
            if (CAPITALIZED_STOPWORDS.has(raw.toLowerCase())) continue;
            best = raw; // keep the last salient one (most recent topic)
        }
    }
    return best;
}

function classifyType(q: string): ExtractedQuestionType {
    const t = q.toLowerCase();

    // Behavioral / STAR
    if (/\b(tell me about a time|describe a (situation|time)|give me an example of a time|when have you|a time when you|walk me through a (time|situation)|how did you handle|conflict|challenge you faced)\b/.test(t)) {
        return 'behavioral';
    }

    // Technical / conceptual
    if (/\b(implement|write (code|a function|a program)|algorithm|data structure|system design|how does .* work|explain (how|the)|difference between|what is (a|an|the)|optimi[sz]e|debug|complexity)\b/.test(t)) {
        return 'technical';
    }

    return 'general';
}

/**
 * Extract the latest meaningful interviewer question from a transcript window.
 *
 * @param turns Raw transcript turns (already role-tagged). Pass the last ~180s.
 * @param windowTurns How many recent turns to include as background context.
 */
export function extractLatestQuestion(
    turns: TranscriptTurn[],
    windowTurns: number = 6
): ExtractedQuestion {
    const empty: ExtractedQuestion = {
        detectedSpeaker: 'unknown',
        latestQuestion: '',
        questionType: 'general',
        isFollowUp: false,
        followUpTarget: '',
        confidence: 0,
        relevantTranscriptWindow: '',
        ignoredTranscriptNoise: [],
    };

    if (!Array.isArray(turns) || turns.length === 0) return empty;

    // Track what cleaning removed (for debug). A turn is "noise" if it cleaned
    // to empty/too-short or is a whole-turn greeting.
    const ignoredTranscriptNoise: string[] = [];
    const cleaned = cleanTranscript(turns);
    const cleanedKey = new Set(cleaned.map(c => `${c.timestamp}:${c.role}`));
    for (const turn of turns) {
        if (!cleanedKey.has(`${turn.timestamp}:${turn.role}`)) {
            const trimmed = turn.text.trim();
            if (trimmed) ignoredTranscriptNoise.push(trimmed);
        }
    }

    // Background window: the most recent few cleaned turns, oldest-first.
    const window = cleaned.slice(-windowTurns);
    const relevantTranscriptWindow = window
        .map(t => `[${t.role === 'interviewer' ? 'INTERVIEWER' : t.role === 'user' ? 'ME' : 'ASSISTANT'}]: ${t.text}`)
        .join('\n');

    // Walk backwards for the latest meaningful INTERVIEWER turn that looks like
    // a question (or an imperative ask like "tell me about ..."). Greeting-only
    // interviewer turns are skipped, so "Hi, can you hear me?" → keep walking.
    let chosen: TranscriptTurn | null = null;
    let chosenIdx = -1;
    for (let i = cleaned.length - 1; i >= 0; i--) {
        const turn = cleaned[i];
        if (turn.role !== 'interviewer') continue;
        const text = turn.text.trim();
        if (!text) continue;
        if (GREETING_ONLY.test(text)) {
            ignoredTranscriptNoise.push(turn.text.trim());
            continue;
        }
        const looksLikeQuestion = QUESTION_MARK.test(text) || INTERROGATIVE_LEAD.test(text);
        if (looksLikeQuestion) {
            chosen = turn;
            chosenIdx = i;
            break;
        }
        // First non-greeting interviewer turn that ISN'T obviously a question:
        // keep it as a weak candidate but keep looking for a stronger one.
        if (!chosen) { chosen = turn; chosenIdx = i; }
    }

    if (!chosen) {
        // No interviewer turn at all — speaker unknown, nothing to answer.
        return { ...empty, relevantTranscriptWindow, ignoredTranscriptNoise };
    }

    const latestQuestion = chosen.text.trim();
    const hasMark = QUESTION_MARK.test(latestQuestion);
    const hasLead = INTERROGATIVE_LEAD.test(latestQuestion);

    // Follow-up detection: demonstrative-only ask, or follow-up markers present
    // AND there's a prior turn to refer back to.
    const priorTurns = cleaned.slice(0, chosenIdx);
    const hasPrior = priorTurns.length > 0;
    const isFollowUp = hasPrior && (DEMONSTRATIVE_FOLLOW_UP.test(latestQuestion) ||
        (FOLLOW_UP_MARKERS.test(latestQuestion) && latestQuestion.split(/\s+/).length <= 14));

    // Follow-up target: the most recent salient noun phrase from a prior turn.
    // Strategy: scan backward through ALL prior turns (both candidate and
    // interviewer). The topic is often introduced by the interviewer ("You
    // mentioned a recommendation system project") and the candidate's response is
    // a brief acknowledgement ("Yes."). If we only scan candidate turns, we miss
    // the topic noun. Scan all turns; prefer user/candidate turns first (they
    // often contain the actual product/project name), then interviewer turns as
    // fallback so we capture "You mentioned X" patterns.
    let followUpTarget = '';
    if (isFollowUp) {
        // Pass 1: candidate/user turns (highest signal — they named the thing themselves)
        for (let i = priorTurns.length - 1; i >= 0; i--) {
            if (priorTurns[i].role === 'interviewer') continue;
            const cand = priorTurns[i].text;
            const original = turns.find(t => t.timestamp === priorTurns[i].timestamp)?.text || cand;
            const found = pickSalientToken(original);
            if (found) { followUpTarget = found; break; }
            const words = cand.split(/\s+/).filter(w => w.length > 4 && !CAPITALIZED_STOPWORDS.has(w.toLowerCase()));
            if (words.length > 0) { followUpTarget = words[words.length - 1]; break; }
        }
        // Pass 2: interviewer turns (fallback — "You mentioned X project")
        if (!followUpTarget) {
            for (let i = priorTurns.length - 1; i >= 0; i--) {
                if (priorTurns[i].role !== 'interviewer') continue;
                const cand = priorTurns[i].text;
                const original = turns.find(t => t.timestamp === priorTurns[i].timestamp)?.text || cand;
                const found = pickSalientToken(original);
                if (found) { followUpTarget = found; break; }
                const words = cand.split(/\s+/).filter(w => w.length > 4 && !CAPITALIZED_STOPWORDS.has(w.toLowerCase()));
                if (words.length > 0) { followUpTarget = words[words.length - 1]; break; }
            }
        }
    }

    const questionType: ExtractedQuestionType = isFollowUp ? 'follow_up' : classifyType(latestQuestion);

    // Confidence: explicit '?' + interrogative lead is strongest. A bare
    // imperative ask ("tell me about your projects") with a lead but no '?' is
    // still high. A non-question interviewer statement we fell back to is low.
    let confidence = 0.4;
    if (hasMark && hasLead) confidence = 0.95;
    else if (hasMark || hasLead) confidence = 0.8;
    if (questionType !== 'general' && confidence < 0.8) confidence = 0.7;

    return {
        detectedSpeaker: 'interviewer',
        latestQuestion,
        questionType,
        isFollowUp,
        followUpTarget,
        confidence,
        relevantTranscriptWindow,
        ignoredTranscriptNoise,
    };
}
