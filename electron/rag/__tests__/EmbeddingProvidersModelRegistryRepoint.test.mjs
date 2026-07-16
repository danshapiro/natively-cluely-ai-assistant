// electron/rag/__tests__/EmbeddingProvidersModelRegistryRepoint.test.mjs
//
// C5: the four RAG embedding providers (OpenAIEmbeddingProvider.ts,
// OllamaEmbeddingProvider.ts, LocalEmbeddingProvider.ts,
// GeminiEmbeddingProvider.ts) each hardcode a default model-ID literal that
// duplicates the single source of truth in electron/llm/modelRegistry.ts's
// EMBEDDINGS export. This repoints each default to the registry export.
// Only the model ID moves -- each provider's `dimensions` stays coupled to
// that provider (design non-goal to unify dimensions across providers).
//
// This is a structural/source-text test (mirrors
// VisionProviderRegistryModelRegistryRepoint.test.mjs and
// CodexCliServiceModelRegistryRepoint.test.mjs) because we're verifying the
// exact source-level repoint, not just the resulting runtime values.
//
// Invariants:
//   1. Each file imports { EMBEDDINGS } from '../../llm/modelRegistry'.
//   2. OpenAIEmbeddingProvider.ts: constructor default model = EMBEDDINGS.openai;
//      dimensions stays 1536; the "symmetric" comment is preserved.
//   3. OllamaEmbeddingProvider.ts: constructor default model = EMBEDDINGS.ollama;
//      dimensions stays 768; the asymmetric-prefix comments are preserved.
//   4. LocalEmbeddingProvider.ts: readonly model = EMBEDDINGS.local; dimensions
//      stays 384; the pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', ...)
//      call is a transformers.js pipeline identifier (NOT the registry default
//      arg) and is left untouched -- a documented exemption.
//   5. GeminiEmbeddingProvider.ts: DEFAULT_MODEL = EMBEDDINGS.gemini; DEFAULT_DIMS
//      stays 768.
//   6. No live literal 'text-embedding-3-small' / 'nomic-embed-text' /
//      'gemini-embedding-2' remains outside of comments in any of the four files.
//   7. 'Xenova/all-MiniLM-L6-v2' remains ONLY at the pipeline() call in
//      LocalEmbeddingProvider.ts (the documented exemption) -- not as the
//      constructor default assignment.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const providersDir = path.resolve(__dirname, '../providers');

function readSrc(file) {
  return readFileSync(path.join(providersDir, file), 'utf8');
}

// Strip `//` line comments and `/* */` block comments so "literal remains
// outside of comments" checks don't get tripped up by documentation mentions.
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

const EMBEDDINGS_IMPORT_RE = /import\s*\{\s*EMBEDDINGS\s*\}\s*from\s*['"]\.\.\/\.\.\/llm\/modelRegistry['"]/;

describe('C5: RAG embedding providers default model IDs repointed to modelRegistry.EMBEDDINGS', () => {
  describe('OpenAIEmbeddingProvider.ts', () => {
    const src = readSrc('OpenAIEmbeddingProvider.ts');

    test('imports EMBEDDINGS from ../../llm/modelRegistry', () => {
      assert.match(src, EMBEDDINGS_IMPORT_RE);
    });

    test('constructor default model is EMBEDDINGS.openai', () => {
      assert.match(src, /model\s*=\s*EMBEDDINGS\.openai\b/);
    });

    test('dimensions stays 1536', () => {
      assert.match(src, /readonly dimensions = 1536;/);
    });

    test('symmetric comment is preserved', () => {
      assert.match(src, /text-embedding-3-small is symmetric/);
    });

    test('no live literal "text-embedding-3-small" remains outside comments', () => {
      assert.doesNotMatch(stripComments(src), /text-embedding-3-small/);
    });
  });

  describe('OllamaEmbeddingProvider.ts', () => {
    const src = readSrc('OllamaEmbeddingProvider.ts');

    test('imports EMBEDDINGS from ../../llm/modelRegistry', () => {
      assert.match(src, EMBEDDINGS_IMPORT_RE);
    });

    test('constructor default model is EMBEDDINGS.ollama', () => {
      assert.match(src, /model\s*=\s*EMBEDDINGS\.ollama\b/);
    });

    test('dimensions stays 768 with its comment preserved', () => {
      assert.match(src, /readonly dimensions = 768; \/\/ nomic-embed-text outputs 768/);
    });

    test('asymmetric-prefix comments are preserved', () => {
      assert.match(src, /nomic-embed-text is asymmetric — documents get a prefix/);
      assert.match(src, /nomic-embed-text is asymmetric — queries get a different prefix/);
    });

    test('no live literal "nomic-embed-text" remains outside comments', () => {
      assert.doesNotMatch(stripComments(src), /nomic-embed-text/);
    });
  });

  describe('LocalEmbeddingProvider.ts', () => {
    const src = readSrc('LocalEmbeddingProvider.ts');

    test('imports EMBEDDINGS from ../../llm/modelRegistry', () => {
      assert.match(src, EMBEDDINGS_IMPORT_RE);
    });

    test('readonly model is EMBEDDINGS.local', () => {
      assert.match(src, /readonly model = EMBEDDINGS\.local;/);
    });

    test('dimensions stays 384 with its comment preserved', () => {
      assert.match(src, /readonly dimensions = 384; \/\/ all-MiniLM-L6-v2/);
    });

    test('pipeline() call keeps the literal Xenova/all-MiniLM-L6-v2 identifier (documented exemption)', () => {
      assert.match(
        src,
        /pipeline\('feature-extraction', 'Xenova\/all-MiniLM-L6-v2', \{/,
        'the transformers.js pipeline() call is a library model identifier, not the registry default arg, and is intentionally left as a literal'
      );
    });

    test('"Xenova/all-MiniLM-L6-v2" appears only at the pipeline() call, not as the constructor default', () => {
      const stripped = stripComments(src);
      const matches = stripped.match(/Xenova\/all-MiniLM-L6-v2/g) || [];
      assert.equal(
        matches.length,
        1,
        'expected exactly one live literal occurrence (the pipeline() call); the constructor default must use EMBEDDINGS.local instead'
      );
    });
  });

  describe('GeminiEmbeddingProvider.ts', () => {
    const src = readSrc('GeminiEmbeddingProvider.ts');

    test('imports EMBEDDINGS from ../../llm/modelRegistry', () => {
      assert.match(src, EMBEDDINGS_IMPORT_RE);
    });

    test('DEFAULT_MODEL is EMBEDDINGS.gemini', () => {
      assert.match(src, /const DEFAULT_MODEL = EMBEDDINGS\.gemini;/);
    });

    test('DEFAULT_DIMS stays 768', () => {
      assert.match(src, /const DEFAULT_DIMS = 768;/);
    });

    test('no live literal "gemini-embedding-2" remains outside comments', () => {
      assert.doesNotMatch(stripComments(src), /gemini-embedding-2/);
    });
  });
});
