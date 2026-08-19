#!/usr/bin/env node
/**
 * One-time local port of Dan's existing legacy profile materials into mode
 * documents (docs/plans/2026-07-04-modes-profile-unification.md, Task 9).
 *
 * TEMPORARY tooling — deleted after the successful local port. Never import
 * this from product code.
 *
 * Runs standalone under the Electron Node runtime:
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron scripts/one-time-port-profile-to-mode.mjs [--fixture]
 *
 * It deliberately does NOT use electron.app or DatabaseManager.getInstance():
 * it opens the selected SQLite file directly with better-sqlite3 and loads the
 * shared document schema helper + pin budgets from the compiled build output
 * (dist-electron), never from the .ts sources.
 *
 * Modes (fail fast):
 *   fixture    — IAGO_DB_PATH set AND --fixture flag present (temp DBs only)
 *   production — neither set (Windows only, refuses while Iago.exe runs)
 *   IAGO_DB_PATH without --fixture (or vice versa) fails fast: an environment
 *   variable alone must never select the mode (Fresh Eyes R3-5).
 *
 * stdout carries exactly one line: the final sanitized JSON summary. All
 * diagnostics go to stderr. No raw profile/resume/JD/notes/persona/company
 * content is ever printed or written to an audit artifact.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const LEGACY_TABLES = [
    'user_profile',
    'resume_nodes',
    'profile_custom_notes',
    'profile_persona',
    'knowledge_documents',
    'company_dossiers',
    'negotiation_scripts',
    'knowledge_nodes',
];

const PROFILE_TABLES = ['user_profile', 'resume_nodes', 'profile_custom_notes', 'profile_persona'];

const TARGET_MODE_KIND = 'looking-for-work';
const TARGET_MODE_PRESET_ID = 'looking-for-work';
const TARGET_MODE_NAME_QUERY = 'looking for work';
const TARGET_MODE_DISPLAY_NAME = 'Looking for Work';
const TARGET_MODE_STABLE_ID = 'mode_builtin_looking_for_work';

const LINK_PREFIX = 'mdoc_legacy_profile_port_';
const DOC_PREFIX = 'doc_legacy_profile_port_';
const LEGACY_SOURCE_KIND = 'legacy-profile-port';

function log(message) {
    console.error(`[profile-port] ${message}`);
}

function fail(message) {
    console.error(`[profile-port] ERROR: ${message}`);
    process.exit(1);
}

// ── Compiled helpers (loaded after guards; require npm run build:electron) ──

function loadCompiled(relPath) {
    const abs = path.join(REPO_ROOT, 'dist-electron', relPath);
    if (!fs.existsSync(abs)) {
        fail(`compiled build output missing: ${abs} — run npm run build:electron first`);
    }
    try {
        return require(abs);
    } catch (err) {
        fail(`failed to load compiled module ${relPath}: ${err?.message ?? err}`);
    }
}

// ── Mode selection + guards ──────────────────────────────────────────────────

function selectMode() {
    const envDbPath = String(process.env.IAGO_DB_PATH ?? '').trim() || null;
    const fixtureFlag = process.argv.slice(2).includes('--fixture');
    if (envDbPath && !fixtureFlag) {
        fail('IAGO_DB_PATH is set but --fixture was not passed — refusing to run: an environment variable alone must never select the port mode');
    }
    if (!envDbPath && fixtureFlag) {
        fail('--fixture was passed but IAGO_DB_PATH is not set — fixture mode requires BOTH');
    }
    return { fixtureMode: Boolean(envDbPath && fixtureFlag), envDbPath };
}

function resolveDbPath(fixtureMode, envDbPath) {
    const candidates = [
        fixtureMode ? envDbPath : null,
        !fixtureMode && process.platform === 'win32'
            ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Iago', 'iago.db')
            : null,
    ].filter(Boolean);
    return candidates[0] ?? null;
}

/** Guard (b): path refusals apply in BOTH modes. */
function assertSafeDbPath(rawPath) {
    const resolved = path.resolve(rawPath);
    const underMount = /^\/(mnt|media)(\/|$)/.test(resolved);
    const uncShare = /^\\\\/.test(rawPath) || /^\/\//.test(rawPath);
    if (underMount || uncShare) {
        fail(`refusing database path "${rawPath}": paths under /mnt/, /media/, or UNC/9P shares are never opened — the live DB must not cross the WSL↔Windows boundary`);
    }
    return resolved;
}

/** Guard (c): fail closed if any Iago process is running. Checker injectable
 * for fixtures via IAGO_PORT_PROCESS_CHECK_CMD; default Windows tasklist. */
