// Guards for the Atkinson font FOLLOW-UPS (docs/plans/2026-07-26-atkinson-font-followups.md).
// Policy: CelebMF (font-celeb / font-celeb-light) is reserved EXCLUSIVELY for the
// 'Iago' brand wordmark h1 in Launcher.tsx; everything else inherits the global
// Atkinson Hyperlegible stack (var(--font-system) / Tailwind font-sans).
// Sibling of FontMigrationAtkinson.test.mjs, which pins the @font-face set, the
// stack order, the CSP, and the wordmark's font-celeb-light.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function* walkSources(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) yield* walkSources(p);
        else if (/\.(ts|tsx|css)$/.test(entry.name)) yield p;
    }
}

test('font-celeb (CelebMF Medium) has zero consumers in src/ — Atkinson everywhere except the wordmark', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/font-celeb(?!-light)/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: font-celeb (CelebMF) is reserved for the brand wordmark, which uses font-celeb-light; every other element must inherit Atkinson');
});

test('font-celeb-light has exactly one consumer: the Launcher brand wordmark', () => {
    const hits = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('font-celeb-light')) {
                hits.push(`${path.relative(ROOT, file)}:${i + 1}`);
            }
        });
    }
    assert.equal(hits.length, 1,
        `BUG: font-celeb-light must have exactly one consumer (the Launcher wordmark h1), got: ${hits.join(', ') || 'none'}`);
    assert.ok(hits[0].startsWith(path.join('src', 'components', 'Launcher.tsx')),
        `BUG: the only font-celeb-light consumer must be src/components/Launcher.tsx, got: ${hits[0]}`);
});
