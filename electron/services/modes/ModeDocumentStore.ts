import { ModeDocumentRepository } from './ModeDocumentRepository';
import { ModeDocument, ModeDocumentSourceKind } from './ModeDocumentTypes';

export interface ModeDocumentErrorDetails {
    code: string;
    message: string;
}

export type ModeDocumentResult<T> =
    | { ok: true; value: T }
    | { ok: false; error: ModeDocumentErrorDetails };

function toErrorResult(error: unknown): { ok: false; error: ModeDocumentErrorDetails } {
    const message = error instanceof Error ? error.message : String(error);
    // Match on the stable string code, not `instanceof ModeDocumentError`:
    // esbuild bundles each entry point separately, so a store and an injected
    // repository imported from different dist-electron entries hold different
    // class identities for the same logical error.
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? String((error as { code?: unknown }).code)
        : 'mode_document_error';
    return { ok: false, error: { code, message } };
}

/**
 * Service-facing document API. It owns no SQL of its own: every mutation goes
 * through the injected ModeDocumentRepository (the write boundary that
 * enforces the pinned-document budget and dedupe invariants), and repository
 * errors are converted here into user-facing structured results.
 *
 * Construction is dependency-injected — `new ModeDocumentStore(new
 * ModeDocumentRepository(tempDb))` — so tests, one-time ports, and live
 * verification never touch DatabaseManager.getInstance().
 */
export class ModeDocumentStore {
    private readonly repository: ModeDocumentRepository;

    constructor(repository: ModeDocumentRepository) {
        if (!repository) throw new Error('ModeDocumentStore requires a ModeDocumentRepository');
        this.repository = repository;
    }

    public addDocument(params: {
        modeId: string;
        content: string;
        displayName?: string;
        pinned?: boolean;
        sortOrder?: number;
        sourceKind?: ModeDocumentSourceKind;
        originalName?: string;
        mimeType?: string;
    }): ModeDocumentResult<ModeDocument> {
        try {
            const value = this.repository.addDocument({
                modeId: params.modeId,
                content: params.content,
                displayName: params.displayName ?? params.originalName ?? 'Document',
                pinned: params.pinned,
                sortOrder: params.sortOrder,
                sourceKind: params.sourceKind,
                originalName: params.originalName,
                mimeType: params.mimeType,
            });
            return { ok: true, value };
        } catch (error) {
            return toErrorResult(error);
        }
    }

    /** Link creation for duplicate/local-port flows that already know the
     * shared document id. */
    public linkDocument(params: {
        modeId: string;
        documentId: string;
        displayName: string;
        pinned?: boolean;
        sortOrder?: number;
    }): ModeDocumentResult<ModeDocument> {
        try {
            return { ok: true, value: this.repository.linkModeDocument(params) };
        } catch (error) {
            return toErrorResult(error);
        }
    }

    public setDocumentPinned(modeDocumentId: string, pinned: boolean): ModeDocumentResult<ModeDocument> {
        try {
            return { ok: true, value: this.repository.setModeDocumentPinned(modeDocumentId, pinned) };
        } catch (error) {
            return toErrorResult(error);
        }
    }

    public removeDocument(modeDocumentId: string): ModeDocumentResult<{ documentId?: string }> {
        try {
            return { ok: true, value: this.repository.deleteModeDocument(modeDocumentId) };
        } catch (error) {
            return toErrorResult(error);
        }
    }

    /** Duplicate-mode support: copy all links from source to target (bytes
     * stay shared). */
    public duplicateModeDocuments(sourceModeId: string, targetModeId: string): ModeDocumentResult<ModeDocument[]> {
        try {
            return { ok: true, value: this.repository.copyModeDocumentLinks(sourceModeId, targetModeId) };
        } catch (error) {
            return toErrorResult(error);
        }
    }

    public getModeDocuments(modeId: string): ModeDocument[] {
        return this.repository.getModeDocuments(modeId);
    }

    /** Unpinned retrieval boundary: only documents linked to this mode with
     * pinned = 0 may be indexed/retrieved. */
    public getUnpinnedDocumentsForRetrieval(modeId: string): ModeDocument[] {
        return this.repository.getUnpinnedDocumentsForRetrieval(modeId);
    }

    public getPinnedDocuments(modeId: string): ModeDocument[] {
        return this.repository.getPinnedDocuments(modeId);
    }
}
