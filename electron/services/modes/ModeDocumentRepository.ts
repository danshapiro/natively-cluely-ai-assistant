import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { ensureModeDocumentSchema } from './ModeDocumentSchema';
import {
    ModeDocument,
    ModeDocumentError,
    ModeDocumentSourceKind,
    sha256Text,
    validatePinnedDocumentBudget,
} from './ModeDocumentTypes';

export interface DocumentIdentity {
    id: string;
    contentHash: string;
    byteSize: number;
}

export interface UpsertDocumentParams {
    content: string;
    sourceKind?: ModeDocumentSourceKind;
    originalName?: string;
    mimeType?: string;
}

export interface AddDocumentParams extends UpsertDocumentParams {
    modeId: string;
    displayName: string;
    pinned?: boolean;
    sortOrder?: number;
}

export interface LinkModeDocumentParams {
    modeId: string;
    documentId: string;
    displayName: string;
    pinned?: boolean;
    sortOrder?: number;
}

const DOCUMENT_JOIN = `
    SELECT
        md.id AS link_id,
        md.mode_id,
        md.document_id,
        md.display_name,
        md.pinned,
        md.sort_order,
        md.created_at AS link_created_at,
        d.content,
        d.content_hash,
        d.byte_size,
        d.source_kind,
        d.original_name,
        d.mime_type
    FROM mode_documents md
    JOIN documents d ON d.id = md.document_id
`;

/**
 * The lowest write boundary for mode documents. It owns SHA-256 content
 * identity, deduped inserts with a collision guard, mode links, pin-budget
 * enforcement, mode-scoped queries, duplicate-mode link copies, and unlinked
 * document pruning.
 *
 * The pinned-document budget invariant is enforced HERE, inside the same
 * transaction as every write that can persist `pinned = 1` — callers
 * (ModeDocumentStore, IPC, one-time ports) cannot bypass it. The repository
 * accepts an injected better-sqlite3 handle so tests, one-time port scripts,
 * and live verification instantiate it directly against temp DBs; it must
 * never import DatabaseManager, electron, or app globals.
 */
export class ModeDocumentRepository {
    private readonly db: Database.Database;

    constructor(db: Database.Database) {
        if (!db) throw new Error('ModeDocumentRepository requires a better-sqlite3 Database handle');
        this.db = db;
        ensureModeDocumentSchema(db);
    }

    // ── Documents (deduped byte rows) ───────────────────────────────────────

    public upsertDocumentByContent(params: UpsertDocumentParams): DocumentIdentity {
        const content = String(params.content ?? '');
        const contentHash = sha256Text(content);
        const existing = this.db
            .prepare('SELECT id, content, byte_size FROM documents WHERE content_hash = ?')
            .get(contentHash) as { id: string; content: string; byte_size: number } | undefined;
        if (existing) {
            if (String(existing.content ?? '') !== content) {
                throw new ModeDocumentError(
                    'document_hash_collision',
                    `document_hash_collision: content_hash ${contentHash} already belongs to different bytes (document ${existing.id})`,
                );
            }
            return { id: existing.id, contentHash, byteSize: Number(existing.byte_size) || 0 };
        }

        const id = `doc_${crypto.randomUUID()}`;
        const byteSize = Buffer.byteLength(content, 'utf8');
        this.db.prepare(`
            INSERT INTO documents (id, content_hash, content, byte_size, source_kind, original_name, mime_type)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
            id,
            contentHash,
            content,
            byteSize,
            params.sourceKind ?? 'upload',
            params.originalName ?? '',
            params.mimeType ?? 'text/plain',
        );
        return { id, contentHash, byteSize };
    }

    // ── Links ───────────────────────────────────────────────────────────────

    /** upsert + link atomically: a refused pinned add must not leak an
     * unlinked document row. */
    public addDocument(params: AddDocumentParams): ModeDocument {
        const tx = this.db.transaction(() => {
            const identity = this.upsertDocumentByContent(params);
            return this.insertLink({
                modeId: params.modeId,
                documentId: identity.id,
                displayName: params.displayName,
                pinned: params.pinned,
                sortOrder: params.sortOrder,
            });
        });
        return this.getModeDocumentLink(tx())!;
    }

    public linkModeDocument(params: LinkModeDocumentParams): ModeDocument {
        const tx = this.db.transaction(() => this.insertLink(params));
        return this.getModeDocumentLink(tx())!;
    }

    /** The shared insert for every link-creation path. When `pinned` is set,
     * validates the resulting pinned set against the budget before writing. */
    private insertLink(params: LinkModeDocumentParams): string {
        const document = this.db
            .prepare('SELECT content FROM documents WHERE id = ?')
            .get(params.documentId) as { content: string } | undefined;
        if (!document) {
            throw new ModeDocumentError('document_not_found', `document_not_found: ${params.documentId}`);
        }
        if (params.pinned) {
            this.assertCanWritePinnedLink({
                modeId: params.modeId,
                candidate: { ...this.blankLink(params), content: String(document.content ?? ''), pinned: true },
            });
        }
        const id = `mdoc_${crypto.randomUUID()}`;
        this.db.prepare(`
            INSERT INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            id,
            params.modeId,
            params.documentId,
            String(params.displayName ?? ''),
            params.pinned ? 1 : 0,
            params.sortOrder ?? this.nextSortOrder(params.modeId),
        );
        return id;
    }

