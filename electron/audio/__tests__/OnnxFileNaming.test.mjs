// Regression test for the whisperWorker.ts diag decoder-stat bug
// (spotted alongside the 2026-07-19 recycle-loses-finals investigation):
// the init diagnostics block's `_encName`/`_decName` logic only handled a
// STRING dtype (`typeof dtype === 'string'`). On Windows/Linux,
// resolveInferenceConfig() returns the MIXED per-file dtype Record
// (WHISPER_SAFE_DTYPE: encoder_model=fp32, decoder_model_merged=q8, ...),
// so that check was always false for the real deployed config -- the diag
// silently fell back to the UNQUANTIZED filename ('decoder_model_merged.onnx')
// while the file actually on disk was 'decoder_model_merged_quantized.onnx'
// (q8's real suffix, per transformers.js's own DEFAULT_DTYPE_SUFFIX_MAPPING
// -- '_quantized', NOT '_q8'). Result: decoderBytes stat'd the wrong path
// and reported -1, masking real load diagnostics.
//
// THE FIX: resolveOnnxFileName() (inferenceConfig.ts) resolves the correct
// per-component dtype for BOTH string and Record dtype shapes, and maps it
// to the on-disk suffix transformers.js itself uses.
//
// Runs against the esbuild/tsc-compiled module in dist-electron/.
// Run via: npm run build:electron && node --test electron/audio/__tests__/

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveCompiled(relPath) {
    const compiledPath = path.resolve(__dirname, relPath);
    if (!fs.existsSync(compiledPath)) {
        throw new Error(
            `Compiled file not found: ${compiledPath}\n` +
            `Run 'npm run build:electron' before this test suite.`
        );
    }
    return compiledPath;
}

const { resolveOnnxFileName } = await import(
    pathToFileURL(resolveCompiled('../../../dist-electron/electron/audio/whisper/inferenceConfig.js')).href
);

describe('resolveOnnxFileName', () => {
    test('mixed per-file dtype (the real Windows/Linux config): decoder resolves to the quantized suffix, not unquantized', () => {
        const dtype = {
            encoder_model: 'fp32',
            decoder_model: 'q8',
            decoder_model_merged: 'q8',
            decoder_with_past_model: 'q8',
        };
        assert.equal(resolveOnnxFileName('decoder_model_merged', dtype), 'decoder_model_merged_quantized.onnx');
    });

    test('mixed per-file dtype: encoder stays unquantized (fp32 -> empty suffix)', () => {
        const dtype = {
            encoder_model: 'fp32',
            decoder_model_merged: 'q8',
        };
        assert.equal(resolveOnnxFileName('encoder_model', dtype), 'encoder_model.onnx');
    });

    test('uniform string dtype "fp32" (Apple Silicon path): no suffix for either component', () => {
        assert.equal(resolveOnnxFileName('encoder_model', 'fp32'), 'encoder_model.onnx');
        assert.equal(resolveOnnxFileName('decoder_model_merged', 'fp32'), 'decoder_model_merged.onnx');
    });

    test('uniform string dtype "q8": quantized suffix applies to both components', () => {
        assert.equal(resolveOnnxFileName('encoder_model', 'q8'), 'encoder_model_quantized.onnx');
        assert.equal(resolveOnnxFileName('decoder_model_merged', 'q8'), 'decoder_model_merged_quantized.onnx');
    });

    test('a component missing from the Record dtype map defaults to fp32 (no suffix) rather than throwing', () => {
        const dtype = { decoder_model_merged: 'q8' }; // encoder_model absent
        assert.equal(resolveOnnxFileName('encoder_model', dtype), 'encoder_model.onnx');
    });

    test('other known dtypes map to transformers.js\'s real on-disk suffixes', () => {
        assert.equal(resolveOnnxFileName('encoder_model', 'q4'), 'encoder_model_q4.onnx');
        assert.equal(resolveOnnxFileName('encoder_model', 'fp16'), 'encoder_model_fp16.onnx');
        assert.equal(resolveOnnxFileName('encoder_model', 'int8'), 'encoder_model_int8.onnx');
    });
});
