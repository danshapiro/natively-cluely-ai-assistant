// electron/services/__tests__/ModeUploadIndexing.test.mjs
//
// PI v3 (W3) / Task 3: mode DOCUMENTS are chunked + embedded + PERSISTED at
// upload time so the per-question hot path embeds only the live query.
// Chunk/index state is keyed by the shared `document_id` (full SHA-256
// content identity from Task 2), never by a per-mode file id. Invariants:
//   1. indexDocument persists chunk text + vectors + space id, status → 'ready'.
//   2. retrieveForMode() with a ready index embeds ONLY the query (no chunk embeds).
//   3. Content-hash change → re-index; unchanged hash + same space → no re-embed.
//   4. Space mismatch → stored vectors unused (never cross-space cosine),
//      ephemeral embed for this query, re-index scheduled.
//   5. removeDocumentIndex drops chunks + state.
//   6. Embedder unavailable → status 'lexical_only', retrieval still works.
//
// Uses a REAL in-memory better-sqlite3 DB (the table DDL is the unit under
// test) + a mocked embedding pipeline + a stub ModeDocumentStore.

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeHybridRetriever.js');
const { ModeHybridRetriever } = await import(pathToFileURL(distPath).href);
const { ModeDocumentRepository } = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeDocumentRepository.js')).href);
const { ModeDocumentStore } = await import(pathToFileURL(path.resolve(__dirname, '../../../dist-electron/electron/services/modes/ModeDocumentStore.js')).href);

const Database = require('better-sqlite3');

const SPACE_A = 'gemini:embedding-2:768';
const SPACE_B = 'openai:text-embedding-3-small:1536';

function makePipeline({ space = SPACE_A, ready = true } = {}) {
    const calls = { query: 0, batch: [] };
    return {
        calls,
        isReady: () => ready,
        getActiveSpaceKey: () => (ready ? space : undefined),
        getEmbeddingForQuery: async () => { calls.query++; return [1, 0, 0, 0]; },
        getEmbeddings: async (texts) => {
            calls.batch.push(texts.length);
            // Deterministic per-text vectors: similar to query iff text mentions 'enterprise'.
            return texts.map(t => (t.includes('enterprise') ? [0.95, 0.05, 0, 0] : [0, 1, 0, 0]));
        },
        getEmbedding: async (t) => (t.includes('enterprise') ? [0.95, 0.05, 0, 0] : [0, 1, 0, 0]),
    };
}

const DOC = {
    id: 'mdoc_1',
    documentId: 'doc_shared',
    modeId: 'mode_sales',
    displayName: 'sales-playbook.md',
    content: 'enterprise plan pricing details include SSO support and audit logs for every customer account region',
    contentHash: 'hash1',
    byteSize: 86,
    pinned: false,
    sortOrder: 0,
};

// Stub ModeDocumentStore: retrieval reads ONLY mode-scoped unpinned
// documents through this boundary.
function makeStore(docsByMode = { mode_sales: [DOC] }) {
    return {
        getUnpinnedDocumentsForRetrieval: (modeId) => docsByMode[modeId] ?? [],
    };
}

// The retriever's staleness guard refuses to persist chunks for a document
// whose byte row/link rows are gone (delete-during-indexing protection), so
// fixture documents need real DB rows — exactly what the production
// repository maintains for every uploaded document.
function seedDocRow(db, doc) {
    db.exec(`CREATE TABLE IF NOT EXISTS modes (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', template_type TEXT NOT NULL DEFAULT '', mode_kind TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 0, settings_json TEXT, settings_revision INTEGER NOT NULL DEFAULT 0);`);
    db.prepare(`INSERT OR IGNORE INTO modes (id, name) VALUES (?, ?)`).run(doc.modeId, doc.modeId);
    db.prepare(`INSERT OR IGNORE INTO documents (id, content_hash, content, byte_size) VALUES (?, ?, ?, ?)`)
        .run(doc.documentId, doc.contentHash || `hash-${doc.documentId}`, doc.content, doc.byteSize ?? doc.content.length);
    db.prepare(`INSERT OR IGNORE INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order) VALUES (?, ?, ?, ?, 0, 0)`)
        .run(doc.id, doc.modeId, doc.documentId, doc.displayName);
}

let db;
beforeEach(() => { db = new Database(':memory:'); });

const mockVectorStore = {};