    private blankLink(params: LinkModeDocumentParams): ModeDocument {
        return {
            id: '',
            documentId: params.documentId,
            modeId: params.modeId,
            displayName: String(params.displayName ?? ''),
            content: '',
            contentHash: '',
            byteSize: 0,
            pinned: false,
            sortOrder: 0,
            sourceKind: 'upload',
            createdAt: '',
        };
    }

    public setModeDocumentPinned(modeDocumentId: string, pinned: boolean): ModeDocument {
        const tx = this.db.transaction(() => {
            const link = this.getModeDocumentLink(modeDocumentId);
            if (!link) {
                throw new ModeDocumentError('mode_document_link_not_found', `mode_document_link_not_found: ${modeDocumentId}`);
            }
            if (pinned) {
                this.assertCanWritePinnedLink({ modeId: link.modeId, candidate: link, replacingLinkId: modeDocumentId });
            }
            this.db.prepare('UPDATE mode_documents SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, modeDocumentId);
        });
        tx();
        return this.getModeDocumentLink(modeDocumentId)!;
    }

    public deleteModeDocument(modeDocumentId: string): { documentId?: string } {
        const tx = this.db.transaction(() => {
            const row = this.db
                .prepare('SELECT document_id FROM mode_documents WHERE id = ?')
                .get(modeDocumentId) as { document_id: string } | undefined;
            if (!row) return {};
            this.db.prepare('DELETE FROM mode_documents WHERE id = ?').run(modeDocumentId);
            this.pruneUnlinkedDocument(String(row.document_id));
            return { documentId: String(row.document_id) };
        });
        return tx();
    }

    public pruneUnlinkedDocument(documentId: string): void {
        const stillLinked = this.db
            .prepare('SELECT 1 FROM mode_documents WHERE document_id = ? LIMIT 1')
            .get(documentId);
        if (stillLinked) return;
        this.db.prepare('DELETE FROM mode_document_chunks WHERE document_id = ?').run(documentId);
        this.db.prepare('DELETE FROM mode_document_index_state WHERE document_id = ?').run(documentId);
        this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId);
    }

