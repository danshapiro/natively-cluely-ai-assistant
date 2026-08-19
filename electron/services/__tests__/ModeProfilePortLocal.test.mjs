import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Temporary fixture suite for the one-time local port of legacy profile
// materials into mode documents (docs/plans/2026-07-04-modes-profile-unification.md,
// Task 9). Every case executes the real script entrypoint as a subprocess:
//
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/one-time-port-profile-to-mode.mjs --fixture
//
// (process.execPath IS that electron binary when this file runs under the
// prescribed `electron --test` runner). No internals are imported here; temp
// DBs are built with raw better-sqlite3 under os.tmpdir(). This file is
// deleted after the successful local port per the plan.

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'one-time-port-profile-to-mode.mjs');

const { PINNED_DOCUMENT_MAX_CHARS } = await import(
    (await import('node:url')).pathToFileURL(
        path.join(REPO_ROOT, 'dist-electron/electron/services/modes/ModeDocumentTypes.js')
    ).href
);

const sqliteAvailable = (() => {
    try { new Database(':memory:').close(); return true; } catch { return false; }
})();

const LEGACY_TABLES = [
    'user_profile', 'resume_nodes', 'profile_custom_notes', 'profile_persona',
    'knowledge_documents', 'company_dossiers', 'negotiation_scripts', 'knowledge_nodes',
];

// ── Fixture DB builders ──────────────────────────────────────────────────────

function fixtureDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'iago-port-fixture-'));
}

function openDb(dbPath) {
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    return db;
}

function createModesSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS modes (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            template_type TEXT NOT NULL DEFAULT 'general',
            custom_context TEXT NOT NULL DEFAULT '',
            is_active INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            settings_json TEXT,
            preset_id TEXT,
            preset_version INTEGER DEFAULT 0,
            is_builtin INTEGER DEFAULT 0,
            mode_kind TEXT,
            description TEXT DEFAULT '',
            icon TEXT DEFAULT '',
            user_prompt TEXT,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
            settings_revision INTEGER DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS mode_note_sections (
            id TEXT PRIMARY KEY,
            mode_id TEXT NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            sort_order INTEGER NOT NULL DEFAULT 0,
            compiled_prompt TEXT DEFAULT '',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);
}

function createCoreSchema(db) {
    createModesSchema(db);
    db.exec(`
        CREATE TABLE IF NOT EXISTS user_profile (
            id INTEGER PRIMARY KEY,
            structured_json TEXT NOT NULL,
            compact_persona TEXT NOT NULL,
            intro_short TEXT,
            intro_interview TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS resume_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT,
            title TEXT,
            organization TEXT,
            start_date TEXT,
            end_date TEXT,
            duration_months INTEGER,
            text_content TEXT,
            tags TEXT,
            embedding BLOB
        );
        CREATE TABLE IF NOT EXISTS profile_custom_notes (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            content TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS profile_persona (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            content TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
    `);
}

