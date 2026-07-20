import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertProbeSamplesToPcm16 } from '../probePcm.mjs';

function f32Buffer(samples) {
  const buf = Buffer.alloc(samples.length * 4);
  samples.forEach((s, i) => buf.writeFloatLE(s, i * 4));
  return buf;
}

test('converts 0.0 to 0', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([0]));
  assert.equal(out.readInt16LE(0), 0);
});

test('converts 1.0 to 32767 (clamped -- 1.0 * 32768 = 32768 overflows Int16)', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([1.0]));
  assert.equal(out.readInt16LE(0), 32767);
});

test('converts -1.0 to -32768 (exact lower bound, no clamping needed)', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([-1.0]));
  assert.equal(out.readInt16LE(0), -32768);
});

test('clamps samples above 1.0 to 32767', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([2.5]));
  assert.equal(out.readInt16LE(0), 32767);
});

test('clamps samples below -1.0 to -32768', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([-2.5]));
  assert.equal(out.readInt16LE(0), -32768);
});

test('rounds fractional values instead of truncating', () => {
  // 0.5 / 32768 = 0.0000152587..., * 32768 = 0.5 -> Math.round(0.5) = 1
  const out = convertProbeSamplesToPcm16(f32Buffer([0.5 / 32768]));
  assert.equal(out.readInt16LE(0), 1);
});

test('writes samples little-endian (verified via readInt16LE vs readInt16BE)', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([0.5]));
  const le = out.readInt16LE(0);
  const be = out.readInt16BE(0);
  assert.equal(le, 16384);
  assert.notEqual(le, be);
});

test('converts multiple samples in order, output length = 2 bytes per sample', () => {
  const out = convertProbeSamplesToPcm16(f32Buffer([0, 0.5, -0.5]));
  assert.equal(out.length, 6);
  assert.equal(out.readInt16LE(0), 0);
  assert.equal(out.readInt16LE(2), 16384);
  assert.equal(out.readInt16LE(4), -16384);
});

test('returns an empty buffer for empty input', () => {
  const out = convertProbeSamplesToPcm16(Buffer.alloc(0));
  assert.equal(out.length, 0);
});

test('ignores trailing bytes that do not form a complete f32 sample', () => {
  // 4 bytes = 1 full sample + 3 stray bytes that can't form another f32.
  const buf = Buffer.concat([f32Buffer([0.25]), Buffer.from([1, 2, 3])]);
  const out = convertProbeSamplesToPcm16(buf);
  assert.equal(out.length, 2);
  assert.equal(out.readInt16LE(0), 8192);
});