    /** Duplicate-mode support: copy every link from the source mode onto the
     * target mode, preserving display_name/pinned/sort_order and reusing
     * document_id (never duplicating bytes). The resulting pinned set is
     * validated against the target mode inside the same transaction. */
    public copyModeDocumentLinks(sourceModeId: string, targetModeId: string): ModeDocument[] {
        const tx = this.db.transaction(() => {
            const sourceLinks = this.getModeDocuments(sourceModeId);
            const copiedPinned = sourceLinks.filter((link) => link.pinned);
            if (copiedPinned.length > 0) {
                validatePinnedDocumentBudget([...this.getPinnedDocuments(targetModeId), ...copiedPinned]);
            }
            const ids: string[] = [];
            for (const link of sourceLinks) {
                const id = `mdoc_${crypto.randomUUID()}`;
                this.db.prepare(`
                    INSERT INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order)
                    VALUES (?, ?, ?, ?, ?, ?)
                `).run(id, targetModeId, link.documentId, link.displayName, link.pinned ? 1 : 0, link.sortOrder);
                ids.push(id);
            }
            return ids;
        });
        return tx().map((id) => this.getModeDocumentLink(id)!);
    }

    // ── Reads ───────────────────────────────────────────────────────────────

    public getModeDocumentLink(modeDocumentId: string): ModeDocument | null {
        const row = this.db.prepare(`${DOCUMENT_JOIN} WHERE md.id = ?`).get(modeDocumentId);
        return row ? this.rowToModeDocument(row) : null;
    }

    public getModeDocuments(modeId: string): ModeDocument[] {
        const rows = this.db
            .prepare(`${DOCUMENT_JOIN} WHERE md.mode_id = ? ORDER BY md.sort_order ASC, md.created_at ASC, md.id ASC`)
            .all(modeId) as any[];
        return rows.map((row) => this.rowToModeDocument(row));
    }

    /** Retrieval isolation boundary: unpinned retrieval only ever selects
     * through mode_documents for the requesting mode with pinned = 0. */
    public getUnpinnedDocumentsForRetrieval(modeId: string): ModeDocument[] {
        const rows = this.db
            .prepare(`${DOCUMENT_JOIN} WHERE md.mode_id = ? AND md.pinned = 0 ORDER BY md.sort_order ASC, md.created_at ASC, md.id ASC`)
            .all(modeId) as any[];
        return rows.map((row) => this.rowToModeDocument(row));
    }

    public getPinnedDocuments(modeId: string): ModeDocument[] {
        const rows = this.db
            .prepare(`${DOCUMENT_JOIN} WHERE md.mode_id = ? AND md.pinned = 1 ORDER BY md.sort_order ASC, md.created_at ASC, md.id ASC`)
            .all(modeId) as any[];
        return rows.map((row) => this.rowToModeDocument(row));
    }

    // ── Internals ───────────────────────────────────────────────────────────

    private assertCanWritePinnedLink(params: { modeId: string; candidate: ModeDocument; replacingLinkId?: string }): void {
        const nextPinned = [
            ...this.getPinnedDocuments(params.modeId).filter((doc) => doc.id !== params.replacingLinkId),
            params.candidate,
        ];
        validatePinnedDocumentBudget(nextPinned);
    }

    private nextSortOrder(modeId: string): number {
        const row = this.db
            .prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS next FROM mode_documents WHERE mode_id = ?')
            .get(modeId) as { next: number };
        return Number(row.next) || 0;
    }

    private rowToModeDocument(row: any): ModeDocument {
        return {
            id: String(row.link_id),
            documentId: String(row.document_id),
            modeId: String(row.mode_id),
            displayName: String(row.display_name ?? ''),
            content: String(row.content ?? ''),
            contentHash: String(row.content_hash ?? ''),
            byteSize: Number(row.byte_size) || 0,
            pinned: row.pinned === 1 || row.pinned === true,
            sortOrder: Number(row.sort_order) || 0,
            sourceKind: (row.source_kind ?? 'upload') as ModeDocumentSourceKind,
            originalName: row.original_name ? String(row.original_name) : undefined,
            mimeType: row.mime_type ? String(row.mime_type) : undefined,
            createdAt: String(row.link_created_at ?? ''),
        };
    }
}