function createPremiumSchema(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_documents (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_type TEXT NOT NULL,
            title TEXT,
            raw_text TEXT,
            structured_json TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS company_dossiers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_name TEXT,
            role_title TEXT,
            dossier_text TEXT,
            target_role_text TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS negotiation_scripts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            label TEXT,
            script_text TEXT,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS knowledge_nodes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            node_type TEXT,
            node_text TEXT
        );
    `);
}

/** Empty-but-present legacy rows, mirroring what DatabaseManager seeds. */
function seedEmptyProfile(db) {
    db.prepare("INSERT INTO user_profile (id, structured_json, compact_persona, intro_short, intro_interview) VALUES (1, '', '', NULL, NULL)").run();
    db.prepare("INSERT INTO profile_custom_notes (id, content) VALUES (1, '')").run();
    db.prepare("INSERT INTO profile_persona (id, content) VALUES (1, '')").run();
}

// Sentinel values: fixture-only strings, used to prove (a) content lands in
// documents and (b) raw content never leaks into any printed/written audit.
const S = {
    identity: 'SENTINEL_IDENTITY_DAN_FIXTURE',
    persona: 'SENTINEL_PERSONA_VOICE_FIXTURE',
    compact: 'SENTINEL_COMPACT_PERSONA_FIXTURE',
    introShort: 'SENTINEL_INTRO_SHORT_FIXTURE',
    introInterview: 'SENTINEL_INTRO_INTERVIEW_FIXTURE',
    notes: 'SENTINEL_PERSONAL_NOTES_FIXTURE',
    resumeNode: 'SENTINEL_RESUME_NODE_FRAGMENT',
    resumeDoc: 'SENTINEL_RESUME_RAW_TEXT',
    jdDoc: 'SENTINEL_JD_RAW_TEXT',
    dossierTarget: 'SENTINEL_DOSSIER_TARGET_ROLE_TEXT',
    dossierNoise: 'SENTINEL_DOSSIER_RESEARCH_NOISE',
    scriptNoise: 'SENTINEL_NEGOTIATION_SCRIPT_DERIVED',
    nodeNoise: 'SENTINEL_KNOWLEDGE_NODE_DERIVED',
};
const ALL_SENTINELS = Object.values(S);

function seedFullMaterial(db) {
    const structured = JSON.stringify({
        identity: { name: S.identity },
        experience: [{ title: 'Engineer', org: 'Acme', highlights: ['shipped things'] }],
        skills: ['typescript', 'sqlite'],
    });
    db.prepare(
        'INSERT INTO user_profile (id, structured_json, compact_persona, intro_short, intro_interview) VALUES (1, ?, ?, ?, ?)'
    ).run(structured, S.compact, S.introShort, S.introInterview);
    db.prepare('INSERT INTO profile_custom_notes (id, content) VALUES (1, ?)').run(S.notes);
    db.prepare('INSERT INTO profile_persona (id, content) VALUES (1, ?)').run(S.persona);
    db.prepare(
        "INSERT INTO resume_nodes (category, title, organization, start_date, end_date, text_content) VALUES ('work', 'Engineer', 'Acme', '2019', '2021', ?)"
    ).run(S.resumeNode);
    db.prepare(
        "INSERT INTO knowledge_documents (doc_type, title, raw_text, structured_json) VALUES ('resume', 'Resume', ?, ?)"
    ).run(S.resumeDoc, JSON.stringify({ summary: 'senior engineer' }));
    db.prepare(
        "INSERT INTO knowledge_documents (doc_type, title, raw_text) VALUES ('jd', 'JD', ?)"
    ).run(S.jdDoc);
    db.prepare(
        "INSERT INTO company_dossiers (company_name, role_title, dossier_text, target_role_text) VALUES ('Acme', 'Engineer', ?, ?)"
    ).run(S.dossierNoise, S.dossierTarget);
    db.prepare('INSERT INTO negotiation_scripts (label, script_text) VALUES (?, ?)').run('raise', S.scriptNoise);
    db.prepare('INSERT INTO knowledge_nodes (node_type, node_text) VALUES (?, ?)').run('skill', S.nodeNoise);
}

function buildFixtureDb(dbPath, { premiumTables = false, seed = 'empty', existingMode = null, existingPinnedChars = 0 } = {}) {
    const db = openDb(dbPath);
    createCoreSchema(db);
    if (premiumTables) createPremiumSchema(db);
    if (seed === 'empty') seedEmptyProfile(db);
    if (seed === 'full') seedFullMaterial(db);
    if (existingMode) {
        db.prepare(
            'INSERT INTO modes (id, name, template_type, is_active, settings_json, preset_id, preset_version, is_builtin, mode_kind, user_prompt) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)'
        ).run(
            existingMode.id,
            existingMode.name,
            existingMode.templateType ?? 'looking-for-work',
            existingMode.settingsJson ?? null,
            existingMode.presetId ?? null,
            existingMode.presetVersion ?? 0,
            existingMode.isBuiltin ?? 0,
            existingMode.modeKind ?? null,
            existingMode.userPrompt ?? ''
        );
    }
    if (existingPinnedChars > 0 && existingMode) {
        // A pre-existing user-owned pinned document consuming budget.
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
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
        `);
        const content = 'u'.repeat(existingPinnedChars);
        db.prepare(
            "INSERT INTO documents (id, content_hash, content, byte_size, source_kind) VALUES ('doc_user_pinned', ?, ?, ?, 'upload')"
        ).run('userhash' + existingPinnedChars, content, Buffer.byteLength(content));
        db.prepare(
            "INSERT INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order) VALUES ('mdoc_user_pinned', ?, 'doc_user_pinned', 'User pinned.md', 1, 0)"
        ).run(existingMode.id);
    }
    db.close();
}

