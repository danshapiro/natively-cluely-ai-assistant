import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

// Schema 23 removed mode_reference_files. A reference is now a per-mode
// link, so its id (including the id used by the local retrieval cache) must
// be the link id, never the shared document id.
export class SharedModeReferences {
    constructor(private readonly db: Database.Database) {}

    list(modeId: string) {
        return this.db.prepare(`
            SELECT md.id, md.mode_id, md.display_name AS file_name, d.content, md.created_at
            FROM mode_documents md JOIN documents d ON d.id = md.document_id
            WHERE md.mode_id = ?
            ORDER BY md.sort_order, md.created_at, md.id
        `).all(modeId);
    }

    add(file: { id: string; modeId: string; fileName: string; content: string }): void {
        const hash = createHash('sha256').update(file.content, 'utf8').digest('hex');
        this.db.transaction(() => {
            const existing = this.db.prepare('SELECT id, content FROM documents WHERE content_hash = ?')
                .get(hash) as { id: string; content: string } | undefined;
            if (existing && existing.content !== file.content) throw new Error('Document content hash mismatch');

            const documentId = existing?.id ?? `doc_${randomUUID()}`;
            if (!existing) {
                this.db.prepare(`
                    INSERT INTO documents (id, content_hash, content, byte_size, source_kind, original_name, mime_type)
                    VALUES (?, ?, ?, ?, 'upload', ?, 'text/plain')
                `).run(documentId, hash, file.content, Buffer.byteLength(file.content, 'utf8'), file.fileName);
            }
            this.db.prepare(`
                INSERT INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order)
                VALUES (?, ?, ?, ?, 0, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM mode_documents WHERE mode_id = ?))
            `).run(file.id, file.modeId, documentId, file.fileName, file.modeId);
        })();
    }

    remove(id: string): void {
        this.db.transaction(() => {
            const link = this.db.prepare('DELETE FROM mode_documents WHERE id = ? RETURNING document_id')
                .get(id) as { document_id: string } | undefined;
            if (link) this.pruneIfUnlinked(link.document_id);
        })();
    }

    deleteMode(modeId: string): void {
        this.db.transaction(() => {
            const links = this.db.prepare('SELECT DISTINCT document_id FROM mode_documents WHERE mode_id = ?')
                .all(modeId) as { document_id: string }[];
            // The mode_documents foreign key cascades only this mode's links.
            this.db.prepare('DELETE FROM modes WHERE id = ?').run(modeId);
            for (const link of links) this.pruneIfUnlinked(link.document_id);
        })();
    }

    private pruneIfUnlinked(documentId: string): void {
        if (this.db.prepare('SELECT 1 FROM mode_documents WHERE document_id = ? LIMIT 1').get(documentId)) return;
        this.db.prepare('DELETE FROM mode_document_chunks WHERE document_id = ?').run(documentId);
        this.db.prepare('DELETE FROM mode_document_index_state WHERE document_id = ?').run(documentId);
        this.db.prepare('DELETE FROM documents WHERE id = ?').run(documentId);
    }
}