describe('W3/T3: indexDocument persistence', () => {
    test('persists chunk text + vectors + space keyed by document_id, status ready', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);

        const chunks = db.prepare('SELECT * FROM mode_document_chunks WHERE document_id = ?').all('doc_shared');
        assert.ok(chunks.length > 0);
        assert.ok(chunks[0].embedding instanceof Buffer, 'vector persisted as BLOB');
        assert.equal(chunks[0].embedding_space, SPACE_A);

        assert.deepEqual(r.getDocumentIndexStatus('doc_shared'), { status: 'ready', chunkCount: chunks.length });
    });

    test('unchanged hash + same space → second indexDocument is a no-op (no re-embed)', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);
        const batchCallsAfterFirst = pipeline.calls.batch.length;
        await r.indexDocument(DOC);
        assert.equal(pipeline.calls.batch.length, batchCallsAfterFirst, 'no second batch embed');
    });

    test('content change (new content hash) → re-index', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);
        const before = pipeline.calls.batch.length;
        await r.indexDocument({ ...DOC, content: DOC.content + ' updated with the new enterprise quota table', contentHash: 'hash2' });
        assert.equal(pipeline.calls.batch.length, before + 1, 're-embedded after hash change');
    });

    test('embedder unavailable → lexical_only status, chunk text still persisted', async () => {
        const pipeline = makePipeline({ ready: false });
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);
        assert.equal(r.getDocumentIndexStatus('doc_shared').status, 'lexical_only');
        const chunks = db.prepare('SELECT * FROM mode_document_chunks WHERE document_id = ?').all('doc_shared');
        assert.ok(chunks.length >= 1);
        assert.equal(chunks[0].embedding, null);
    });

    test('removeDocumentIndex drops chunks + state', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);
        r.removeDocumentIndex('doc_shared');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get('doc_shared').n, 0);
        assert.equal(r.getDocumentIndexStatus('doc_shared').status, 'pending');
    });

    test('a document deleted while its embeddings are in flight is never resurrected by the stale job', async () => {
        // Real repository/store so the delete path genuinely prunes the byte
        // row, chunks, and index state DURING the retriever's embed await
        // (the fire-and-forget upload kick runs concurrently with IPC deletes).
        db.exec(`CREATE TABLE IF NOT EXISTS modes (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', template_type TEXT NOT NULL DEFAULT '', mode_kind TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 0, settings_json TEXT, settings_revision INTEGER NOT NULL DEFAULT 0);`);
        db.prepare(`INSERT INTO modes (id, name) VALUES ('mode_victim', 'Victim')`).run();
        const store = new ModeDocumentStore(new ModeDocumentRepository(db));
        const added = store.addDocument({ modeId: 'mode_victim', content: 'stale race content block with enough words to chunk '.repeat(40), displayName: 'victim.md', pinned: false });
        assert.equal(added.ok, true);
        const doc = added.value;

        let releaseEmbeddings;
        const gate = new Promise((resolve) => { releaseEmbeddings = resolve; });
        const pipeline = {
            ...makePipeline(),
            getEmbeddings: async (texts) => { await gate; return texts.map(() => [1, 0, 0, 0]); },
        };
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, store);

        const job = r.indexDocument(doc);
        // While the embed await is parked, the user deletes the only link:
        // pruneUnlinkedDocument drops the byte row, chunks, and index state.
        const removed = store.removeDocument(doc.id);
        assert.equal(removed.ok, true);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get(doc.documentId).n, 0, 'byte row pruned');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_index_state WHERE document_id = ?').get(doc.documentId).n, 0, 'index state pruned');

        releaseEmbeddings();
        await job;

        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get(doc.documentId).n, 0,
            'stale indexing job must not recreate chunks for a deleted document (orphaned text violates the pruning contract)');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_index_state WHERE document_id = ?').get(doc.documentId).n, 0,
            'stale indexing job must not recreate index state for a deleted document');
        assert.equal(r.getDocumentIndexStatus(doc.documentId).status, 'pending');
    });

    test('a failure DURING the embed await of an already-deleted document persists nothing either', async () => {
        db.exec(`CREATE TABLE IF NOT EXISTS modes (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', template_type TEXT NOT NULL DEFAULT '', mode_kind TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 0, settings_json TEXT, settings_revision INTEGER NOT NULL DEFAULT 0);`);
        db.prepare(`INSERT INTO modes (id, name) VALUES ('mode_victim2', 'Victim2')`).run();
        const store = new ModeDocumentStore(new ModeDocumentRepository(db));
        const added = store.addDocument({ modeId: 'mode_victim2', content: 'failing stale race content block with words '.repeat(40), displayName: 'victim2.md', pinned: false });
        assert.equal(added.ok, true);
        const doc = added.value;

        let rejectEmbeddings;
        const gate = new Promise((_resolve, reject) => { rejectEmbeddings = reject; });
        const pipeline = {
            ...makePipeline(),
            getEmbeddings: async (_texts) => { await gate; throw new Error('embedder exploded'); },
        };
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, store);

        const job = r.indexDocument(doc);
        const removed = store.removeDocument(doc.id);
        assert.equal(removed.ok, true);
        rejectEmbeddings(new Error('embedder exploded'));
        await job; // must still resolve (never throws), but persist nothing

        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get(doc.documentId).n, 0,
            'failed stale job must not park chunk text for a deleted document');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_index_state WHERE document_id = ?').get(doc.documentId).n, 0,
            'failed stale job must not park failed index state for a deleted document');
    });

    test('deleting ONE of two links during indexing keeps the index (shared byte row survives)', async () => {
        // pruneUnlinkedDocument only drops bytes/chunks/state when the LAST link
        // goes; a stale-job guard must never bite while another mode still links
        // the same deduped byte row.
        db.exec(`CREATE TABLE IF NOT EXISTS modes (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', template_type TEXT NOT NULL DEFAULT '', mode_kind TEXT NOT NULL DEFAULT '', is_active INTEGER NOT NULL DEFAULT 0, settings_json TEXT, settings_revision INTEGER NOT NULL DEFAULT 0);`);
        db.prepare(`INSERT INTO modes (id, name) VALUES ('mode_a', 'A'), ('mode_b', 'B')`).run();
        const store = new ModeDocumentStore(new ModeDocumentRepository(db));
        const content = 'shared two-mode content block with enough words to chunk '.repeat(40);
        const linkA = store.addDocument({ modeId: 'mode_a', content, displayName: 'shared.md', pinned: false }).value;
        const linkB = store.addDocument({ modeId: 'mode_b', content, displayName: 'shared.md', pinned: false }).value;
        assert.equal(linkA.documentId, linkB.documentId, 'identical content dedupes onto one shared byte row');
        let releaseEmbeddings;
        const gate = new Promise((resolve) => { releaseEmbeddings = resolve; });
        const pipeline = {
            ...makePipeline(),
            getEmbeddings: async (texts) => { await gate; return texts.map(() => [1, 0, 0, 0]); },
        };
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, store);
        const job = r.indexDocument(linkA);
        const removed = store.removeDocument(linkA.id);
        assert.equal(removed.ok, true);
        assert.ok(db.prepare('SELECT COUNT(*) AS n FROM documents WHERE id = ?').get(linkA.documentId).n === 1, 'byte row survives via mode B link');
        releaseEmbeddings();
        await job;
        assert.ok(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get(linkA.documentId).n > 0,
            'a still-linked document must finish indexing normally');
        assert.equal(r.getDocumentIndexStatus(linkA.documentId).status, 'ready');
    });
});

