export interface TranscriptPolicy {
    fastGateWindowSeconds: number;
    answerContextWindowSeconds: number;
    retrievalQueryWindowSeconds: number;
}

export type TranscriptPath = 'fast-gate' | 'answer-context' | 'retrieval-query';

export const DEFAULT_TRANSCRIPT_POLICY: TranscriptPolicy = {
    fastGateWindowSeconds: 60,
    answerContextWindowSeconds: 180,
    retrievalQueryWindowSeconds: 180,
};

export const DM_HELPER_TRANSCRIPT_POLICY: TranscriptPolicy = {
    fastGateWindowSeconds: 90,
    answerContextWindowSeconds: 420,
    retrievalQueryWindowSeconds: 240,
};

export const LEGACY_TRANSCRIPT_WINDOWS = {
    assistMode: { seconds: 60, reason: 'separate assist-mode hot context' },
    followUpRefinement: { seconds: 120, reason: 'follow-up refinement context' },
    liveQuestionExtraction: { seconds: 180, reason: 'question extraction hot context' },
} as const;

function clampSeconds(value: unknown, fallback: number, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeTranscriptPolicy(input?: Partial<TranscriptPolicy> | null): TranscriptPolicy {
    const fallback = DEFAULT_TRANSCRIPT_POLICY;
    return {
        fastGateWindowSeconds: clampSeconds(input?.fastGateWindowSeconds, fallback.fastGateWindowSeconds, 15, 900),
        answerContextWindowSeconds: clampSeconds(input?.answerContextWindowSeconds, fallback.answerContextWindowSeconds, 30, 1800),
        retrievalQueryWindowSeconds: clampSeconds(input?.retrievalQueryWindowSeconds, fallback.retrievalQueryWindowSeconds, 30, 900),
    };
}

export function windowForTranscriptPath(policy: TranscriptPolicy, path: TranscriptPath): number {
    switch (path) {
        case 'fast-gate':
            return policy.fastGateWindowSeconds;
        case 'answer-context':
            return policy.answerContextWindowSeconds;
        case 'retrieval-query':
            return policy.retrievalQueryWindowSeconds;
    }
}
