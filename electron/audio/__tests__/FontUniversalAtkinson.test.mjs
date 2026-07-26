// Guards for the app font policy (docs/plans/2026-07-26-aladin-brand-font.md).
// Policy: the 'Iago' brand word renders in 'Iago Brand' (Tailwind font-brand —
// a 4-glyph Aladin woff2 subset) in exactly two places in Launcher.tsx: the
// wordmark h1 and the 'Start Iago' CTA span. CelebMF is deleted; everything
// else inherits the global Atkinson Hyperlegible stack (var(--font-system) /
// Tailwind font-sans).
// Siblings: FontMigrationAtkinson.test.mjs (Atkinson faces, stack order, CSP)
// and BrandFontAladin.test.mjs (brand font assets + declarations).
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

test('font-celeb utilities have zero consumers anywhere in src/ (CelebMF is deleted)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (/font-celeb/.test(line)) {
                offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: font-celeb utilities no longer exist; the brand word uses font-brand (Iago Brand / Aladin subset)');
});

test('font-brand is reserved for the two brand-word sites in Launcher.tsx (wordmark h1 + CTA Iago span)', () => {
    const hits = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            if (line.includes('font-brand')) {
                hits.push({ where: `${path.relative(ROOT, file)}:${i + 1}`, line });
            }
        });
    }
    assert.equal(hits.length, 2,
        `BUG: font-brand must have exactly two consumers (wordmark h1 + CTA Iago span), got: ${hits.map((h) => h.where).join(', ') || 'none'}`);
    for (const h of hits) {
        assert.ok(h.where.startsWith(path.join('src', 'components', 'Launcher.tsx')),
            `BUG: font-brand consumers must be in src/components/Launcher.tsx, got: ${h.where}`);
        assert.ok(!/\b(uppercase|lowercase|capitalize)\b/.test(h.line),
            `BUG: text-transform on a brand-word element requests characters outside the 4-glyph (I/a/g/o) subset — per-character fallback soup: ${h.where}`);
    }
    assert.ok(hits.some((h) => h.line.includes('>Iago</h1>')),
        'BUG: the brand wordmark h1 must use font-brand');
    assert.ok(hits.some((h) => h.line.includes('>Iago</span>')),
        'BUG: the CTA must wrap ONLY the word Iago in a font-brand span (the subset has just I/a/g/o glyphs — applying the family to "Start Iago" would render the a in Start in Aladin while S/t/r fall back)');
});

// ──── Inline font-stack bypass guards (Task 3) ──────────────────────────────────────────────────
// Every inline fontFamily in renderer sources must be either a deliberate
// monospace stack (code/transcript surfaces) or the global var(--font-system).
// Hardcoded system-font stacks silently bypass Atkinson.

const FORBIDDEN_FAMILY_TOKENS = ['-apple-system', 'BlinkMacSystemFont', 'SF Pro', 'Satoshi', 'Geist'];

test('no hardcoded system font families remain in src/ TS/TSX (Atkinson reachable everywhere)', () => {
    const offenders = [];
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        if (!/\.(ts|tsx)$/.test(file)) continue;
        const lines = readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, i) => {
            for (const tok of FORBIDDEN_FAMILY_TOKENS) {
                if (line.includes(tok)) {
                    offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
                    break;
                }
            }
        });
    }
    assert.deepEqual(offenders, [],
        'BUG: hardcoded system-font stacks bypass the global Atkinson stack; use var(--font-system) (or a deliberate monospace stack)');
});

test('every inline fontFamily is a monospace stack, var(--font-system), or the T.font token', () => {
    const offenders = [];
    // Matches fontFamily: <quoted string> or fontFamily: <identifier expression>
    const re = /fontFamily:\s*('([^']*)'|"([^"]*)"|`([^`]*)`|([A-Za-z_$][\w.$]*))/g;
    for (const file of walkSources(path.join(ROOT, 'src'))) {
        if (!/\.(ts|tsx)$/.test(file)) continue;
        const text = readFileSync(file, 'utf8');
        let m;
        while ((m = re.exec(text)) !== null) {
            const quoted = m[2] ?? m[3] ?? m[4];
            const identifier = m[5];
            const value = quoted ?? identifier;
            const ok = quoted !== undefined
                ? (quoted.includes('monospace') || quoted === 'var(--font-system)')
                : identifier === 'T.font';
            if (!ok) {
                const lineNo = text.slice(0, m.index).split('\n').length;
                offenders.push(`${path.relative(ROOT, file)}:${lineNo}: fontFamily: ${value}`);
            }
        }
    }
    assert.deepEqual(offenders, [],
        'BUG: inline fontFamily must be a deliberate monospace stack, var(--font-system), or the (fixed) T.font token');
});

test('the PermissionsToaster T.font design token resolves to the global stack', () => {
    const toaster = read('src/components/onboarding/PermissionsToaster.tsx');
    assert.match(toaster, /font:\s*'var\(--font-system\)'/,
        'BUG: T.font must be var(--font-system) so both toaster fontFamily: T.font sites inherit Atkinson');
});