describe('W3/T3: hot-path retrieval', () => {
    test('with a ready index, retrieveForMode embeds ONLY the query', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        seedDocRow(db, DOC);
        await r.indexDocument(DOC);
        pipeline.calls.batch.length = 0;
        pipeline.calls.query = 0;

        const result = await r.retrieveForMode({
            query: 'tell me about the enterprise plan pricing structure',
            modeId: 'mode_sales', tokenBudget: 1000, topK: 3,
        });
        assert.ok(result.chunks.length > 0, 'retrieved from persisted vectors');
        assert.ok(result.usedHybrid);
        assert.equal(pipeline.calls.query, 1, 'exactly one query embed');
        assert.equal(pipeline.calls.batch.length, 0, 'ZERO chunk batch embeds on the hot path');
        assert.ok(result.chunks[0].vectorScore > 0.5, 'cosine computed against persisted vector');
        assert.equal(result.chunks[0].documentId, 'doc_shared');
        assert.equal(result.chunks[0].displayName, 'sales-playbook.md');
    });

    test('space mismatch → persisted vectors ignored (no cross-space cosine), ephemeral embed used', async () => {
        const pipelineA = makePipeline({ space: SPACE_A });
        const rA = new ModeHybridRetriever(db, mockVectorStore, pipelineA, makeStore());
        seedDocRow(db, DOC);
        await rA.indexDocument(DOC);

        // New retriever on the SAME db but a DIFFERENT embedding space.
        const pipelineB = makePipeline({ space: SPACE_B });
        const rB = new ModeHybridRetriever(db, mockVectorStore, pipelineB, makeStore());
        const result = await rB.retrieveForMode({
            query: 'tell me about the enterprise plan pricing structure',
            modeId: 'mode_sales', tokenBudget: 1000, topK: 3,
        });
        assert.ok(result.chunks.length > 0);
        // Hot path had to ephemeral-embed because stored vectors are space-A.
        assert.ok(pipelineB.calls.batch.length >= 1, 'ephemeral embed for mismatched space');
        // Status reporting from B's perspective is 'pending' (state row says
        // ready-in-space-A, which is unusable for B) — until the background
        // re-index lands, after which it flips to ready-in-space-B.
        const status = rB.getDocumentIndexStatus('doc_shared').status;
        assert.ok(status === 'pending' || status === 'ready', `status=${status}`);
    });

    test('cold DB (never indexed) still retrieves via ephemeral embed (no regression)', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        const result = await r.retrieveForMode({
            query: 'tell me about the enterprise plan pricing structure',
            modeId: 'mode_sales', tokenBudget: 1000, topK: 3,
        });
        assert.ok(result.chunks.length > 0, 'semantic match still works cold');
        assert.ok(result.usedHybrid);
    });
});