function assertNoIagoRunning(injectedCmd) {
    const cmd = injectedCmd || 'tasklist /FI "IMAGENAME eq Iago.exe"';
    let output;
    try {
        output = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
        fail(`could not verify that Iago is not running (${err?.message ?? err}) — refusing to run while process state is unknown`);
    }
    if (/iago\.exe/i.test(output ?? '')) {
        fail('Iago.exe is running; quit Iago completely (tray → Quit) and re-run the port');
    }
}

// ── SQLite introspection helpers ─────────────────────────────────────────────

function tableNames(db) {
    return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
}

function columnInfo(db, table) {
    try {
        return db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all();
    } catch {
        return [];
    }
}

function columnNames(db, table) {
    return new Set(columnInfo(db, table).map((c) => c.name));
}

function textColumnNames(db, table) {
    return columnInfo(db, table)
        .filter((c) => {
            const t = String(c.type ?? '').toUpperCase();
            return t === '' || t.includes('CHAR') || t.includes('TEXT') || t.includes('CLOB');
        })
        .map((c) => c.name);
}

/** row count + summed trimmed content lengths over text columns (counts/lengths only). */
function auditCounts(db, table) {
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)}`).get().n;
    let chars = 0;
    for (const col of textColumnNames(db, table)) {
        const row = db
            .prepare(`SELECT COALESCE(SUM(LENGTH(TRIM(${JSON.stringify(col)}))), 0) AS chars FROM ${JSON.stringify(table)} WHERE TRIM(COALESCE(${JSON.stringify(col)}, '')) <> ''`)
            .get();
        chars += Number(row.chars) || 0;
    }
    return { rows, chars };
}

// ── Inventory (in-memory; never printed raw) ─────────────────────────────────

function latestUserProfileRow(db, present) {
    if (!present.has('user_profile')) return null;
    const cols = columnNames(db, 'user_profile');
    const wanted = ['structured_json', 'compact_persona', 'intro_short', 'intro_interview'].filter((c) => cols.has(c));
    if (wanted.length === 0) return null;
    return db
        .prepare(`SELECT ${wanted.map((c) => JSON.stringify(c)).join(', ')} FROM user_profile ORDER BY id DESC LIMIT 1`)
        .get() ?? null;
}

function trimmed(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function latestKnowledgeDocument(db, docType) {
    const cols = columnNames(db, 'knowledge_documents');
    if (!cols.has('raw_text') || !cols.has('doc_type')) return null;
    const select = ['raw_text', 'structured_json', 'title'].filter((c) => cols.has(c));
    const rows = db
        .prepare(`SELECT ${select.map((c) => JSON.stringify(c)).join(', ')} FROM knowledge_documents WHERE doc_type = ? AND TRIM(COALESCE(raw_text, '')) <> '' ORDER BY rowid DESC`)
        .all(docType);
    return rows[0] ?? null;
}

function knowledgeDocumentCounts(db, present) {
    if (!present.has('knowledge_documents') || !columnNames(db, 'knowledge_documents').has('doc_type')) return {};
    const out = {};
    for (const row of db.prepare('SELECT doc_type AS t, COUNT(*) AS n FROM knowledge_documents GROUP BY doc_type').all()) {
        out[String(row.t)] = Number(row.n) || 0;
    }
    return out;
}

function nonEmptyResumeNodeRows(db, present) {
    if (!present.has('resume_nodes')) return [];
    const cols = columnNames(db, 'resume_nodes');
    if (!cols.has('text_content')) return [];
    const select = ['category', 'title', 'organization', 'start_date', 'end_date', 'text_content'].filter((c) => cols.has(c));
    return db
        .prepare(`SELECT ${select.map((c) => JSON.stringify(c)).join(', ')} FROM resume_nodes WHERE TRIM(COALESCE(text_content, '')) <> '' ORDER BY rowid ASC`)
        .all();
}

function nonEmptyNoteCells(db, table, present) {
    if (!present.has(table)) return [];
    const cols = columnNames(db, table);
    if (!cols.has('content')) return [];
    return db
        .prepare(`SELECT content FROM ${JSON.stringify(table)} WHERE TRIM(COALESCE(content, '')) <> '' ORDER BY id ASC`)
        .all()
        .map((r) => trimmed(r.content))
        .filter(Boolean);
}

const DOSSIER_TARGET_ROLE_COLUMNS = ['target_role_text', 'target_role', 'job_description_text', 'jd_text', 'user_target_role', 'user_supplied_role'];

function dossierTargetRoleTexts(db, present) {
    if (!present.has('company_dossiers')) return [];
    const cols = columnNames(db, 'company_dossiers');
    const col = DOSSIER_TARGET_ROLE_COLUMNS.find((c) => cols.has(c));
    if (!col) return [];
    return db
        .prepare(`SELECT ${JSON.stringify(col)} AS v FROM company_dossiers WHERE TRIM(COALESCE(${JSON.stringify(col)}, '')) <> '' ORDER BY rowid ASC`)
        .all()
        .map((r) => trimmed(r.v))
        .filter(Boolean);
}

// ── Content rendering (deterministic) ────────────────────────────────────────

function renderStructuredJson(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        return trimmed(text);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return JSON.stringify(parsed, null, 2);
    }
    const preferred = ['identity', 'experience', 'projects', 'education', 'skills', 'achievements'];
    const keys = [
        ...preferred.filter((k) => Object.prototype.hasOwnProperty.call(parsed, k)),
        ...Object.keys(parsed).filter((k) => !preferred.includes(k)).sort(),
    ];
    return keys
        .map((k) => {
            const v = parsed[k];
            return `## ${k}\n\n${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`;
        })
        .join('\n\n');
}

