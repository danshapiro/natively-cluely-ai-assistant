import type Database from 'better-sqlite3';

/**
 * Shared mode document schema (idempotent lazy initializer; precedent:
 * ModeHybridRetriever.ensureIndexTable for the legacy reference tables).
 *
 * Storage model:
 * - `documents` holds deduped byte rows keyed by full SHA-256 `content_hash`.
 * - `mode_documents` is the only mode/document relationship: display_name,
 *   pinned, sort_order per link; many links can share one document.
 * - `mode_document_chunks` / `mode_document_index_state` are the retrieval
 *   index for unpinned documents, keyed by shared `document_id`.
 *
 * Schema-version gating and legacy backfill order stay owned by
 * DatabaseManager.runMigrations (v21 → v22); this helper is the single source
 * of the DDL so production migrations, the repository boundary, one-time port
 * scripts, and live-verification harnesses create identical tables on their
 * injected handles.
 *
 * NOTE (Task 2 → Task 6 handoff): the legacy mode_reference_files /
 * mode_reference_chunks / mode_reference_index_state tables are deliberately
 * NOT dropped by the v22 migration — runtime reference-file readers
 * (ModeContextRetriever, ModeHybridRetriever, ModesManager, IPC/preload,
 * renderer) still exist until the Task 6 public API/UI cutover, which owns
 * the final drop so the shipped DB keeps only the tables below.
 */
export function ensureModeDocumentSchema(db: Database.Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL UNIQUE,
            content TEXT NOT NULL,
            byte_size INTEGER NOT NULL DEFAULT 0,
            source_kind TEXT NOT NULL DEFAULT 'upload',
            original_name TEXT NOT NULL DEFAULT '',
            mime_type TEXT NOT NULL DEFAULT 'text/plain',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS mode_documents (
            id TEXT PRIMARY KEY,
            mode_id TEXT NOT NULL,
            document_id TEXT NOT NULL,
            display_name TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(mode_id) REFERENCES modes(id) ON DELETE CASCADE,
            FOREIGN KEY(document_id) REFERENCES documents(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS mode_document_index_state (
            document_id TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            indexed_at INTEGER NOT NULL,
            chunk_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending',
            embedding_space TEXT
        );

        CREATE TABLE IF NOT EXISTS mode_document_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL,
            chunk_index INTEGER NOT NULL,
            text TEXT NOT NULL,
            embedding BLOB,
            embedding_space TEXT,
            created_at INTEGER NOT NULL,
            UNIQUE(document_id, chunk_index)
        );

        CREATE INDEX IF NOT EXISTS idx_mode_documents_mode ON mode_documents(mode_id);
        CREATE INDEX IF NOT EXISTS idx_mode_documents_document ON mode_documents(document_id);
        CREATE INDEX IF NOT EXISTS idx_mode_document_chunks_document ON mode_document_chunks(document_id);
    `);
}
