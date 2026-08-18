import crypto from 'node:crypto';

/**
 * Neutral mode-document types, budget constants, and validators.
 *
 * This module must stay free of service/DB/electron dependencies: the
 * repository write boundary, the document store service API, and prompt
 * assembly all import the same pinned-document budget invariant from here so
 * no code path can persist `pinned = 1` without enforcing it.
 */

export type ModeDocumentSourceKind = 'upload' | 'text' | 'legacy-mode-reference' | 'legacy-profile-port';

export interface ModeDocument {
    /** mode_documents link row id. */
    id: string;
    /** documents byte-row id (shared across links and modes). */
    documentId: string;
    modeId: string;
    displayName: string;
    content: string;
    contentHash: string;
    byteSize: number;
    pinned: boolean;
    sortOrder: number;
    sourceKind: ModeDocumentSourceKind;
    originalName?: string;
    mimeType?: string;
    createdAt: string;
}

export type ModeDocumentErrorCode =
    | 'document_hash_collision'
    | 'pinned_document_too_large'
    | 'pinned_documents_over_budget'
    | 'mode_document_link_not_found'
    | 'document_not_found';

export class ModeDocumentError extends Error {
    public readonly code: ModeDocumentErrorCode;

    constructor(code: ModeDocumentErrorCode, message: string) {
        super(message);
        this.name = 'ModeDocumentError';
        this.code = code;
    }
}

/**
 * Pinned-document budgets in characters. Pinned documents are injected in
 * full, so budgets are validated at write time (and re-checked at prompt
 * assembly) instead of ever silently truncating.
 */
export const PINNED_DOCUMENT_MAX_CHARS = 24_000;
export const PINNED_DOCUMENT_TOTAL_MAX_CHARS = 48_000;

/** Full SHA-256 over the whole content — document identity. Never substitute
 * ModeHybridRetriever.hashContent, which hashes only the first 10k chars. */
export function sha256Text(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function pinnedContentChars(doc: unknown): number {
    if (typeof doc === 'string') return doc.length;
    if (doc && typeof doc === 'object') return String((doc as { content?: unknown }).content ?? '').length;
    return 0;
}

/**
 * The single pinned-document budget invariant. Throws ModeDocumentError with
 * a stable code; callers at the repository write boundary invoke this inside
 * the same transaction that persists `pinned = 1`.
 */
export function validatePinnedDocumentBudget(pinnedDocuments: readonly unknown[]): void {
    let total = 0;
    for (const doc of pinnedDocuments) {
        const chars = pinnedContentChars(doc);
        if (chars > PINNED_DOCUMENT_MAX_CHARS) {
            throw new ModeDocumentError(
                'pinned_document_too_large',
                `pinned_document_too_large: document is ${chars} chars; the pinned-document limit is ${PINNED_DOCUMENT_MAX_CHARS} chars`,
            );
        }
        total += chars;
    }
    if (total > PINNED_DOCUMENT_TOTAL_MAX_CHARS) {
        throw new ModeDocumentError(
            'pinned_documents_over_budget',
            `pinned_documents_over_budget: pinned set totals ${total} chars; the per-mode pinned budget is ${PINNED_DOCUMENT_TOTAL_MAX_CHARS} chars`,
        );
    }
}