function renderStructuredSummaryBlock(text) {
    const body = renderStructuredJson(text);
    return body ? `\n\n## Structured summary\n\n${body}` : '';
}

function renderProfileMaterial(userRow) {
    const structured = trimmed(userRow?.structured_json);
    const introCols = [
        ['compact_persona', 'Compact persona'],
        ['intro_short', 'Short intro'],
        ['intro_interview', 'Interview intro'],
    ];
    const introSections = introCols
        .map(([col, label]) => ({ label, text: trimmed(userRow?.[col]) }))
        .filter((s) => s.text);
    if (!structured && introSections.length === 0) return '';
    let out = '# Profile material';
    if (structured) out += `\n\n${renderStructuredJson(structured)}`;
    if (introSections.length > 0) {
        out += '\n\n# Intro material';
        for (const s of introSections) out += `\n\n## ${s.label}\n\n${s.text}`;
    }
    return out;
}

function renderAnswerVoice(personaCells, userRow) {
    const sections = [];
    const persona = personaCells.filter(Boolean).join('\n\n');
    if (persona) sections.push(['Persona', persona]);
    for (const [col, label] of [['compact_persona', 'Compact persona'], ['intro_short', 'Short intro'], ['intro_interview', 'Interview intro']]) {
        const text = trimmed(userRow?.[col]);
        if (text) sections.push([label, text]);
    }
    if (sections.length === 0) return '';
    return '# Answer voice\n\n' + sections.map(([label, text]) => `## ${label}\n\n${text}`).join('\n\n');
}

function renderPersonalNotes(noteCells) {
    const body = noteCells.filter(Boolean).join('\n\n');
    return body ? `# Personal notes\n\n${body}` : '';
}

function renderResumeNodes(rows) {
    return rows
        .map((row) => {
            const lines = [];
            lines.push(`## ${trimmed(row.title) || trimmed(row.category) || 'Entry'}`);
            const org = trimmed(row.organization);
            if (org) lines.push(`Organization: ${org}`);
            const start = trimmed(row.start_date);
            const end = trimmed(row.end_date);
            if (start || end) lines.push(`${start || '?'} - ${end || '?'}`);
            lines.push(trimmed(row.text_content));
            return lines.join('\n');
        })
        .join('\n\n');
}

function renderResume(resumeDoc, nodeRows) {
    const parts = [];
    if (resumeDoc) {
        let text = trimmed(resumeDoc.raw_text);
        const structured = trimmed(resumeDoc.structured_json);
        if (structured) text += renderStructuredSummaryBlock(structured);
        if (text) parts.push(text);
    }
    const nodes = renderResumeNodes(nodeRows);
    if (nodes) parts.push(nodes);
    return parts.join('\n\n---\n\n');
}

function renderTargetRole(jdDoc, dossierTargets) {
    const parts = [];
    if (jdDoc) {
        let text = trimmed(jdDoc.raw_text);
        const structured = trimmed(jdDoc.structured_json);
        if (structured) text += renderStructuredSummaryBlock(structured);
        if (text) parts.push(text);
    }
    for (const t of dossierTargets) parts.push(t);
    return parts.join('\n\n---\n\n');
}

// ── Mode resolution / creation ───────────────────────────────────────────────

function resolveMode(db) {
    const cols = columnNames(db, 'modes');
    if (cols.has('mode_kind')) {
        const row = db.prepare('SELECT id, name, mode_kind, preset_id FROM modes WHERE mode_kind = ? LIMIT 1').get(TARGET_MODE_KIND);
        if (row) return row;
    }
    if (cols.has('preset_id')) {
        const row = db.prepare('SELECT id, name, mode_kind, preset_id FROM modes WHERE preset_id = ? LIMIT 1').get(TARGET_MODE_PRESET_ID);
        if (row) return row;
    }
    return db.prepare('SELECT id, name, mode_kind, preset_id FROM modes WHERE LOWER(TRIM(name)) = ? LIMIT 1').get(TARGET_MODE_NAME_QUERY) ?? null;
}