// ── Script runner (real entrypoint) ──────────────────────────────────────────

function runPort({ dbPath = null, fixture = true, extraEnv = {} }) {
    const summaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-port-summary-'));
    const env = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        TMPDIR: summaryDir,
        ...extraEnv,
    };
    if (fixture && dbPath) env.IAGO_DB_PATH = dbPath;
    else delete env.IAGO_DB_PATH;
    const args = [SCRIPT];
    if (fixture) args.push('--fixture');
    const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '', summaryDir, error: r.error };
}

function parseSummary(stdout) {
    const lines = stdout.trim().split(/\n/).filter((l) => l.trim().length > 0);
    assert.ok(lines.length > 0, 'script printed nothing to stdout');
    return JSON.parse(lines[lines.length - 1]);
}

function readSummaryFile(summaryDir, name = 'iago-profile-port-summary.json') {
    const p = path.join(summaryDir, name);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function remainingLegacyTables(dbPath) {
    const db = new Database(dbPath, { readonly: true });
    const rows = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${LEGACY_TABLES.map(() => '?').join(',')})`)
        .all(...LEGACY_TABLES);
    db.close();
    return rows.map((r) => r.name);
}

function legacyLinks(dbPath) {
    const db = new Database(dbPath, { readonly: true });
    const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mode_documents'").get();
    if (!has) { db.close(); return []; }
    const rows = db.prepare(`
        SELECT md.id AS link_id, md.mode_id, md.display_name, md.pinned, md.sort_order, d.content, d.content_hash, d.source_kind
        FROM mode_documents md JOIN documents d ON d.id = md.document_id
        ORDER BY md.sort_order ASC, md.id ASC
    `).all();
    db.close();
    return rows;
}

function backupsBesideDb(dbPath) {
    const dir = path.dirname(dbPath);
    const base = path.basename(dbPath);
    return fs.readdirSync(dir).filter((f) => f.startsWith(`${base}.before-modes-profile-unification.`) && f.endsWith('.bak'));
}

function pendingAuditBesideDb(dbPath) {
    const p = `${dbPath}.profile-port-audit.pending.json`;
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

function assertNoSentinelLeak(label, ...artifacts) {
    for (const artifact of artifacts) {
        const text = typeof artifact === 'string' ? artifact : JSON.stringify(artifact);
        for (const sentinel of ALL_SENTINELS) {
            assert.ok(!text.includes(sentinel), `${label} leaked raw fixture content (${sentinel})`);
        }
    }
}

// ── Fixture matrix ───────────────────────────────────────────────────────────

test('(a) main-schema-only DB with empty legacy rows exits nothingToPort and drops only present legacy tables', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: false, seed: 'empty' });

    const r = runPort({ dbPath });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const s = parseSummary(r.stdout);
    assert.equal(s.success, true);
    assert.equal(s.nothingToPort, true);
    assert.equal(s.documentsLinked, 0);
    assert.equal(s.pinnedDocuments, 0);
    assert.equal(s.unpinnedDocuments, 0);
    assert.ok(s.backupPath && fs.existsSync(s.backupPath), 'backup must exist for the drop mutation');
    assert.deepEqual([...s.droppedLegacyTables].sort(), ['profile_custom_notes', 'profile_persona', 'resume_nodes', 'user_profile']);
    assert.deepEqual(remainingLegacyTables(dbPath), []);

    const dbro = new Database(dbPath, { readonly: true });
    const linksTable = dbro.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mode_documents'").get();
    if (linksTable) assert.equal(dbro.prepare('SELECT COUNT(*) AS n FROM mode_documents').get().n, 0);
    dbro.close();

    const fileSummary = readSummaryFile(r.summaryDir);
    assert.equal(fileSummary?.success, true);
    assert.equal(fileSummary?.nothingToPort, true);
    assertNoSentinelLeak('nothingToPort audit', r.stdout, fileSummary, pendingAuditBesideDb(dbPath));
});

test('(b) premium tables present but empty still exit nothingToPort and drop all eight legacy tables', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'empty' });

    const r = runPort({ dbPath });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const s = parseSummary(r.stdout);
    assert.equal(s.success, true);
    assert.equal(s.nothingToPort, true);
    assert.deepEqual([...s.droppedLegacyTables].sort(), [...LEGACY_TABLES].sort());
    assert.deepEqual(remainingLegacyTables(dbPath), []);
    assertNoSentinelLeak('premium-empty audit', r.stdout, readSummaryFile(r.summaryDir));
});

test('(c) full legacy material ports into a created Looking for Work mode with correct pins, dedupe, and a sanitized audit (compiled entrypoint proof)', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'full' });

    const r = runPort({ dbPath });
    // This subprocess IS the compiled-build entrypoint proof: the script can
    // only succeed if it loaded ensureModeDocumentSchema from dist-electron.
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.ok(!r.stderr.includes('ERR_UNKNOWN_FILE_EXTENSION'));
    const s = parseSummary(r.stdout);
    assert.equal(s.success, true);
    assert.equal(s.nothingToPort, false);
    assert.equal(s.modeId, 'mode_builtin_looking_for_work');
    assert.equal(s.modeName, 'Looking for Work');
    assert.equal(s.modeKind, 'looking-for-work');
    assert.equal(s.documentsLinked, 5);
    assert.equal(s.pinnedDocuments, 2);
    assert.equal(s.unpinnedDocuments, 3);
    assert.equal(s.allNonEmptySourcesPreserved, true);
    assert.equal(s.pinnedBudgetExceeded, false);
    assert.deepEqual(s.overflowPinnedAsUnpinned, []);
    assert.deepEqual([...s.droppedLegacyTables].sort(), [...LEGACY_TABLES].sort());
    assert.ok(Array.isArray(s.droppedLegacyTables) && s.droppedLegacyTables.length === 8);
    assert.equal(s.knowledgeDocumentCounts.resume, 1);
    assert.equal(s.knowledgeDocumentCounts.jd, 1);
    assert.equal(s.companyDossierCounts.rows, 1);
    assert.ok(s.companyDossierCounts.chars > 0);
    assert.equal(s.negotiationScriptCounts.rows, 1);
    assert.equal(s.knowledgeNodeCounts.rows, 1);
    assert.ok(s.userProfileColumnLengths.structured_json > 0);
    assert.ok(fs.existsSync(s.backupPath));
    assert.ok(path.basename(s.backupPath).includes('.before-modes-profile-unification.'));

    // DB state: legacy tables gone, links correct.
    assert.deepEqual(remainingLegacyTables(dbPath), []);
    const links = legacyLinks(dbPath);
    const byName = new Map();
    for (const l of links) {
        assert.ok(!byName.has(l.display_name), `duplicate visible link ${l.display_name}`);
        byName.set(l.display_name, l);
        assert.match(l.link_id, /^mdoc_legacy_profile_port_[a-z-]+_[0-9a-f]{12}$/);
    }
    assert.equal(byName.size, 5);
    for (const [name, pinned] of [['Resume.md', 0], ['Target role.md', 0], ['Profile material.md', 0], ['Personal notes.md', 1], ['Answer voice.md', 1]]) {
        assert.ok(byName.has(name), `missing link ${name}`);
        assert.equal(byName.get(name).pinned, pinned, `${name} pin state`);
        assert.equal(byName.get(name).mode_id, s.modeId);
        assert.equal(byName.get(name).source_kind, 'legacy-profile-port');
    }
    assert.ok(byName.get('Resume.md').content.includes(S.resumeDoc));
    assert.ok(byName.get('Resume.md').content.includes(S.resumeNode));
    assert.ok(byName.get('Target role.md').content.includes(S.jdDoc));
    assert.ok(byName.get('Target role.md').content.includes(S.dossierTarget));
    assert.ok(!byName.get('Target role.md').content.includes(S.dossierNoise), 'dossier research text must not be ported');
    assert.ok(byName.get('Profile material.md').content.includes(S.identity));
    assert.ok(byName.get('Answer voice.md').content.includes(S.persona));
    assert.ok(byName.get('Answer voice.md').content.includes(S.compact));
    assert.ok(byName.get('Answer voice.md').content.includes(S.introShort));
    assert.ok(byName.get('Answer voice.md').content.includes(S.introInterview));
    // persona text also appears inside structured_json → the voice source link
    // must still exist pinned; byte-level dedupe may share documents rows but
    // never hides the voice link.
    assert.ok(byName.get('Personal notes.md').content.includes(S.notes));

    // Created mode carries the factory preset identity and note sections.
    const db = new Database(dbPath, { readonly: true });
    const mode = db.prepare('SELECT * FROM modes WHERE id = ?').get(s.modeId);
    assert.equal(mode.mode_kind, 'looking-for-work');
    assert.equal(mode.preset_id, 'looking-for-work');
    assert.equal(mode.is_builtin, 1);
    const sections = db.prepare('SELECT COUNT(*) AS n FROM mode_note_sections WHERE mode_id = ?').get(s.modeId);
    assert.ok(sections.n >= 1, 'created mode must carry summary note sections');
    db.close();

    // Pending audit finalized, temp summary written, and no raw content anywhere.
    const audit = pendingAuditBesideDb(dbPath);
    assert.equal(audit?.state, 'complete');
    const fileSummary = readSummaryFile(r.summaryDir);
    assert.equal(fileSummary?.success, true);
    assertNoSentinelLeak('full-port audit', r.stdout, r.stderr, s, fileSummary, audit);
});

test('target mode resolution prefers mode_kind, then preset_id, then case-insensitive name, without duplicating the mode', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const cases = [
        { id: 'mode_kind_wins', row: { id: 'mode_kind_wins', name: 'Whatever Label', modeKind: 'looking-for-work', presetId: null } },
        { id: 'mode_preset_wins', row: { id: 'mode_preset_wins', name: 'Legacy Label', modeKind: null, presetId: 'looking-for-work' } },
        // Seeded display label uses sentence case; lookup must match case-insensitively.
        { id: 'mode_name_wins', row: { id: 'mode_name_wins', name: 'Looking for work', modeKind: null, presetId: null } },
    ];
    for (const c of cases) {
        const dir = fixtureDir();
        const dbPath = path.join(dir, 'iago.db');
        buildFixtureDb(dbPath, { premiumTables: false, seed: 'empty', existingMode: c.row });
        // Give the run exactly one non-empty source so a mode is required.
        const db = openDb(dbPath);
        db.prepare('UPDATE profile_custom_notes SET content = ? WHERE id = 1').run(S.notes);
        db.close();

        const r = runPort({ dbPath });
        assert.equal(r.status, 0, `stderr: ${r.stderr}`);
        const s = parseSummary(r.stdout);
        assert.equal(s.modeId, c.row.id, `${c.id} should be resolved, not recreated`);
        const dbro = new Database(dbPath, { readonly: true });
        const rows = dbro.prepare('SELECT id, name FROM modes').all();
        assert.equal(rows.length, 1, `${c.id} must not create a duplicate mode`);
        assert.equal(rows[0].name, 'Looking for Work', 'display name normalized after resolving');
        dbro.close();
        assertNoSentinelLeak(`resolution audit ${c.id}`, r.stdout, readSummaryFile(r.summaryDir));
    }
});

test('oversized pinned candidate links unpinned losslessly and flags pinnedBudgetExceeded', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: false, seed: 'empty' });
    const bigPersona = `${S.persona} ` + 'voice '.repeat(PINNED_DOCUMENT_MAX_CHARS); // well over per-document limit
    const db = openDb(dbPath);
    db.prepare('UPDATE profile_persona SET content = ? WHERE id = 1').run(bigPersona);
    db.prepare('UPDATE profile_custom_notes SET content = ? WHERE id = 1').run(S.notes);
    db.close();

    const r = runPort({ dbPath });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const s = parseSummary(r.stdout);
    assert.equal(s.success, true);
    assert.equal(s.pinnedBudgetExceeded, true);
    assert.equal(s.allNonEmptySourcesPreserved, true);
    const overflowNames = s.overflowPinnedAsUnpinned.map((o) => o.displayName ?? o.display_name ?? o.sourceKey ?? o.source);
    assert.ok(overflowNames.some((n) => String(n).includes('Answer voice')), `overflow should name Answer voice.md: ${JSON.stringify(s.overflowPinnedAsUnpinned)}`);
    const voiceOverflow = s.overflowPinnedAsUnpinned.find((o) => String(o.displayName ?? o.sourceKey).includes('voice'));
    assert.ok((voiceOverflow.chars ?? voiceOverflow.length) > PINNED_DOCUMENT_MAX_CHARS);

    const links = legacyLinks(dbPath);
    const voice = links.find((l) => l.display_name === 'Answer voice.md');
    const notes = links.find((l) => l.display_name === 'Personal notes.md');
    assert.ok(voice, 'Answer voice.md link must exist even when oversized');
    assert.equal(voice.pinned, 0, 'oversized voice links unpinned instead of truncation');
    assert.ok(voice.content.length > PINNED_DOCUMENT_MAX_CHARS, 'no truncation of oversized content');
    assert.ok(voice.content.includes(S.persona));
    assert.equal(notes.pinned, 1, 'notes still fit and pin');
    assertNoSentinelLeak('oversized audit', r.stdout, readSummaryFile(r.summaryDir), pendingAuditBesideDb(dbPath));
});

test('total pinned budget overflow pins in priority order (Answer voice first) and overflows the rest unpinned', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    const existingMode = { id: 'mode_budget_case', name: 'Looking for work', modeKind: 'looking-for-work' };
    // Existing user-owned pinned document consumes 30k of the 48k total budget:
    // a 24k voice candidate cannot fit (54k > 48k) but 100-char notes can.
    buildFixtureDb(dbPath, { premiumTables: false, seed: 'empty', existingMode, existingPinnedChars: 30000 });
    const db = openDb(dbPath);
    db.prepare('UPDATE profile_persona SET content = ? WHERE id = 1').run(`${S.persona} ` + 'v'.repeat(PINNED_DOCUMENT_MAX_CHARS - 200));
    db.prepare('UPDATE profile_custom_notes SET content = ? WHERE id = 1').run(S.notes);
    db.close();

    const r = runPort({ dbPath });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const s = parseSummary(r.stdout);
    assert.equal(s.success, true);
    assert.equal(s.pinnedBudgetExceeded, true);
    assert.equal(s.allNonEmptySourcesPreserved, true);

    const links = legacyLinks(dbPath);
    const voice = links.find((l) => l.display_name === 'Answer voice.md');
    const notes = links.find((l) => l.display_name === 'Personal notes.md');
    assert.equal(voice.pinned, 0, 'voice overflows the remaining total budget and links unpinned');
    assert.equal(notes.pinned, 1, 'smaller notes still fit within the remaining budget');
    assert.ok(voice.content.includes(S.persona));
    assertNoSentinelLeak('total-budget audit', r.stdout, readSummaryFile(r.summaryDir));
});

test('rerun after a partial attempt reconciles deterministic links without duplicates and re-drops legacy tables', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'full' });

    const first = runPort({ dbPath });
    assert.equal(first.status, 0, `first run stderr: ${first.stderr}`);
    const firstSummary = parseSummary(first.stdout);
    const firstLinkIds = legacyLinks(dbPath).map((l) => l.link_id).sort();
    assert.equal(firstLinkIds.length, 5);

    // Simulate an earlier partial attempt: port links exist but the legacy
    // tables came back with the same content (e.g. drop half-failed outside a
    // transaction on a previous attempt).
    const db = openDb(dbPath);
    createCoreSchema(db);
    createPremiumSchema(db);
    seedFullMaterial(db);
    db.close();
    assert.deepEqual([...remainingLegacyTables(dbPath)].sort(), [...LEGACY_TABLES].sort());

    const second = runPort({ dbPath });
    assert.equal(second.status, 0, `second run stderr: ${second.stderr}`);
    const secondSummary = parseSummary(second.stdout);
    assert.equal(secondSummary.success, true);

    const secondLinks = legacyLinks(dbPath);
    assert.equal(secondLinks.length, 5, 'rerun must not create duplicate visible links');
    assert.deepEqual(secondLinks.map((l) => l.link_id).sort(), firstLinkIds, 'deterministic link ids reconcile in place');
    const names = secondLinks.map((l) => l.display_name).sort();
    assert.deepEqual(names, ['Answer voice.md', 'Personal notes.md', 'Profile material.md', 'Resume.md', 'Target role.md']);
    assert.deepEqual(remainingLegacyTables(dbPath), []);
    assert.equal(secondSummary.modeId, firstSummary.modeId);
    assertNoSentinelLeak('rerun audit', second.stdout, readSummaryFile(second.summaryDir));
});

test('rerun after a completed run recovers from the pending audit and emits alreadyPorted/alreadyCleaned without mutating', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'full' });

    const first = runPort({ dbPath });
    assert.equal(first.status, 0, `first run stderr: ${first.stderr}`);
    const firstSummary = parseSummary(first.stdout);
    const beforeLinks = legacyLinks(dbPath).map((l) => l.link_id).sort();

    // Simulate a lost final summary (interrupted before the temp summary was
    // printed): pending audit + sibling backup remain.
    fs.rmSync(path.join(first.summaryDir, 'iago-profile-port-summary.json'), { force: true });

    const second = runPort({ dbPath });
    assert.equal(second.status, 0, `rerun stderr: ${second.stderr}`);
    const s = parseSummary(second.stdout);
    assert.equal(s.success, true);
    assert.equal(s.alreadyPorted, true);
    assert.equal(s.alreadyCleaned, true);
    assert.deepEqual([...s.droppedLegacyTables].sort(), [...LEGACY_TABLES].sort());
    assert.equal(s.modeId, firstSummary.modeId);
    assert.ok(s.backupPath, 'recovered summary carries the recorded backup path');

    // DB unchanged: same links, legacy tables still absent, no extra backup.
    assert.deepEqual(legacyLinks(dbPath).map((l) => l.link_id).sort(), beforeLinks);
    assert.deepEqual(remainingLegacyTables(dbPath), []);
    assert.equal(backupsBesideDb(dbPath).length, 1, 'rerun must not mutate just to recreate history');

    // Recovery rewrote the final temp summary for the conductor.
    const recovered = readSummaryFile(second.summaryDir);
    assert.equal(recovered?.success, true);
    assert.equal(recovered?.alreadyPorted, true);
    assertNoSentinelLeak('recovery audit', second.stdout, recovered);
});

test('an injected failure between link creation and legacy drop rolls back the whole transaction; rerun links exactly once per source', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'full' });

    const crashed = runPort({ dbPath, extraEnv: { IAGO_PORT_FAIL_AFTER_LINKS: '1' } });
    assert.notEqual(crashed.status, 0, 'injected failure must exit non-zero');

    // Transaction rolled back: no links/documents persisted, legacy tables intact.
    assert.equal(legacyLinks(dbPath).length, 0, 'rolled-back links must not persist');
    assert.deepEqual([...remainingLegacyTables(dbPath)].sort(), [...LEGACY_TABLES].sort(), 'rollback keeps legacy tables for rerun');
    const db = new Database(dbPath, { readonly: true });
    const personaRow = db.prepare('SELECT content FROM profile_persona WHERE id = 1').get();
    assert.ok(String(personaRow.content).includes(S.persona), 'legacy content intact after rollback');
    db.close();
    assert.ok(backupsBesideDb(dbPath).length >= 1, 'the backup from the crashed attempt remains');
    assert.equal(pendingAuditBesideDb(dbPath)?.state, 'pending');

    const rerun = runPort({ dbPath });
    assert.equal(rerun.status, 0, `rerun stderr: ${rerun.stderr}`);
    const links = legacyLinks(dbPath);
    assert.equal(links.length, 5, 'exactly one link per non-empty source after rerun');
    assert.deepEqual(remainingLegacyTables(dbPath), []);
    assertNoSentinelLeak('rollback audit', rerun.stdout, readSummaryFile(rerun.summaryDir));
});

// ── Guard conditions (Fresh Eyes R3-5) ───────────────────────────────────────

test('guard (i): IAGO_DB_PATH set without --fixture fails fast and never touches the DB', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const dbPath = path.join(dir, 'iago.db');
    buildFixtureDb(dbPath, { premiumTables: true, seed: 'full' });

    const summaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iago-port-summary-'));
    const r = spawnSync(process.execPath, [SCRIPT], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TMPDIR: summaryDir, IAGO_DB_PATH: dbPath },
        encoding: 'utf8',
    });
    assert.notEqual(r.status, 0, 'env alone must never select fixture mode');
    assert.match(r.stderr, /IAGO_DB_PATH|--fixture/);
    assert.ok(remainingLegacyTables(dbPath).length > 0, 'DB must be untouched');
    assert.equal(backupsBesideDb(dbPath).length, 0, 'no backup may be created on guard failure');
});

test('guard (ii): production mode on linux fails with a Windows-only error', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    if (process.platform === 'win32') return t.skip('linux-only guard check');
    const r = runPort({ fixture: false });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Windows only/i);
});

test('guard (iii): production mode fails closed when the injected process checker reports a running Iago', (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const dir = fixtureDir();
    const checker = path.join(dir, 'fake-tasklist.cjs');
    fs.writeFileSync(checker, "console.log('Iago.exe                   4242 Console                    1');\n");
    const r = runPort({
        fixture: false,
        extraEnv: { IAGO_PORT_PROCESS_CHECK_CMD: `${process.execPath} ${checker}` },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Iago(\.exe)? (is )?running/i);
    assert.doesNotMatch(r.stderr, /Windows only/i, 'the injected checker (not the platform gate) must reject this run');
});

test("guard (iv): --fixture with an IAGO_DB_PATH under /mnt/ is refused by the path guard", (t) => {
    if (!sqliteAvailable) return t.skip('better-sqlite3 needs the Electron-ABI runner');
    const r = runPort({ dbPath: '/mnt/c/Users/dan/AppData/Roaming/Iago/iago.db' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /\/mnt\/|UNC|9P|share/i);
});
