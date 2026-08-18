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

let db;
beforeEach(() => { db = new Database(':memory:'); });

const mockVectorStore = {};

describe('W3/T3: indexDocument persistence', () => {
    test('persists chunk text + vectors + space keyed by document_id, status ready', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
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
        await r.indexDocument(DOC);
        const batchCallsAfterFirst = pipeline.calls.batch.length;
        await r.indexDocument(DOC);
        assert.equal(pipeline.calls.batch.length, batchCallsAfterFirst, 'no second batch embed');
    });

    test('content change (new content hash) → re-index', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        await r.indexDocument(DOC);
        const before = pipeline.calls.batch.length;
        await r.indexDocument({ ...DOC, content: DOC.content + ' updated with the new enterprise quota table', contentHash: 'hash2' });
        assert.equal(pipeline.calls.batch.length, before + 1, 're-embedded after hash change');
    });

    test('embedder unavailable → lexical_only status, chunk text still persisted', async () => {
        const pipeline = makePipeline({ ready: false });
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        await r.indexDocument(DOC);
        assert.equal(r.getDocumentIndexStatus('doc_shared').status, 'lexical_only');
        const chunks = db.prepare('SELECT * FROM mode_document_chunks WHERE document_id = ?').all('doc_shared');
        assert.ok(chunks.length >= 1);
        assert.equal(chunks[0].embedding, null);
    });

    test('removeDocumentIndex drops chunks + state', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
        await r.indexDocument(DOC);
        r.removeDocumentIndex('doc_shared');
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mode_document_chunks WHERE document_id = ?').get('doc_shared').n, 0);
        assert.equal(r.getDocumentIndexStatus('doc_shared').status, 'pending');
    });
});

describe('W3/T3: hot-path retrieval', () => {
    test('with a ready index, retrieveForMode embeds ONLY the query', async () => {
        const pipeline = makePipeline();
        const r = new ModeHybridRetriever(db, mockVectorStore, pipeline, makeStore());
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