function createLookingForWorkMode(db, preset) {
    const cols = columnNames(db, 'modes');
    const values = {
        id: TARGET_MODE_STABLE_ID,
        name: TARGET_MODE_DISPLAY_NAME,
        template_type: preset.templateType ?? TARGET_MODE_KIND,
        custom_context: '',
        is_active: 0,
        settings_json: JSON.stringify(preset.settings ?? {}),
        preset_id: TARGET_MODE_PRESET_ID,
        preset_version: preset.version ?? 1,
        is_builtin: 1,
        mode_kind: TARGET_MODE_KIND,
        description: preset.description ?? '',
        icon: preset.icon ?? '',
        user_prompt: preset.settings?.userPrompt ?? '',
        updated_at: new Date().toISOString().replace('T', ' ').slice(0, 19),
        settings_revision: 0,
    };
    const presentCols = Object.keys(values).filter((c) => cols.has(c));
    db.prepare(
        `INSERT INTO modes (${presentCols.map((c) => JSON.stringify(c)).join(', ')}) VALUES (${presentCols.map(() => '?').join(', ')})`
    ).run(...presentCols.map((c) => values[c]));

    const sectionCols = columnNames(db, 'mode_note_sections');
    const sections = Array.isArray(preset.settings?.summarySections) ? preset.settings.summarySections : [];
    sections.forEach((section, i) => {
        const row = {
            id: `ns_${TARGET_MODE_STABLE_ID}_${i}`,
            mode_id: TARGET_MODE_STABLE_ID,
            title: String(section.title ?? ''),
            description: String(section.description ?? ''),
            sort_order: i,
            compiled_prompt: '',
        };
        const use = Object.keys(row).filter((c) => sectionCols.has(c));
        db.prepare(
            `INSERT OR IGNORE INTO mode_note_sections (${use.map((c) => JSON.stringify(c)).join(', ')}) VALUES (${use.map(() => '?').join(', ')})`
        ).run(...use.map((c) => row[c]));
    });
    return TARGET_MODE_STABLE_ID;
}

// ── Documents / links ────────────────────────────────────────────────────────

function ensureDocument(db, { content, hash, displayName }) {
    const existing = db.prepare('SELECT id, content FROM documents WHERE content_hash = ?').get(hash);
    if (existing) {
        if (String(existing.content ?? '') !== content) {
            throw new Error(`document_hash_collision: content_hash ${hash} already belongs to different bytes (document ${existing.id})`);
        }
        return existing.id;
    }
    const id = `${DOC_PREFIX}${hash}`;
    db.prepare(
        `INSERT INTO documents (id, content_hash, content, byte_size, source_kind, original_name, mime_type) VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(id, hash, content, Buffer.byteLength(content, 'utf8'), LEGACY_SOURCE_KIND, displayName, 'text/markdown');
    return id;
}

function nextSortOrderBase(db, modeId) {
    return Number(db.prepare('SELECT COALESCE(MAX(sort_order) + 1, 0) AS n FROM mode_documents WHERE mode_id = ?').get(modeId).n) || 0;
}

function legacyLinkPattern(sourceKey) {
    // LIKE-escaped deterministic prefix for one source key (ESCAPE '\').
    const raw = `${LINK_PREFIX}${sourceKey}_`;
    return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_') + '%';
}

function upsertLegacyLink(db, { modeId, sourceKey, content, hash, displayName, pinned, sortOrder }) {
    const documentId = ensureDocument(db, { content, hash, displayName });
    const linkId = `${LINK_PREFIX}${sourceKey}_${hash.slice(0, 12)}`;
    // Same source whose bytes changed across runs: replace the stale link id.
    db.prepare(`DELETE FROM mode_documents WHERE mode_id = ? AND id LIKE ? ESCAPE '\\' AND id <> ?`).run(modeId, legacyLinkPattern(sourceKey), linkId);
    const existing = db.prepare('SELECT id, display_name, pinned, sort_order FROM mode_documents WHERE id = ?').get(linkId);
    if (existing) {
        db.prepare('UPDATE mode_documents SET display_name = ?, pinned = ? WHERE id = ?').run(displayName, pinned ? 1 : 0, linkId);
        return { linkId, documentId, updated: true };
    }
    db.prepare(
        'INSERT INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(linkId, modeId, documentId, displayName, pinned ? 1 : 0, sortOrder);
    return { linkId, documentId, updated: false };
}

function existingPinnedCharsOutsideLegacyPort(db, modeId) {
    const row = db
        .prepare(
            `SELECT COALESCE(SUM(LENGTH(d.content)), 0) AS chars
             FROM mode_documents md JOIN documents d ON d.id = md.document_id
             WHERE md.mode_id = ? AND md.pinned = 1 AND md.id NOT LIKE ? ESCAPE '\\'`
        )
        .get(modeId, 'mdoc\\_legacy\\_profile\\_port\\_%');
    return Number(row.chars) || 0;
}

// ── Audit file helpers (sanitized: counts, lengths, hashes, paths only) ──────

function writeJson(filePath, data) {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function pendingAuditPaths(dbPath) {
    return [`${dbPath}.profile-port-audit.pending.json`, path.join(os.tmpdir(), 'iago-profile-port-summary.pending.json')];
}

function finalSummaryPath() {
    return path.join(os.tmpdir(), 'iago-profile-port-summary.json');
}

function backupsBesideDb(dbPath) {
    const dir = path.dirname(dbPath);
    const base = path.basename(dbPath);
    try {
        return fs
            .readdirSync(dir)
            .filter((f) => f.startsWith(`${base}.before-modes-profile-unification.`) && f.endsWith('.bak'))
            .sort()
            .map((f) => path.join(dir, f));
    } catch {
        return [];
    }
}

// ── Main flow ────────────────────────────────────────────────────────────────

async function main() {
    const startedAt = new Date().toISOString();

    // 1. Mode selection: exact fixture/production combos only (fail fast).
    const { fixtureMode, envDbPath } = selectMode();

    // 2. Production guards run BEFORE any path resolution, so the platform
    // gate and the (injectable) process check produce the load-bearing errors.
    if (!fixtureMode) {
        const injectedChecker = String(process.env.IAGO_PORT_PROCESS_CHECK_CMD ?? '').trim() || null;
        // Guard (a): the production port runs on win32 only. An injected process
        // checker simulates the production environment for guard fixtures.
        if (!injectedChecker && process.platform !== 'win32') {
            fail('the production port runs on Windows only (fixture runs use --fixture with IAGO_DB_PATH against temp DBs)');
        }
        assertNoIagoRunning(injectedChecker);
    }

    // 3. Path resolution + guard (b): refusals apply in BOTH modes.
    const rawDbPath = resolveDbPath(fixtureMode, envDbPath);
    if (!rawDbPath) fail('no candidate database path resolved');
    const dbPath = assertSafeDbPath(rawDbPath);

    // 2. Compiled helpers — required only now that guards passed.
    const { ensureModeDocumentSchema } = loadCompiled('electron/services/modes/ModeDocumentSchema.js');
    const { PINNED_DOCUMENT_MAX_CHARS, PINNED_DOCUMENT_TOTAL_MAX_CHARS, sha256Text } = loadCompiled(
        'electron/services/modes/ModeDocumentTypes.js'
    );
    const { FACTORY_MODE_PRESETS } = loadCompiled('electron/services/modes/factoryModePresets.js');
    const lookingPreset = (FACTORY_MODE_PRESETS ?? []).find((p) => p.id === TARGET_MODE_PRESET_ID);
    if (!lookingPreset) fail('compiled factory presets do not include looking-for-work');

    if (!fs.existsSync(dbPath)) fail(`selected database does not exist: ${dbPath}`);
    log(`mode=${fixtureMode ? 'fixture' : 'production'} db=${dbPath}`);

    let Database;
    try {
        Database = require('better-sqlite3');
    } catch (err) {
        fail(`better-sqlite3 failed to load under this runtime: ${err?.message ?? err}`);
    }
    const db = new Database(dbPath);
    db.pragma('busy_timeout = 5000');

    const present = new Set([...tableNames(db)].filter((t) => LEGACY_TABLES.includes(t)));
    const presentLegacy = LEGACY_TABLES.filter((t) => present.has(t));

    // ── Recovery: completed prior run (legacy tables absent) ────────────────
    if (presentLegacy.length === 0) {
        const pending = pendingAuditPaths(dbPath).map(readJson).find(Boolean) ?? null;
        const backups = backupsBesideDb(dbPath);
        const tables = tableNames(db);
        let links = [];
        let mode = null;
        if (tables.has('mode_documents') && tables.has('documents') && tables.has('modes')) {
            links = db
                .prepare(
                    `SELECT md.id AS link_id, md.mode_id, md.display_name, md.pinned
                     FROM mode_documents md JOIN documents d ON d.id = md.document_id
                     WHERE d.source_kind = ? ORDER BY md.sort_order ASC, md.id ASC`
                )
                .all(LEGACY_SOURCE_KIND);
            mode = resolveMode(db);
        }
        const verifiable = (links.length > 0 || Boolean(pending)) && (backups.length > 0 || Boolean(pending));
        if (!verifiable) {
            db.close();
            fail(`nothing to inspect: no legacy profile/company/knowledge tables and no verifiable completed-prior-run state (links=${links.length}, backups=${backups.length}, pendingAudit=${Boolean(pending)})`);
        }
        // Verify planned deterministic links (when a pending audit recorded them).
        let allPreserved = links.length > 0;
        if (pending?.plannedSources?.length) {
            allPreserved = pending.plannedSources.every((src) => links.some((l) => l.link_id === src.linkId));
        }
        const resolvedModeId = mode?.id ?? pending?.modeId ?? links[0]?.mode_id ?? null;
        const resolvedModeName = mode?.name ?? pending?.modeName ?? null;
        const summary = {
            success: true,
            state: 'complete',
            mode: fixtureMode ? 'fixture' : 'production',
            dbPath,
            backupPath: pending?.backupPath ?? backups[0] ?? null,
            modeId: resolvedModeId,
            modeName: resolvedModeName,
            modeKind: mode || pending?.modeId ? TARGET_MODE_KIND : null,
            documentsLinked: links.length,
            pinnedDocuments: links.filter((l) => l.pinned === 1).length,
            unpinnedDocuments: links.filter((l) => l.pinned !== 1).length,
            nothingToPort: links.length === 0 && Boolean(pending?.nothingToPort),
            alreadyPorted: links.length > 0,
            alreadyCleaned: true,
            sourceCounts: pending?.sourceCounts ?? {},
            userProfileColumnLengths: pending?.inventory?.userProfileColumnLengths ?? {},
            knowledgeDocumentCounts: pending?.inventory?.knowledgeDocumentCounts ?? {},
            companyDossierCounts: pending?.inventory?.companyDossierCounts ?? { rows: 0, chars: 0 },
            negotiationScriptCounts: pending?.inventory?.negotiationScriptCounts ?? { rows: 0, chars: 0 },
            knowledgeNodeCounts: pending?.inventory?.knowledgeNodeCounts ?? { rows: 0, chars: 0 },
            resumeNodeCounts: pending?.inventory?.resumeNodeCounts ?? { rows: 0, chars: 0 },
            droppedLegacyTables: [...LEGACY_TABLES],
            allNonEmptySourcesPreserved: allPreserved,
            pinnedBudgetExceeded: Boolean(pending?.pinnedBudgetExceeded),
            overflowPinnedAsUnpinned: pending?.overflowPinnedAsUnpinned ?? [],
            startedAt,
            completedAt: new Date().toISOString(),
        };
        db.close();
        writeJson(finalSummaryPath(), summary);
        for (const p of pendingAuditPaths(dbPath)) if (fs.existsSync(p)) writeJson(p, { ...summary, state: 'complete' });
        console.log(JSON.stringify(summary));
        return;
    }

    // ── Inventory (counts/lengths; port content stays in memory) ────────────
    const userRow = latestUserProfileRow(db, present);
    const userProfileColumnLengths = {
        structured_json: trimmed(userRow?.structured_json).length,
        compact_persona: trimmed(userRow?.compact_persona).length,
        intro_short: trimmed(userRow?.intro_short).length,
        intro_interview: trimmed(userRow?.intro_interview).length,
    };
    const resumeDoc = present.has('knowledge_documents') ? latestKnowledgeDocument(db, 'resume') : null;
    const jdDoc = present.has('knowledge_documents') ? latestKnowledgeDocument(db, 'jd') : null;
    const resumeNodeRows = nonEmptyResumeNodeRows(db, present);
    const noteCells = nonEmptyNoteCells(db, 'profile_custom_notes', present);
    const personaCells = nonEmptyNoteCells(db, 'profile_persona', present);
    const dossierTargets = dossierTargetRoleTexts(db, present);

    const inventory = {
        userProfileColumnLengths,
        knowledgeDocumentCounts: knowledgeDocumentCounts(db, present),
        companyDossierCounts: present.has('company_dossiers') ? auditCounts(db, 'company_dossiers') : { rows: 0, chars: 0 },
        negotiationScriptCounts: present.has('negotiation_scripts') ? auditCounts(db, 'negotiation_scripts') : { rows: 0, chars: 0 },
        knowledgeNodeCounts: present.has('knowledge_nodes') ? auditCounts(db, 'knowledge_nodes') : { rows: 0, chars: 0 },
        resumeNodeCounts: present.has('resume_nodes') ? (() => {
            const total = auditCounts(db, 'resume_nodes');
            return { rows: total.rows, chars: total.chars, nonEmptyTextRows: resumeNodeRows.length };
        })() : { rows: 0, chars: 0, nonEmptyTextRows: 0 },
    };

    // ── Source candidates (display order is fixed for deterministic sort_order) ──
    const candidates = [];
    const pushCandidate = (sourceKey, displayName, content, desiredPinned) => {
        if (content && content.trim().length > 0) candidates.push({ sourceKey, displayName, content, desiredPinned });
    };
    pushCandidate('resume', 'Resume.md', renderResume(resumeDoc, resumeNodeRows), false);
    pushCandidate('target-role', 'Target role.md', renderTargetRole(jdDoc, dossierTargets), false);
    pushCandidate('profile-material', 'Profile material.md', renderProfileMaterial(userRow), false);
    pushCandidate('personal-notes', 'Personal notes.md', renderPersonalNotes(noteCells), true);
    pushCandidate('answer-voice', 'Answer voice.md', renderAnswerVoice(personaCells, userRow), true);

    const nothingToPort = candidates.length === 0;

    // ── Pin budget plan (never truncate; overflow links unpinned) ────────────
    const overflowPinnedAsUnpinned = [];
    let modeRow = null;
    let modeId = null;
    if (!nothingToPort) {
        const tablesBefore = tableNames(db);
        if (tablesBefore.has('modes')) modeRow = resolveMode(db);
        modeId = modeRow?.id ?? TARGET_MODE_STABLE_ID;
        // documents tables may not exist yet in a fresh-profile DB; baseline 0.
        let running = tablesBefore.has('mode_documents') && tablesBefore.has('documents')
            ? existingPinnedCharsOutsideLegacyPort(db, modeId)
            : 0;
        const priority = ['answer-voice', 'personal-notes'];
        const ordered = [...candidates].sort((a, b) => {
            const rank = (c) => (priority.includes(c.sourceKey) ? priority.indexOf(c.sourceKey) : priority.length + priority.length + candidates.indexOf(c));
            return rank(a) - rank(b);
        });
        for (const c of ordered) {
            c.hash = sha256Text(c.content);
            if (!c.desiredPinned) {
                c.pinned = false;
                continue;
            }
            if (c.content.length > PINNED_DOCUMENT_MAX_CHARS) {
                c.pinned = false;
                overflowPinnedAsUnpinned.push({ sourceKey: c.sourceKey, displayName: c.displayName, chars: c.content.length, reason: 'per-document-limit' });
            } else if (running + c.content.length > PINNED_DOCUMENT_TOTAL_MAX_CHARS) {
                c.pinned = false;
                overflowPinnedAsUnpinned.push({ sourceKey: c.sourceKey, displayName: c.displayName, chars: c.content.length, reason: 'total-budget' });
            } else {
                c.pinned = true;
                running += c.content.length;
            }
        }
    }
    for (const c of candidates) c.hash = c.hash ?? sha256Text(c.content);
    const pinnedBudgetExceeded = overflowPinnedAsUnpinned.length > 0;

    // ── 4. Backup (online backup API, includes WAL) before ANY mutation ─────
    const backupPath = `${dbPath}.before-modes-profile-unification.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    try {
        await db.backup(backupPath);
    } catch (err) {
        db.close();
        fail(`backup failed — refusing to mutate ${dbPath}: ${err?.message ?? err}`);
    }
    log(`backup written: ${backupPath}`);

    // ── 4a. Sanitized pending audit beside the DB and in the temp dir ───────
    const plannedSources = candidates.map((c, i) => ({
        sourceKey: c.sourceKey,
        displayName: c.displayName,
        chars: c.content.length,
        contentHash: c.hash,
        desiredPinned: c.desiredPinned,
        pinned: Boolean(c.pinned),
        linkId: `${LINK_PREFIX}${c.sourceKey}_${c.hash.slice(0, 12)}`,
        sortOrder: i,
    }));
    const pendingAudit = {
        state: 'pending',
        mode: fixtureMode ? 'fixture' : 'production',
        dbPath,
        backupPath,
        modeId,
        modeName: modeRow ? TARGET_MODE_DISPLAY_NAME : (nothingToPort ? null : TARGET_MODE_DISPLAY_NAME),
        modeKind: modeId ? TARGET_MODE_KIND : null,
        nothingToPort,
        inventory,
        plannedSources,
        pinnedBudgetExceeded,
        overflowPinnedAsUnpinned,
        startedAt,
    };
    for (const p of pendingAuditPaths(dbPath)) writeJson(p, pendingAudit);

    // ── 5-16. ONE transaction: schema + mode + links + preservation check + drops ──
    const sourceCounts = {};
    const droppedLegacyTables = [...presentLegacy];
    let allNonEmptySourcesPreserved = false;
    let documentsLinked = 0;
    let pinnedDocuments = 0;
    let unpinnedDocuments = 0;

    const tx = db.transaction(() => {
        if (!nothingToPort) {
            ensureModeDocumentSchema(db);
            if (modeRow) {
                db.prepare('UPDATE modes SET name = ? WHERE id = ? AND name <> ?').run(TARGET_MODE_DISPLAY_NAME, modeRow.id, TARGET_MODE_DISPLAY_NAME);
                modeId = modeRow.id;
            } else {
                const byId = db.prepare('SELECT id FROM modes WHERE id = ?').get(TARGET_MODE_STABLE_ID);
                modeId = byId ? TARGET_MODE_STABLE_ID : createLookingForWorkMode(db, lookingPreset);
            }
            const sortBase = nextSortOrderBase(db, modeId);
            candidates.forEach((c, i) => {
                upsertLegacyLink(db, {
                    modeId,
                    sourceKey: c.sourceKey,
                    content: c.content,
                    hash: c.hash,
                    displayName: c.displayName,
                    pinned: Boolean(c.pinned),
                    sortOrder: sortBase + i,
                });
                sourceCounts[c.sourceKey] = { displayName: c.displayName, chars: c.content.length, pinned: Boolean(c.pinned), contentHash: c.hash };
            });
            // Preservation check: exactly one legacy-port link per non-empty source key.
            for (const c of candidates) {
                const row = db
                    .prepare(`SELECT COUNT(*) AS n FROM mode_documents WHERE mode_id = ? AND id LIKE ? ESCAPE '\\'`)
                    .get(modeId, legacyLinkPattern(c.sourceKey));
                const linkRow = db.prepare('SELECT pinned FROM mode_documents WHERE id = ?').get(`${LINK_PREFIX}${c.sourceKey}_${c.hash.slice(0, 12)}`);
                if ((Number(row.n) || 0) !== 1 || !linkRow || (linkRow.pinned === 1) !== Boolean(c.pinned)) {
                    throw new Error(`preservation check failed for source ${c.sourceKey}`);
                }
            }
            allNonEmptySourcesPreserved = true;
            // Test-only crash injection (fixture mode only): prove the link/drop
            // transaction really rolls back together. Disabled in production.
            if (fixtureMode && process.env.IAGO_PORT_FAIL_AFTER_LINKS === '1') {
                throw new Error('injected failure after link creation (before legacy drop)');
            }
        }
        for (const table of droppedLegacyTables) {
            db.exec(`DROP TABLE IF EXISTS ${JSON.stringify(table)}`);
        }
    });
    try {
        tx();
    } catch (err) {
        db.close();
        fail(`transaction rolled back; database unchanged, backup preserved at ${backupPath}: ${err?.message ?? err}`);
    }

    documentsLinked = candidates.length;
    pinnedDocuments = candidates.filter((c) => c.pinned).length;
    unpinnedDocuments = documentsLinked - pinnedDocuments;

    // ── 17. Final audit + single-line JSON summary on stdout ────────────────
    const finalModeRow = modeId ? db.prepare('SELECT id, name, mode_kind FROM modes WHERE id = ?').get(modeId) : null;
    const summary = {
        success: true,
        state: 'complete',
        mode: fixtureMode ? 'fixture' : 'production',
        dbPath,
        backupPath,
        modeId: finalModeRow?.id ?? null,
        modeName: finalModeRow?.name ?? null,
        modeKind: finalModeRow?.mode_kind ?? (modeId ? TARGET_MODE_KIND : null),
        documentsLinked,
        pinnedDocuments,
        unpinnedDocuments,
        nothingToPort,
        alreadyPorted: false,
        alreadyCleaned: false,
        sourceCounts,
        userProfileColumnLengths,
        knowledgeDocumentCounts: inventory.knowledgeDocumentCounts,
        companyDossierCounts: inventory.companyDossierCounts,
        negotiationScriptCounts: inventory.negotiationScriptCounts,
        knowledgeNodeCounts: inventory.knowledgeNodeCounts,
        resumeNodeCounts: inventory.resumeNodeCounts,
        droppedLegacyTables,
        allNonEmptySourcesPreserved,
        pinnedBudgetExceeded,
        overflowPinnedAsUnpinned,
        startedAt,
        completedAt: new Date().toISOString(),
    };
    db.close();
    writeJson(finalSummaryPath(), summary);
    for (const p of pendingAuditPaths(dbPath)) writeJson(p, { ...summary, state: 'complete' });
    console.log(JSON.stringify(summary));
}

main().catch((err) => {
    fail(`unexpected failure: ${err?.stack ?? err}`);
});
