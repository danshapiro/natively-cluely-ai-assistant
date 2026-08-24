
import Database from 'better-sqlite3';
import path from 'path';
import crypto from 'crypto';
import { app } from 'electron';
import fs from 'fs';
import * as sqliteVec from 'sqlite-vec';
import { buildLegacySpaceCaseSql } from '../rag/embeddingSpace';
import { ensureModeDocumentSchema } from '../services/modes/ModeDocumentSchema';
import { ModeDocumentRepository } from '../services/modes/ModeDocumentRepository';
import { ModeDocumentStore } from '../services/modes/ModeDocumentStore';
import { opsLog, opsErrorClass } from '../services/telemetry/opsLog';
import type { ActionItem, DecisionItem, FollowUpDraft, MeetingSummaryGenerationMeta, MeetingSummaryModeMeta, MeetingSummarySectionV3, NoteBlock, PersonMention, QuestionItem, RiskItem, SourceQualityMeta, SpeakerLabelMap, SummaryStatus, TimelineItem } from '../services/meeting/types';

// =====================================================================
// BEGIN legacy mode prompt migration region (v20 → v21)
// The helpers below form the ONLY production-code region allowed to mention
// the legacy persisted prompt fields (the old camelCase settings key and the
// old snake_case modes column): they read them exactly once as migration
// input, port values into `modes.user_prompt` + `settings_json.userPrompt`,
// and retire the removed negotiation mode kind. No runtime code outside the
// migration chain may read these helpers.
// =====================================================================

function legacyHasOwn(obj: any, key: string): boolean {
    return Boolean(obj) && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

function parseLegacyModeSettingsJson(raw: unknown): Record<string, any> {
    if (typeof raw !== 'string' || !raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * Legacy per-mode trigger configs lived in the app settings.json (next to the
 * selected DB/user-data path), NOT in the DB. Read them once here so the v21
 * migration can port them into each row's complete v2 settings_json — runtime
 * services never read this file for mode settings again.
 */
function readLegacyTriggerConfigsFromSettingsJson(dbPath: string): Record<string, unknown> | undefined {
    try {
        const settingsPath = path.join(path.dirname(dbPath), 'settings.json');
        if (!fs.existsSync(settingsPath)) return undefined;
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const configs = parsed?.triggerConfigs;
        return configs && typeof configs === 'object' ? configs : undefined;
    } catch {
        return undefined;
    }
}

function findLegacyTriggerConfigForModeRow(
    configs: Record<string, unknown> | undefined,
    row: { id?: unknown; name?: unknown; mode_kind?: unknown; template_type?: unknown; preset_id?: unknown },
    normalizedKind: string,
    normalizedTemplate: string,
): unknown | undefined {
    if (!configs || typeof configs !== 'object') return undefined;
    const candidates: string[] = [];
    const push = (key: unknown) => {
        if (typeof key === 'string' && key.length > 0 && !candidates.some(c => c === key)) candidates.push(key);
    };
    push(row.id);
    push(row.preset_id);
    push(row.mode_kind);
    push(row.template_type);
    push(normalizedKind);
    push(normalizedTemplate);
    if (typeof row.name === 'string' && row.name.trim()) {
        const lower = row.name.trim().toLowerCase();
        if (!candidates.some(c => c.toLowerCase() === lower)) candidates.push(lower);
    }
    for (const key of candidates) {
        const direct = configs[key];
        if (direct && typeof direct === 'object') return direct;
        const ciKey = Object.keys(configs).find(k => k.toLowerCase() === key.toLowerCase());
        if (ciKey) {
            const value = configs[ciKey];
            if (value && typeof value === 'object') return value;
        }
    }
    return undefined;
}

function transcriptPolicyFromLegacyTriggerConfig(config: any, fallback: any): any {
    return {
        ...fallback,
        fastGateWindowSeconds: Number(config?.fastModelGate?.transcriptWindow) || fallback.fastGateWindowSeconds,
        answerContextWindowSeconds: Number(config?.bigModel?.transcriptWindow) || fallback.answerContextWindowSeconds,
    };
}

// =====================================================================
// END legacy mode prompt migration region
// =====================================================================

// Interfaces for our data objects
export interface Meeting {
    id: string;
    title: string;
    date: string; // ISO string
    duration: string;
    summary: string;
    detailedSummary?: {
        overview?: string;
        actionItems: string[];
        keyPoints: string[];
        actionItemsTitle?: string;
        keyPointsTitle?: string;
        sections?: Array<{ title: string; bullets: string[] }>;
        schemaVersion?: number;
        tldr?: string[];
        whatChanged?: string[];
        decisions?: DecisionItem[];
        openQuestions?: QuestionItem[];
        risks?: RiskItem[];
        sourceQuality?: SourceQualityMeta;
        timeline?: TimelineItem[];
        people?: PersonMention[];
        topics?: string[];
        recipes?: Record<string, string>;
        noteBlocks?: NoteBlock[];
        sectionsV3?: MeetingSummarySectionV3[];
        mode?: MeetingSummaryModeMeta;
        generation?: MeetingSummaryGenerationMeta;
        actionItemsStructured?: Array<{ id: string; text: string; owner?: string; deadline?: string; sourceTimestamp?: number }>;
        actionItemsV3?: ActionItem[];
        // V3 follow-up is a structured FollowUpDraft object; legacy rows stored a plain string.
        followUpDraft?: FollowUpDraft | string;
        speakerLabels?: SpeakerLabelMap;
        crossMeeting?: { carriedOpenQuestions?: Array<{ text: string; fromMeetingId: string; fromTitle: string }>; recurringRisks?: Array<{ text: string; fromMeetingId: string; fromTitle: string }>; stillOpen?: string[] };
        coachingInsights?: Array<{ id: string; type: string; title: string; detail: string; severity: 'info' | 'opportunity' | 'warning'; evidence?: string }>;
    };
    transcript?: Array<{
        speaker: string;
        text: string;
        timestamp: number;
        // End of utterance (epoch ms). Optional: legacy rows have none (NULL
        // column); readers fall back to `timestamp`.
        endTimestamp?: number;
    }>;
    usage?: Array<{
        type: 'assist' | 'followup' | 'chat' | 'followup_questions';
        timestamp: number;
        question?: string;
        answer?: string;
        items?: string[];
    }>;
    calendarEventId?: string;
    source?: 'manual' | 'calendar' | 'auto-detected';
    isProcessed?: boolean;
    summaryStatus?: SummaryStatus;
}

export class DatabaseManager {
    private static instance: DatabaseManager;
    private db: Database.Database | null = null;
    private dbPath: string;
    private resolvedExtPath: string = '';
    private initError: Error | null = null;

    private constructor() {
        const userDataPath = app.getPath('userData');
        this.dbPath = path.join(userDataPath, 'iago.db');
        // IMPORTANT: never throw out of the constructor. If init() throws and
        // escapes, `DatabaseManager.instance` is never assigned — so every
        // subsequent getInstance() call re-enters the constructor and re-emits
        // the identical failure (this is why a single dlopen error used to print
        // as a wall of ~dozens of identical stack traces across seed-demo,
        // get-recent-meetings, modes:get-active, etc.). Instead we capture the
        // error once and degrade to db: null; every public method already guards
        // with `if (!this.db)`, so callers get empty/null results, not throws.
        try {
            this.init();
        } catch (error) {
            this.initError = error as Error;
            this.reportInitFailure(error);
        }
    }

    public static getInstance(): DatabaseManager {
        if (!DatabaseManager.instance) {
            DatabaseManager.instance = new DatabaseManager();
        }
        return DatabaseManager.instance;
    }

    /** True when the underlying SQLite database opened successfully. */
    public isAvailable(): boolean {
        return this.db !== null;
    }

    /**
     * The error that caused initialization to fail, if any. Lets the app surface
     * a single user-facing banner (e.g. "Local database unavailable — meeting
     * history disabled") instead of relying on log scraping.
     */
    public getInitError(): Error | null {
        return this.initError;
    }

    /**
     * Translate an init failure into a single, actionable log line. The most
     * common fatal cause is a native-module architecture mismatch (an x86_64
     * better-sqlite3 binary loaded under the arm64 Electron runtime, typically
     * produced by an `npm install` that ran under a Rosetta shell).
     */
    private reportInitFailure(error: unknown): void {
        const err = error as NodeJS.ErrnoException;
        const msg = err?.message || String(error);
        const isArchMismatch =
            err?.code === 'ERR_DLOPEN_FAILED' ||
            /incompatible architecture|ERR_DLOPEN_FAILED|mach-o/i.test(msg);

        if (isArchMismatch) {
            console.error(
                '[DatabaseManager] FATAL: native module (better-sqlite3) failed to load — the compiled ' +
                'binary architecture does not match the Electron runtime. Local database is DISABLED ' +
                '(meeting history, modes, and notes will not persist this session).\n' +
                '  Fix: run `npm run rebuild:native` from a native (non-Rosetta) terminal, then restart the app.'
            );
        } else {
            console.error(
                '[DatabaseManager] FATAL: database initialization failed. Local database is DISABLED ' +
                '(meeting history, modes, and notes will not persist this session).',
                error
            );
        }
    }

    private init() {
        try {
            console.log(`[DatabaseManager] Initializing database at ${this.dbPath}`);
            // Ensure directory exists (though userData usually does)
            const dir = path.dirname(this.dbPath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
                console.log(`[DatabaseManager] Created directory: ${dir}`);
            } else {
                console.log(`[DatabaseManager] Directory exists: ${dir}`);
                try {
                    const files = fs.readdirSync(dir);
                    console.log(`[DatabaseManager] Directory contents:`, files);
                    const dbExists = fs.existsSync(this.dbPath);
                    if (dbExists) {
                        const stats = fs.statSync(this.dbPath);
                        console.log(`[DatabaseManager] Found existing DB. Size: ${stats.size} bytes`);
                    } else {
                        console.log(`[DatabaseManager] No existing DB found at ${this.dbPath}. Creating new one.`);
                    }
                } catch (e) {
                    console.error('[DatabaseManager] Error checking directory/file:', e);
                }
            }

            this.db = new Database(this.dbPath);
            this.db.pragma('journal_mode = WAL');
            // Enforce declared foreign keys on EVERY better-sqlite3 connection
            // immediately after opening (SQLite defaults them off per
            // connection; several legacy tables only declared cascades). Write
            // paths must still clean up explicitly and never rely on cascades
            // alone — readers on foreign-key-less connections must see the
            // same state.
            this.db.pragma('foreign_keys = ON');

            // Load sqlite-vec extension for native vector search
            try {
                // 1. sqlite-vec's getLoadablePath() returns a path inside app.asar
                //    (e.g. .../app.asar/node_modules/sqlite-vec-darwin-arm64/vec0.dylib)
                //    but dlopen() needs real files on disk, not files inside the asar archive.
                //    electron-builder's asarUnpack puts them in app.asar.unpacked instead.
                // 2. better-sqlite3's loadExtension() auto-appends the platform extension
                //    (.dylib/.so/.dll), so we strip it to avoid vec0.dylib.dylib.
                let extPath = sqliteVec.getLoadablePath();
                extPath = extPath.replace('app.asar', 'app.asar.unpacked');
                extPath = extPath.replace(/\.(dylib|so|dll)$/, '');
                this.db.loadExtension(extPath);
                this.resolvedExtPath = extPath; // Store for worker thread access
                console.log('[DatabaseManager] sqlite-vec extension loaded successfully');
            } catch (extErr) {
                console.error('[DatabaseManager] Failed to load sqlite-vec extension:', extErr);
                console.warn('[DatabaseManager] Vector search will fall back to JS cosine similarity');
            }

            this.runMigrations();
        } catch (error) {
            console.error('[DatabaseManager] Failed to initialize database:', error);
            throw error;
        }
    }

    // ============================================
    // PRAGMA user_version Migration System
    // ============================================
    // Each version is applied exactly once, in order.
    // New migrations append a new `if (version < N)` block.
    // ============================================

    private runMigrations() {
        if (!this.db) return;

        const version = (this.db.pragma('user_version', { simple: true }) as number) || 0;
        console.log(`[DatabaseManager] Current schema version: ${version}`);

        // Version 0 → 1: Initial schema (all core tables)
        if (version < 1) {
            console.log('[DatabaseManager] Applying migration v0 → v1: Initial schema');
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS meetings (
                    id TEXT PRIMARY KEY,
                    title TEXT,
                    start_time INTEGER,
                    duration_ms INTEGER,
                    summary_json TEXT,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    calendar_event_id TEXT,
                    source TEXT,
                    is_processed INTEGER DEFAULT 1,
                    summary_status TEXT DEFAULT 'completed'
                );

                CREATE TABLE IF NOT EXISTS transcripts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meeting_id TEXT,
                    speaker TEXT,
                    content TEXT,
                    timestamp_ms INTEGER,
                    FOREIGN KEY(meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS ai_interactions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meeting_id TEXT,
                    type TEXT,
                    timestamp INTEGER,
                    user_query TEXT,
                    ai_response TEXT,
                    metadata_json TEXT,
                    FOREIGN KEY(meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS chunks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meeting_id TEXT NOT NULL,
                    chunk_index INTEGER NOT NULL,
                    speaker TEXT,
                    start_timestamp_ms INTEGER,
                    end_timestamp_ms INTEGER,
                    cleaned_text TEXT NOT NULL,
                    token_count INTEGER NOT NULL,
                    embedding BLOB,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS chunk_summaries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meeting_id TEXT NOT NULL UNIQUE,
                    summary_text TEXT NOT NULL,
                    embedding BLOB,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(meeting_id) REFERENCES meetings(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS embedding_queue (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    meeting_id TEXT NOT NULL,
                    chunk_id INTEGER,
                    status TEXT DEFAULT 'pending',
                    retry_count INTEGER DEFAULT 0,
                    error_message TEXT,
                    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    processed_at TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_chunks_meeting ON chunks(meeting_id);
            `);
            this.db.pragma('user_version = 1');
        }

        // Version 1 → 2: Add columns for existing installs (safe for fresh installs too)
        if (version < 2) {
            console.log('[DatabaseManager] Applying migration v1 → v2: Add meetings columns');
            // For fresh installs these columns already exist from v1, so we guard with try/catch.
            // Unlike the old code, these are versioned and run exactly once.
            const columnsToAdd = [
                "ALTER TABLE meetings ADD COLUMN calendar_event_id TEXT",
                "ALTER TABLE meetings ADD COLUMN source TEXT",
                "ALTER TABLE meetings ADD COLUMN is_processed INTEGER DEFAULT 1"
            ];
            for (const sql of columnsToAdd) {
                try { this.db.exec(sql); } catch (e) { /* Column already exists from v1 CREATE */ }
            }
            this.db.pragma('user_version = 2');
        }

        // Version 2 → 3: sqlite-vec virtual tables for native vector search
        if (version < 3) {
            console.log('[DatabaseManager] Applying migration v2 → v3: vec0 virtual tables');
            try {
                // Create vec0 virtual table for chunk embeddings (dynamic dimension)
                this.db.exec(`
                    CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
                        chunk_id INTEGER PRIMARY KEY,
                        embedding float
                    );
                `);

                // Create vec0 virtual table for summary embeddings (dynamic dimension)
                this.db.exec(`
                    CREATE VIRTUAL TABLE IF NOT EXISTS vec_summaries USING vec0(
                        summary_id INTEGER PRIMARY KEY,
                        embedding float
                    );
                `);

                // Migrate existing chunk embeddings from BLOB column to vec0 table
                this.migrateExistingEmbeddings();

                console.log('[DatabaseManager] vec0 virtual tables created successfully');
            } catch (e) {
                console.error('[DatabaseManager] vec0 migration failed (sqlite-vec may not be loaded):', e);
                console.warn('[DatabaseManager] VectorStore will fall back to JS cosine similarity');
            }
            this.db.pragma('user_version = 3');
        }

        // Version 3 → 4: Drop strict 768-dim vec0 tables to allow flexible embedding dimensions
        if (version < 4) {
            console.log('[DatabaseManager] Applying migration v3 → v4: Drop strict dimension vec0 tables');
            try {
                this.db.exec('DROP TABLE IF EXISTS vec_chunks;');
                this.db.exec('DROP TABLE IF EXISTS vec_summaries;');

                this.db.exec(`
                    CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
                        chunk_id INTEGER PRIMARY KEY,
                        embedding float
                    );
                `);

                this.db.exec(`
                    CREATE VIRTUAL TABLE IF NOT EXISTS vec_summaries USING vec0(
                        summary_id INTEGER PRIMARY KEY,
                        embedding float
                    );
                `);

                this.migrateExistingEmbeddings();
                console.log('[DatabaseManager] vec0 virtual tables recreated for flexible dimensions');
            } catch (e) {
                console.error('[DatabaseManager] vec0 migration v4 failed:', e);
            }
            this.db.pragma('user_version = 4');
        }

        // Version 4 → 5: Add embedding provider and dimensions columns
        if (version < 5) {
            console.log('[DatabaseManager] Applying migration v4 → v5: Add embedding provider/dimensions columns');
            const columnsToAdd = [
                "ALTER TABLE meetings ADD COLUMN embedding_provider TEXT",
                "ALTER TABLE meetings ADD COLUMN embedding_dimensions INTEGER"
            ];
            for (const sql of columnsToAdd) {
                try { this.db.exec(sql); } catch (e) { /* Column already exists */ }
            }
            this.db.pragma('user_version = 5');
        }

        // Version 5 → 6: Add app_state table for KV storage (Ollama pull state, etc)
        if (version < 6) {
            console.log('[DatabaseManager] Applying migration v5 → v6: Add app_state table');
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS app_state (
                    key TEXT PRIMARY KEY,
                    value TEXT
                );
            `);
            this.db.pragma('user_version = 6');
        }

        // Version 6 → 7: Add indexes on transcripts and ai_interactions meeting_id
        // (Previously missing — causes O(N) full-table scans when fetching meeting details)
        if (version < 7) {
            console.log('[DatabaseManager] Applying migration v6 → v7: Add meeting_id indexes');
            try {
                this.db.exec('CREATE INDEX IF NOT EXISTS idx_transcripts_meeting ON transcripts(meeting_id);');
                this.db.exec('CREATE INDEX IF NOT EXISTS idx_ai_interactions_meeting ON ai_interactions(meeting_id, timestamp);');
                console.log('[DatabaseManager] Meeting ID indexes created successfully');
            } catch (e) {
                console.error('[DatabaseManager] Failed to create indexes (non-fatal):', e);
            }
            this.db.pragma('user_version = 7');
        }

        // Version 7 → 8: Provision per-dimension vec0 tables (NOTE: this v8 ran in two broken
        // iterations for some users — first with float[1536] single table, then with correct per-dim
        // tables. The v9 migration below corrects any v8 that used the old broken schema.)
        if (version < 8) {
            console.log('[DatabaseManager] Applying migration v7 → v8: Provision per-dimension vec0 tables');
            // Drop the legacy single-dim tables from v3/v4 if they exist and are unusable
            try { this.db.exec('DROP TABLE IF EXISTS vec_chunks;'); } catch (_) {}
            try { this.db.exec('DROP TABLE IF EXISTS vec_summaries;'); } catch (_) {}

            for (const dim of DatabaseManager.KNOWN_DIMS) {
                this.ensureVecTableForDim(dim);
            }
            console.log('[DatabaseManager] v8 migration: per-dimension vec0 tables provisioned');
            this.db.pragma('user_version = 8');
        }

        // Version 8 → 9: Ensure per-dimension tables exist.
        // Required for DBs already at v8 but with the old broken float[1536] single-table schema,
        // or with the first incorrect v8 migration that didn't provision KNOWN_DIMS tables.
        if (version < 9) {
            console.log('[DatabaseManager] Applying migration v8 → v9: Ensure per-dimension vec0 tables exist');
            // Drop old single-dim orphan tables if they exist (float[1536] schema)
            try { this.db.exec('DROP TABLE IF EXISTS vec_chunks;'); } catch (_) {}
            try { this.db.exec('DROP TABLE IF EXISTS vec_summaries;'); } catch (_) {}

            let allOk = true;
            for (const dim of DatabaseManager.KNOWN_DIMS) {
                this.ensureVecTableForDim(dim);
                // Verify the table actually exists after provisioning
                try {
                    this.db.prepare(`SELECT count(*) FROM vec_chunks_${dim} LIMIT 1`).get();
                } catch (e) {
                    console.error(`[DatabaseManager] v9: vec_chunks_${dim} still missing after provisioning:`, e);
                    allOk = false;
                }
            }
            if (allOk) {
                console.log('[DatabaseManager] v9 migration: all per-dimension vec0 tables verified ✓');
            } else {
                console.warn('[DatabaseManager] v9 migration: some tables missing — sqlite-vec extension may not be loaded');
            }
            this.db.pragma('user_version = 9');
        }

        // Version 9 → 10: Add UNIQUE constraint on embedding_queue(meeting_id, chunk_id).
        // This enables INSERT OR IGNORE in EmbeddingPipeline.queueMeeting() to silently
        // skip duplicate rows when queueMeeting() is called more than once for the same meeting.
        // SQLite doesn't support ADD CONSTRAINT on existing tables, so we recreate the table
        // using the standard rename-create-copy-drop pattern.
        if (version < 10) {
            console.log('[DatabaseManager] Applying migration v9 → v10: Add UNIQUE constraint to embedding_queue');
            try {
                // Wrap all steps in an explicit better-sqlite3 transaction for atomicity.
                // If any step throws, the entire migration is rolled back cleanly —
                // preventing the dangerous half-renamed table state that a bare exec() chain would leave.
                const migrate = this.db.transaction(() => {
                    // Step 1: Rename the existing table to a temp name
                    this.db!.exec('ALTER TABLE embedding_queue RENAME TO embedding_queue_old;');

                    // Step 2: Recreate with the UNIQUE(meeting_id, chunk_id) constraint
                    this.db!.exec(`
                        CREATE TABLE embedding_queue (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            meeting_id TEXT NOT NULL,
                            chunk_id INTEGER,
                            status TEXT DEFAULT 'pending',
                            retry_count INTEGER DEFAULT 0,
                            error_message TEXT,
                            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                            processed_at TEXT,
                            UNIQUE(meeting_id, chunk_id)
                        );
                    `);

                    // Step 3: Copy rows; INSERT OR IGNORE silently drops any pre-existing duplicates
                    this.db!.exec(`
                        INSERT OR IGNORE INTO embedding_queue
                            (id, meeting_id, chunk_id, status, retry_count, error_message, created_at, processed_at)
                        SELECT id, meeting_id, chunk_id, status, retry_count, error_message, created_at, processed_at
                        FROM embedding_queue_old;
                    `);

                    // Step 4: Drop the backup
                    this.db!.exec('DROP TABLE embedding_queue_old;');
                });
                migrate();
                console.log('[DatabaseManager] v10 migration: embedding_queue UNIQUE constraint added ✓');
            } catch (e) {
                console.error('[DatabaseManager] v10 migration failed — table structure unchanged:', e);
                // user_version still advances. We do NOT retry — a failed rename leaves
                // embedding_queue_old behind; retrying would cause "table already exists".
                // In the failure case, INSERT OR IGNORE in queueMeeting() will still work
                // for natural uniqueness (same meeting queued twice picks up existing rows),
                // just without DB-enforced deduplication.
            }
            this.db.pragma('user_version = 10');
        }

        // Version 10 → 11: Add modes, mode_reference_files, and mode_note_sections tables
        if (version < 11) {
            console.log('[DatabaseManager] Applying migration v10 → v11: Add modes tables');
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS modes (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    template_type TEXT NOT NULL DEFAULT 'general',
                    custom_context TEXT NOT NULL DEFAULT '',
                    is_active INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );

                CREATE TABLE IF NOT EXISTS mode_reference_files (
                    id TEXT PRIMARY KEY,
                    mode_id TEXT NOT NULL,
                    file_name TEXT NOT NULL,
                    content TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(mode_id) REFERENCES modes(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS mode_note_sections (
                    id TEXT PRIMARY KEY,
                    mode_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    compiled_prompt TEXT DEFAULT '',
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(mode_id) REFERENCES modes(id) ON DELETE CASCADE
                );
            `);
            // Seed a default "General" mode as active
            const defaultModeId = 'mode_general_default';
            this.db.prepare(`
                INSERT OR IGNORE INTO modes (id, name, template_type, custom_context, is_active)
                VALUES (?, ?, ?, ?, 1)
            `).run(defaultModeId, 'General', 'general', '');
            this.db.pragma('user_version = 11');
        }

        // Version 11 → 12: Seed note sections for the default General mode if missing
        if (version < 12) {
            console.log('[DatabaseManager] Applying migration v11 → v12: Seed default General mode note sections');
            const defaultModeId = 'mode_general_default';
            const modeExists = this.db.prepare('SELECT id FROM modes WHERE id = ?').get(defaultModeId);
            const existing = modeExists
                ? this.db.prepare('SELECT id FROM mode_note_sections WHERE mode_id = ?').get(defaultModeId)
                : null;
            if (modeExists && !existing) {
                const defaultSections = [
                    { title: 'Summary',      description: 'High-level summary of the conversation.' },
                    { title: 'Action items', description: 'Tasks and follow-ups identified.' },
                    { title: 'Key points',   description: 'Important points discussed.' },
                ];
                const insertSection = this.db.prepare(
                    'INSERT OR IGNORE INTO mode_note_sections (id, mode_id, title, description, sort_order) VALUES (?, ?, ?, ?, ?)'
                );
                defaultSections.forEach((s, i) => {
                    insertSection.run(`ns_general_${i}`, defaultModeId, s.title, s.description, i);
                });
            }
            this.db.pragma('user_version = 12');
        }

        // Version 12 → 13: Backfill note sections for any mode instance that has none
        if (version < 13) {
            console.log('[DatabaseManager] Applying migration v12 → v13: Backfill missing mode note sections');
            const BACKFILL_SECTIONS: Record<string, Array<{ title: string; description: string }>> = {
                general: [
                    { title: 'Summary',      description: 'High-level summary of the conversation.' },
                    { title: 'Action items', description: 'Tasks and follow-ups identified.' },
                    { title: 'Key points',   description: 'Important points discussed.' },
                ],
                'looking-for-work': [
                    { title: 'Follow-up actions',       description: 'Next interview steps or additional materials I said I would send if applicable.' },
                    { title: 'Overview',                description: 'Overview of the interview, the company, and general structure.' },
                    { title: 'Questions and responses', description: 'All questions asked to me during the interview and answers that gave.' },
                    { title: 'Areas to improve',        description: 'What I could have done better during the interview.' },
                    { title: 'Role details',            description: 'Anything discussed about the position, salary expectations, etc.' },
                ],
                sales: [
                    { title: 'Action Items',        description: 'All action items that were said I would do after the meeting.' },
                    { title: 'Outcome',             description: 'Did I close the sale and what was the outcome of the conversation.' },
                    { title: 'Prospect background', description: 'Background and context on who I was selling to.' },
                    { title: 'Discovery',           description: 'What the prospect said during discovery.' },
                    { title: 'Product',             description: "How I pitched the product and the prospect's reaction." },
                    { title: 'Objections',          description: 'Objections from the prospect if there were any.' },
                ],
                recruiting: [
                    { title: 'Action Items',          description: 'All action items that I have to do after the meeting.' },
                    { title: 'Experience and skills', description: "Candidate's previous work experience and skills discussed." },
                    { title: 'Quality of responses',  description: 'If there were questions asked, how well and how accurately the candidate answered each question.' },
                    { title: 'Interest in company',   description: 'What the candidate said about their interest in the company.' },
                    { title: 'Role expectations',     description: 'Anything discussed about the position, salary expectations, etc.' },
                ],
                'team-meet': [
                    { title: 'Action Items',           description: 'All action items that were said I would do after the meeting.' },
                    { title: 'Announcements',          description: 'Any team-wide announcements from the meeting.' },
                    { title: 'Team updates',           description: "Each team member's progress, accomplishments, and current focus." },
                    { title: 'Challenges or blockers', description: 'Any issues or obstacles raised that may affect progress.' },
                    { title: 'Decisions made',         description: 'Key decisions or agreements reached during the meeting.' },
                ],
                lecture: [
                    { title: 'Follow-up work', description: 'Follow-up reading, assignments, or tasks to complete.' },
                    { title: 'Topic',          description: 'Main subject or theme of the lecture.' },
                    { title: 'Key concepts',   description: 'Core ideas or frameworks covered.' },
                    { title: 'Content',        description: 'All content from the lecture with incredibly detailed bullet notes.' },
                ],
                'technical-interview': [
                    { title: 'Problems covered', description: 'Each problem asked, the approach used, and the outcome.' },
                    { title: 'Concepts tested',  description: 'Key algorithms, data structures, or system design concepts that came up.' },
                    { title: 'What went well',   description: 'Approaches or explanations that landed well.' },
                    { title: 'Areas to study',   description: 'Topics or gaps identified that need more preparation.' },
                    { title: 'Action items',     description: 'Follow-up steps — e.g. send code, study specific topics, await next round.' },
                ],
            };

            const allModes = this.db.prepare('SELECT id, template_type FROM modes').all() as Array<{ id: string; template_type: string }>;
            const insertSection = this.db.prepare(
                'INSERT OR IGNORE INTO mode_note_sections (id, mode_id, title, description, sort_order) VALUES (?, ?, ?, ?, ?)'
            );
            for (const mode of allModes) {
                const hasSection = this.db.prepare('SELECT id FROM mode_note_sections WHERE mode_id = ? LIMIT 1').get(mode.id);
                if (!hasSection) {
                    const sections = BACKFILL_SECTIONS[mode.template_type] ?? [];
                    sections.forEach((s, i) => {
                        insertSection.run(`ns_bf_${mode.id}_${i}`, mode.id, s.title, s.description, i);
                    });
                    if (sections.length > 0) {
                        console.log(`[DatabaseManager] Backfilled ${sections.length} sections for mode "${mode.id}" (${mode.template_type})`);
                    }
                }
            }
            this.db.pragma('user_version = 13');
        }

        // Version 13 → 14: (was: add profile_custom_notes table — removed with the
        // Profile Intelligence surface in v24; the version bump is retained so the
        // linear migration chain stays aligned for existing installs)
        if (version < 14) {
            this.db.pragma('user_version = 14');
        }

        // Version 14 → 15: (was: add profile_persona table — removed with the
        // Profile Intelligence surface in v24; version bump retained as above)
        if (version < 15) {
            this.db.pragma('user_version = 15');
        }

        // Version 15 → 16: Add embedding_space identity column + backfill.
        // The previous re-index compatibility check keyed on `embedding_provider`
        // (name only, e.g. 'gemini'), which CANNOT distinguish two models with the
        // same provider+dimensions but incompatible vector spaces (e.g.
        // gemini-embedding-001 768d vs gemini-embedding-2 768d). embedding_space is
        // the composite `${name}:${model}:${dims}` identity that fixes this.
        //
        // Backfill synthesizes the v1 space for each legacy row from its existing
        // provider+dims so it correctly DIFFERS from any new model's space. The
        // model strings below must match each provider's shipped default at the
        // time legacy rows were written (see electron/rag/embeddingSpace.ts:legacySpaceForProvider).
        if (version < 16) {
            console.log('[DatabaseManager] Applying migration v15 → v16: Add embedding_space column + backfill');
            try { this.db.exec('ALTER TABLE meetings ADD COLUMN embedding_space TEXT'); } catch (e) { /* column already exists */ }
            try {
                // Build the CASE arms from the SAME shared map legacySpaceForProvider uses,
                // so the migration backfill and the runtime space key can never drift apart.
                const caseArms = buildLegacySpaceCaseSql();
                this.db.exec(`
                    UPDATE meetings
                    SET embedding_space =
                        embedding_provider || ':' ||
                        CASE embedding_provider
                          ${caseArms}
                          ELSE 'unknown'
                        END || ':' ||
                        COALESCE(CAST(embedding_dimensions AS TEXT), 'unknown')
                    WHERE embedding_provider IS NOT NULL
                      AND embedding_space IS NULL;
                `);
                this.db.exec('CREATE INDEX IF NOT EXISTS idx_meetings_embedding_space ON meetings(embedding_space);');
                console.log('[DatabaseManager] v16 migration: embedding_space backfilled + indexed ✓');
            } catch (e) {
                console.error('[DatabaseManager] v16 migration backfill failed (non-fatal):', e);
            }
            this.db.pragma('user_version = 16');
        }

        // Version 16 → 17: Track post-meeting note generation state.
        // V3 summarization is multi-stage (queued → chunking → summarizing_chunks →
        // reducing → validating → completed/failed). Store only a safe status string —
        // never transcript or generated note content — so the UI can expose retry/regenerate.
        if (version < 17) {
            console.log('[DatabaseManager] Applying migration v16 → v17: Add summary_status column');
            try { this.db.exec("ALTER TABLE meetings ADD COLUMN summary_status TEXT DEFAULT 'completed'"); } catch (e) { /* column already exists */ }
            try { this.db.exec("UPDATE meetings SET summary_status = 'queued' WHERE is_processed = 0"); } catch (e) { /* non-fatal backfill */ }
            this.db.pragma('user_version = 17');
        }

        // Version 17 → 18: Add compiled_prompt to mode_note_sections. When a user adds or
        // edits a note-section (or creates a custom mode), an AI-compiled extraction
        // instruction is generated from the section's title+description and cached here so
        // summary generation can fill that section faithfully. Empty/null = fall back to
        // title+description. Never stores transcript or note content.
        if (version < 18) {
            console.log('[DatabaseManager] Applying migration v17 → v18: Add compiled_prompt to mode_note_sections');
            try { this.db.exec("ALTER TABLE mode_note_sections ADD COLUMN compiled_prompt TEXT DEFAULT ''"); } catch (e) { /* column already exists */ }
            this.db.pragma('user_version = 18');
        }

        // Version 18 → 19: Saved mode settings and factory/user preset metadata.
        // Schema only. Runtime-safe seeding/backfill happens later through
        // ModePresetService, after app-ready services can read legacy settings.
        if (version < 19) {
            console.log('[DatabaseManager] Applying migration v18 → v19: Add saved mode settings columns');
            try { this.db.exec("ALTER TABLE modes ADD COLUMN settings_json TEXT"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN preset_id TEXT"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN preset_version INTEGER DEFAULT 0"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN is_builtin INTEGER DEFAULT 0"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN mode_kind TEXT"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN description TEXT DEFAULT ''"); } catch (e) { /* column already exists */ }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN icon TEXT DEFAULT ''"); } catch (e) { /* column already exists */ }
            try {
                this.db.exec("ALTER TABLE modes ADD COLUMN updated_at TEXT DEFAULT CURRENT_TIMESTAMP");
            } catch (e) {
                try {
                    this.db.exec("ALTER TABLE modes ADD COLUMN updated_at TEXT");
                    this.db.exec("UPDATE modes SET updated_at = COALESCE(created_at, datetime('now')) WHERE updated_at IS NULL");
                } catch (_) { /* column already exists */ }
            }
            try { this.db.exec("ALTER TABLE modes ADD COLUMN settings_revision INTEGER DEFAULT 0"); } catch (e) { /* column already exists */ }
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS mode_presets (
                    id TEXT PRIMARY KEY,
                    version INTEGER NOT NULL DEFAULT 1,
                    mode_kind TEXT NOT NULL,
                    label TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    icon TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT '',
                    settings_json TEXT NOT NULL,
                    is_factory INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_modes_mode_kind ON modes(mode_kind);
                CREATE INDEX IF NOT EXISTS idx_modes_preset_id ON modes(preset_id);
            `);
            this.db.pragma('user_version = 19');
        }

        // Version 19 → 20: Per-segment END timestamps. Transcript rows now carry
        // both a start (timestamp_ms) and an end (end_timestamp_ms) so consumers
        // (chunkers, evidence, UI ranges) can use real utterance spans instead of
        // approximating ends from the next row's start. Nullable: legacy rows
        // keep NULL and every reader falls back to the start timestamp.
        //
        // Unlike earlier swallow-and-advance arms, this one VERIFIES the column
        // before advancing: the catch below also swallows transient failures
        // (SQLITE_BUSY, I/O errors — demonstrated 2026-08-09), and advancing
        // without the column would make every subsequent saveMeeting throw
        // (its INSERT names end_timestamp_ms explicitly). Failing loudly here
        // leaves user_version at 19 so the migration retries next startup.
        if (version < 20) {
            console.log('[DatabaseManager] Applying migration v19 → v20: Add transcripts.end_timestamp_ms column');
            try { this.db.exec("ALTER TABLE transcripts ADD COLUMN end_timestamp_ms INTEGER"); } catch (e) { /* duplicate column (re-run) — any other failure is caught by the check below */ }
            const hasEndColumn = (this.db.prepare("PRAGMA table_info(transcripts)").all() as Array<{ name: string }>)
                .some(col => col.name === 'end_timestamp_ms');
            if (!hasEndColumn) {
                throw new Error('[DatabaseManager] v19 → v20 migration failed: transcripts.end_timestamp_ms is still missing after ALTER TABLE (transient SQLite error?). user_version left at 19 so the migration retries on next startup.');
            }
            this.db.pragma('user_version = 20');
        }

        // Version 20 → 21: user_prompt becomes the saved mode prompt primitive
        // and the retired negotiation mode kind is mapped onto custom/general.
        // ── BEGIN v21 legacy prompt migration arm (same named migration block
        // ── as the module-level helpers above; legacy-field reads happen here
        // ── only) ─────────────────────────────────────────────────────────
        if (version < 21) {
            opsLog({ event: 'db_migration_applied', severity: 'info', properties: { from: 20, to: 21, component: 'DatabaseManager' } });
            // Added nullable so existing rows cannot be masked by an
            // empty-string default while legacy values are being ported.
            try { this.db.exec("ALTER TABLE modes ADD COLUMN user_prompt TEXT"); } catch (e) { /* column already exists (re-run) — verified below */ }
            const hasUserPromptColumn = (this.db.prepare("PRAGMA table_info(modes)").all() as Array<{ name: string }>)
                .some(col => col.name === 'user_prompt');
            if (!hasUserPromptColumn) {
                throw new Error('[DatabaseManager] v20 → v21 migration failed: modes.user_prompt is still missing after ALTER TABLE (transient SQLite error?). user_version left at 20 so the migration retries on next startup.');
            }

            const { normalizeModeKind, normalizeTemplateTypeCompat } = require('../services/modes/ModeKind');
            const { normalizeModeSettings } = require('../services/modes/ModeSettings');
            const { getFactoryPreset, getFactoryPresetLibrary } = require('../services/modes/factoryModePresets');

            const legacyTriggerConfigs = readLegacyTriggerConfigsFromSettingsJson(this.dbPath);
            const library = getFactoryPresetLibrary();
            const rows = this.db.prepare('SELECT id, name, settings_json, custom_context, user_prompt, mode_kind, template_type, preset_id, preset_version, is_builtin FROM modes').all() as any[];
            const updateRow = this.db.prepare(`
                UPDATE modes
                SET user_prompt = ?, settings_json = ?, mode_kind = ?, template_type = ?,
                    preset_id = ?, preset_version = ?, is_builtin = ?
                WHERE id = ?
            `);

            const tx = this.db.transaction(() => {
                for (const row of rows) {
                    const settings = parseLegacyModeSettingsJson(row.settings_json);
                    const rawKind = settings.modeKind ?? row.mode_kind ?? row.template_type;
                    const rawTemplate = settings.templateType ?? row.template_type ?? rawKind;
                    const wasRetiredKind =
                        rawKind === 'negotiation' ||
                        rawTemplate === 'negotiation' ||
                        row.preset_id === 'negotiation' ||
                        row.id === 'mode_builtin_negotiation';
                    const normalizedKind = normalizeModeKind(rawKind);
                    const normalizedTemplate = normalizeTemplateTypeCompat(rawTemplate, normalizedKind);
                    const fallback = (library.find((p: any) => p.id === normalizedKind || p.modeKind === normalizedKind) ?? getFactoryPreset('general')).settings;
                    const legacyTriggerConfig = legacyHasOwn(settings, 'triggerConfig')
                        ? undefined
                        : findLegacyTriggerConfigForModeRow(legacyTriggerConfigs, row, normalizedKind, normalizedTemplate);
                    // Property-existence (not truthiness) so an explicitly saved
                    // empty userPrompt stays empty while a missing field falls
                    // back to the best available legacy value.
                    const legacyPrompt = legacyHasOwn(settings, 'userPrompt')
                        ? settings.userPrompt
                        : legacyHasOwn(settings, 'customContext')
                            ? settings.customContext
                            : row.user_prompt != null
                                ? row.user_prompt
                                : row.custom_context ?? '';
                    delete settings.customContext;
                    const normalizedSettings = normalizeModeSettings({
                        ...fallback,
                        ...settings,
                        ...(legacyTriggerConfig ? { triggerConfig: legacyTriggerConfig } : {}),
                        ...(legacyTriggerConfig ? { transcriptPolicy: transcriptPolicyFromLegacyTriggerConfig(legacyTriggerConfig, fallback.transcriptPolicy) } : {}),
                        userPrompt: String(legacyPrompt ?? ''),
                        modeKind: normalizedKind,
                        templateType: normalizedTemplate,
                    }, fallback);
                    updateRow.run(
                        normalizedSettings.userPrompt,
                        JSON.stringify(normalizedSettings),
                        normalizedKind,
                        normalizedSettings.templateType,
                        wasRetiredKind ? null : row.preset_id ?? null,
                        wasRetiredKind ? 0 : row.preset_version ?? 0,
                        wasRetiredKind ? 0 : row.is_builtin ?? 0,
                        row.id,
                    );
                }
                // Every row ends with a non-null user_prompt so runtime code can
                // rely on the column being a string.
                this.db!.prepare("UPDATE modes SET user_prompt = '' WHERE user_prompt IS NULL").run();
            });
            tx();
            this.db.pragma('user_version = 21');
        }
        // ── END v21 legacy prompt migration arm ──────────────────────────────

        // Version 21 → 22: shared mode document storage. Creates the deduped
        // documents/mode_documents/mode_document_chunks/mode_document_index_state
        // tables (DDL owned by ensureModeDocumentSchema) and backfills legacy
        // mode_reference_files into unpinned per-mode links.
        //
        // The legacy mode_reference_files / mode_reference_chunks /
        // mode_reference_index_state tables are still READ here as the v22
        // backfill source; the v23 arm below drops them so the shipped DB
        // keeps only the new document tables.
        if (version < 22) {
            opsLog({ event: 'db_migration_applied', severity: 'info', properties: { from: 21, to: 22, component: 'DatabaseManager' } });
            // Foreign-key enforcement is per-connection, so set it here as
            // well for handles that did not come through init() (migration
            // harnesses). Orphaned legacy rows are pruned BEFORE the first
            // mode_documents insert so this enforcement cannot abort the
            // migration.
            this.db.pragma('foreign_keys = ON');
            ensureModeDocumentSchema(this.db);
            const documentRepository = new ModeDocumentRepository(this.db);

            const tableExists = (tableName: string) => Boolean(
                this.db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
            );
            const blobEquals = (a: any, b: any): boolean => {
                if (a == null && b == null) return true;
                if (a == null || b == null) return false;
                const bufA = Buffer.isBuffer(a) ? a : Buffer.from(a);
                const bufB = Buffer.isBuffer(b) ? b : Buffer.from(b);
                return bufA.equals(bufB);
            };
            const chunkSetsEqual = (a: any[], b: any[]): boolean => {
                if (a.length !== b.length) return false;
                for (let i = 0; i < a.length; i++) {
                    if (Number(a[i].chunk_index) !== Number(b[i].chunk_index)) return false;
                    if (String(a[i].text ?? '') !== String(b[i].text ?? '')) return false;
                    if ((a[i].embedding_space ?? null) !== (b[i].embedding_space ?? null)) return false;
                    if (!blobEquals(a[i].embedding, b[i].embedding)) return false;
                }
                return true;
            };

            const tx = this.db.transaction(() => {
                if (!tableExists('modes') || !tableExists('mode_reference_files')) return;

                // Older app versions did not reliably enforce foreign keys and
                // deleteMode deleted only from `modes`, so legacy reference
                // rows can exist without a parent mode. Prune them (and their
                // old chunk/index rows) before any mode_documents insert.
                const orphanFiles = this.db!.prepare(`
                    SELECT rf.id
                    FROM mode_reference_files rf
                    LEFT JOIN modes m ON m.id = rf.mode_id
                    WHERE m.id IS NULL
                `).all() as Array<{ id: string }>;
                for (const orphan of orphanFiles) {
                    if (tableExists('mode_reference_chunks')) {
                        this.db!.prepare('DELETE FROM mode_reference_chunks WHERE file_id = ?').run(orphan.id);
                    }
                    if (tableExists('mode_reference_index_state')) {
                        this.db!.prepare('DELETE FROM mode_reference_index_state WHERE file_id = ?').run(orphan.id);
                    }
                    this.db!.prepare('DELETE FROM mode_reference_files WHERE id = ?').run(orphan.id);
                }

                // Backfill parented rows only, as unpinned links. Never
                // INSERT OR ABORT: same-content files in the same mode become
                // two links over one shared document and must not abort.
                const legacyFiles = this.db!.prepare(`
                    SELECT rf.id, rf.mode_id, rf.file_name, rf.content
                    FROM mode_reference_files rf
                    JOIN modes m ON m.id = rf.mode_id
                    ORDER BY rf.mode_id ASC, rf.created_at ASC, rf.id ASC
                `).all() as any[];
                const insertMigratedLink = this.db!.prepare(`
                    INSERT OR IGNORE INTO mode_documents (id, mode_id, document_id, display_name, pinned, sort_order)
                    VALUES (?, ?, ?, ?, 0, ?)
                `);
                const fileToDocumentId = new Map<string, string>();
                const nextSortOrderByMode = new Map<string, number>();
                for (const file of legacyFiles) {
                    const content = String(file.content ?? '');
                    if (!content.trim()) continue;
                    const document = documentRepository.upsertDocumentByContent({
                        content,
                        sourceKind: 'legacy-mode-reference',
                        originalName: String(file.file_name ?? ''),
                        mimeType: 'text/plain',
                    });
                    const nextSortOrder = nextSortOrderByMode.get(String(file.mode_id)) ?? 0;
                    nextSortOrderByMode.set(String(file.mode_id), nextSortOrder + 1);
                    insertMigratedLink.run(`mdoc_${file.id}`, file.mode_id, document.id, String(file.file_name ?? ''), nextSortOrder);
                    fileToDocumentId.set(String(file.id), document.id);
                }

                if (!tableExists('mode_reference_chunks')) return;

                // Chunk/index migration runs AFTER the file→document map is
                // complete, grouped by the deduped document_id: duplicate
                // legacy files can now point at the same shared document, so a
                // naive per-file copy would collide on
                // UNIQUE(document_id, chunk_index).
                const chunkRowsByFile = new Map<string, any[]>();
                for (const fileId of fileToDocumentId.keys()) {
                    chunkRowsByFile.set(fileId, this.db!.prepare(
                        'SELECT chunk_index, text, embedding, embedding_space FROM mode_reference_chunks WHERE file_id = ? ORDER BY chunk_index ASC'
                    ).all(fileId) as any[]);
                }
                const indexStateByFile = new Map<string, any>();
                if (tableExists('mode_reference_index_state')) {
                    for (const fileId of fileToDocumentId.keys()) {
                        const state = this.db!.prepare('SELECT * FROM mode_reference_index_state WHERE file_id = ?').get(fileId) as any;
                        if (state) indexStateByFile.set(fileId, state);
                    }
                }
                const filesByDocument = new Map<string, string[]>();
                for (const [fileId, documentId] of fileToDocumentId) {
                    const list = filesByDocument.get(documentId) ?? [];
                    list.push(fileId);
                    filesByDocument.set(documentId, list);
                }
                // INSERT OR IGNORE (same idiom as the mode_documents link
                // insert above): the backfill transaction commits before the
                // user_version bump, so a post-commit crash retries this arm
                // over already-migrated chunks — a plain INSERT would abort on
                // UNIQUE(document_id, chunk_index) and wedge the migration
                // runner. Within one run each (document_id, chunk_index) is
                // still written exactly once (verified-compatible sets only),
                // so conflict-ignoring only ever engages on genuine retries.
                const insertChunk = this.db!.prepare(`
                    INSERT OR IGNORE INTO mode_document_chunks (document_id, chunk_index, text, embedding, embedding_space, created_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);
                const upsertIndexState = this.db!.prepare(`
                    INSERT INTO mode_document_index_state (document_id, content_hash, indexed_at, chunk_count, status, embedding_space)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(document_id) DO UPDATE SET
                        content_hash = excluded.content_hash,
                        indexed_at = excluded.indexed_at,
                        chunk_count = excluded.chunk_count,
                        status = excluded.status,
                        embedding_space = excluded.embedding_space
                `);
                const documentHash = (documentId: string): string => String(
                    (this.db!.prepare('SELECT content_hash FROM documents WHERE id = ?').get(documentId) as any)?.content_hash ?? '',
                );
                for (const [documentId, fileIds] of filesByDocument) {
                    const chunkSets = fileIds.map((fileId) => chunkRowsByFile.get(fileId) ?? []);
                    const verifiedCompatible = chunkSets.every((set) => chunkSetsEqual(set, chunkSets[0]));
                    if (verifiedCompatible && chunkSets[0].length > 0) {
                        // One verified-compatible set only: every contributing
                        // legacy file holds byte-identical chunks per
                        // chunk_index, so copying the first set loses nothing.
                        const chosenFileId = fileIds[0];
                        const now = Date.now();
                        for (const chunk of chunkSets[0]) {
                            insertChunk.run(documentId, chunk.chunk_index, String(chunk.text ?? ''), chunk.embedding ?? null, chunk.embedding_space ?? null, now);
                        }
                        const legacyState = indexStateByFile.get(chosenFileId);
                        upsertIndexState.run(
                            documentId,
                            documentHash(documentId),
                            Number(legacyState?.indexed_at) || now,
                            chunkSets[0].length,
                            legacyState?.status === 'ready' ? 'ready' : 'pending',
                            legacyState?.embedding_space ?? chunkSets[0].find((c: any) => c.embedding_space)?.embedding_space ?? null,
                        );
                    } else if (chunkSets.some((set) => set.length > 0)) {
                        // Duplicate legacy files disagree: never copy partial
                        // or conflicting chunks — mark the document for
                        // reindex instead of aborting the migration.
                        this.db!.prepare('DELETE FROM mode_document_chunks WHERE document_id = ?').run(documentId);
                        upsertIndexState.run(documentId, documentHash(documentId), Date.now(), 0, 'pending', null);
                    }
                }
            });
            tx();
            this.db.pragma('user_version = 22');
        }

        // Version 22 → 23: Task 6 — drop the legacy per-mode reference storage.
        // The v22 arm above already backfilled every parented legacy row into
        // the shared document tables (documents / mode_documents /
        // mode_document_chunks / mode_document_index_state); with service, IPC,
        // preload, and renderer callers converted to the document APIs, no
        // runtime code reads or writes these tables anymore. If the v22 arm
        // just re-ran below a retried user_version (legacy tables already
        // dropped), the backfill guard skips it and these DROPs are no-ops.
        if (version < 23) {
            // AUDIT-RETAINED (delta-logging audit): one-time deletion narration for the
            // legacy mode reference tables this branch removes — matches the file's
            // long-standing per-migration-arm logging convention for DROP arms.
            console.log('[DatabaseManager] Applying migration v22 → v23: drop legacy mode reference tables (post-backfill)');
            this.db.exec(`
                DROP TABLE IF EXISTS mode_reference_chunks;
                DROP TABLE IF EXISTS mode_reference_index_state;
                DROP TABLE IF EXISTS mode_reference_files;
            `);
            this.db.pragma('user_version = 23');
        }

        // Version 23 → 24: Drop the legacy Profile Intelligence storage tables.
        // The one-time local port (profile → ordinary mode documents) has already
        // run via the committed Task 9 tooling BEFORE this version shipped, so this
        // migration is cleanup, not compatibility: it must not read, transform, or
        // recreate any of the dropped content. DROP-only, IF EXISTS, idempotent —
        // databases that never had the tables (or already cleaned them) no-op here.
        if (version < 24) {
            // AUDIT-RETAINED (delta-logging audit): one-time deletion narration for the
            // legacy Profile Intelligence storage tables this branch removes.
            console.log('[DatabaseManager] Applying migration v23 → v24: Drop legacy profile storage tables');
            this.db.exec(`
                DROP TABLE IF EXISTS user_profile;
                DROP TABLE IF EXISTS resume_nodes;
                DROP TABLE IF EXISTS profile_custom_notes;
                DROP TABLE IF EXISTS profile_persona;
                DROP TABLE IF EXISTS knowledge_documents;
                DROP TABLE IF EXISTS company_dossiers;
                DROP TABLE IF EXISTS negotiation_scripts;
                DROP TABLE IF EXISTS knowledge_nodes;
            `);
            this.db.pragma('user_version = 24');
        }

        opsLog({ event: 'db_migrations_completed', severity: 'info', properties: { component: 'DatabaseManager' } });
    }

    // ============================================
    // Modes CRUD
    // ============================================

    public getModes(): any[] {
        if (!this.db) return [];
        try {
            return this.db.prepare('SELECT * FROM modes ORDER BY created_at ASC').all();
        } catch (e) {
            console.error('[DatabaseManager] getModes failed:', e);
            return [];
        }
    }

    public getActiveMode(): any | null {
        if (!this.db) return null;
        try {
            return this.db.prepare('SELECT * FROM modes WHERE is_active = 1 LIMIT 1').get() ?? null;
        } catch (e) {
            console.error('[DatabaseManager] getActiveMode failed:', e);
            return null;
        }
    }

    /**
     * Returns a structured result instead of a silent/void write (same
     * discipline as updateMode / addNoteSection / setActiveMode / deleteMode):
     * ModePresetService create/import propagate it up to the `modes:create*` /
     * `modes:import` acks, so a mode row that never landed must never read as
     * success to the settings UI. db-unavailable → database_unavailable; SQL
     * errors surface; {success:true} is returned only after the INSERT landed.
     * Fire-and-forget callers (startup seeding) may ignore the result. Callers
     * that seed note sections alongside creation should prefer
     * createModeWithNoteSections: one transaction, so a mode can never be left
     * half-seeded.
     */
    public createMode(mode: { id: string; name: string; templateType: string; userPrompt: string; settingsJson?: string; presetId?: string; presetVersion?: number; isBuiltin?: boolean; modeKind?: string; description?: string; icon?: string }): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            this.db.prepare(`
                INSERT INTO modes (
                    id, name, template_type, user_prompt, is_active,
                    settings_json, preset_id, preset_version, is_builtin, mode_kind,
                    description, icon, updated_at, settings_revision
                )
                VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 0)
            `).run(
                mode.id,
                mode.name,
                mode.templateType,
                mode.userPrompt,
                mode.settingsJson ?? null,
                mode.presetId ?? null,
                mode.presetVersion ?? 0,
                mode.isBuiltin ? 1 : 0,
                mode.modeKind ?? mode.templateType,
                mode.description ?? '',
                mode.icon ?? '',
            );
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] createMode failed:', e);
            return { success: false, error: e?.message ?? 'mode_create_failed' };
        }
    }

    /**
     * The mode creation write boundary, mirroring deleteMode's atomic
     * discipline (and duplicateModeWithDocuments' all-or-nothing copy): the
     * mode row and its seed note sections land in ONE transaction or not at
     * all. Errors SURFACE as a structured failure (never thrown, never
     * swallowed): a failed transaction rolls every row back and the
     * service/IPC layers propagate {success:false} — the settings UI must
     * never announce a mode that is absent or half-seeded.
     */
    public createModeWithNoteSections(params: {
        mode: { id: string; name: string; templateType: string; userPrompt: string; settingsJson?: string; presetId?: string; presetVersion?: number; isBuiltin?: boolean; modeKind?: string; description?: string; icon?: string };
        noteSections: Array<{ id: string; title: string; description: string; sortOrder: number }>;
    }): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        const db = this.db;
        try {
            const createTx = db.transaction((): { success: boolean; error?: string } => {
                db.prepare(`
                    INSERT INTO modes (
                        id, name, template_type, user_prompt, is_active,
                        settings_json, preset_id, preset_version, is_builtin, mode_kind,
                        description, icon, updated_at, settings_revision
                    )
                    VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 0)
                `).run(
                    params.mode.id,
                    params.mode.name,
                    params.mode.templateType,
                    params.mode.userPrompt,
                    params.mode.settingsJson ?? null,
                    params.mode.presetId ?? null,
                    params.mode.presetVersion ?? 0,
                    params.mode.isBuiltin ? 1 : 0,
                    params.mode.modeKind ?? params.mode.templateType,
                    params.mode.description ?? '',
                    params.mode.icon ?? '',
                );
                for (const section of params.noteSections) {
                    db.prepare(`
                        INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order)
                        VALUES (?, ?, ?, ?, ?)
                    `).run(section.id, params.mode.id, section.title, section.description, section.sortOrder);
                }
                return { success: true };
            });
            return createTx();
        } catch (e: any) {
            console.error('[DatabaseManager] createModeWithNoteSections failed:', e);
            return { success: false, error: e?.message ?? 'mode_create_failed' };
        }
    }

    /**
     * Legacy partial row writer (name/template_type/user_prompt columns only,
     * no settings_json/mode_kind/preset-identity consistency). Callers must
     * prefer the revisioned writer (applyModeSettingsMutation) whenever it is
     * available; this writer's database errors surface as a structured
     * {success:false} instead of being swallowed behind a void return.
     */
    public updateMode(id: string, updates: { name?: string; templateType?: string; userPrompt?: string }): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            if (updates.name !== undefined) {
                this.db.prepare('UPDATE modes SET name = ? WHERE id = ?').run(updates.name, id);
            }
            if (updates.templateType !== undefined) {
                this.db.prepare('UPDATE modes SET template_type = ? WHERE id = ?').run(updates.templateType, id);
            }
            if (updates.userPrompt !== undefined) {
                this.db.prepare('UPDATE modes SET user_prompt = ? WHERE id = ?').run(updates.userPrompt, id);
            }
            try { this.db.prepare("UPDATE modes SET updated_at = datetime('now') WHERE id = ?").run(id); } catch { /* older schema */ }
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] updateMode failed:', e);
            return { success: false, error: e?.message ?? 'mode_update_failed' };
        }
    }

    public getModePresets(): any[] {
        if (!this.db) return [];
        try {
            return this.db.prepare('SELECT * FROM mode_presets ORDER BY is_factory DESC, category ASC, label ASC').all();
        } catch (e) {
            console.error('[DatabaseManager] getModePresets failed:', e);
            return [];
        }
    }

    public upsertModePreset(preset: { id: string; version: number; modeKind: string; label: string; description: string; icon: string; category: string; settingsJson: string; isFactory: boolean }): void {
        if (!this.db) return;
        try {
            this.db.prepare(`
                INSERT INTO mode_presets (id, version, mode_kind, label, description, icon, category, settings_json, is_factory, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(id) DO UPDATE SET
                    version = excluded.version,
                    mode_kind = excluded.mode_kind,
                    label = excluded.label,
                    description = excluded.description,
                    icon = excluded.icon,
                    category = excluded.category,
                    settings_json = excluded.settings_json,
                    is_factory = excluded.is_factory,
                    updated_at = excluded.updated_at
            `).run(preset.id, preset.version, preset.modeKind, preset.label, preset.description, preset.icon, preset.category, preset.settingsJson, preset.isFactory ? 1 : 0);
        } catch (e) {
            console.error('[DatabaseManager] upsertModePreset failed:', e);
        }
    }

    /**
     * The revisioned settings writer. Every ordinary column uses COALESCE
     * (undefined → keep the stored value); preset identity is THREE-STATE:
     *
     *   - presetId === undefined → the preset_id assignment is omitted from the
     *     UPDATE entirely, so the durable column is left UNTOUCHED. Ordinary
     *     settings edits (ModePresetService.updateSettings, rename/description/
     *     prompt-only applyLegacyModeUpdate calls) never carry preset identity
     *     and must not erase it — an unconditional `preset_id = ?` turned that
     *     omission into NULL and reclassified the row user-owned.
     *   - presetId === null → explicit clear. Only deliberate normalizations do
     *     this: ModePresetService.ensureSeeded's repair arm writes `null` for
     *     rows classifyLegacyModeRow marks user-owned (a user row must not
     *     keep claiming factory builtin identity).
     *   - presetId === string → explicit set. Template changes, preset resets,
     *     and ensureSeeded's builtin repair arm re-point the identity.
     *
     * (Creation-time identity is a separate literal path — createMode /
     * importMode / duplicateModeWithDocuments — and duplicates are always
     * inserted preset-unlinked per the plan's copy rules.)
     */
    public applyModeSettingsMutation(params: {
        modeId: string;
        settingsJson: string;
        userPrompt?: string;
        templateType?: string;
        modeKind?: string;
        name?: string;
        description?: string;
        icon?: string;
        presetId?: string | null;
        presetVersion?: number;
        expectedRevision?: number;
    }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            const existing = this.db.prepare('SELECT settings_revision FROM modes WHERE id = ?').get(params.modeId) as { settings_revision?: number } | undefined;
            if (!existing) return { success: false, error: 'mode_not_found' };
            const currentRevision = Number(existing.settings_revision ?? 0);
            if (params.expectedRevision !== undefined && params.expectedRevision !== currentRevision) {
                return { success: false, conflict: true, revision: currentRevision };
            }
            const nextRevision = currentRevision + 1;
            // Three-state preset identity: undefined omits the assignment (the
            // stored column survives verbatim); null binds an explicit clear.
            const presetIdSpecified = params.presetId !== undefined;
            const tx = this.db.transaction(() => {
                this.db!.prepare(`
                    UPDATE modes
                    SET
                        settings_json = ?,
                        user_prompt = COALESCE(?, user_prompt),
                        template_type = COALESCE(?, template_type),
                        mode_kind = COALESCE(?, mode_kind),
                        name = COALESCE(?, name),
                        description = COALESCE(?, description),
                        icon = COALESCE(?, icon),
                        ${presetIdSpecified ? 'preset_id = ?,' : ''}
                        preset_version = COALESCE(?, preset_version),
                        updated_at = datetime('now'),
                        settings_revision = ?
                    WHERE id = ?
                `).run(
                    params.settingsJson,
                    params.userPrompt ?? null,
                    params.templateType ?? null,
                    params.modeKind ?? null,
                    params.name ?? null,
                    params.description ?? null,
                    params.icon ?? null,
                    ...(presetIdSpecified ? [params.presetId ?? null] : []),
                    params.presetVersion ?? null,
                    nextRevision,
                    params.modeId,
                );
            });
            tx();
            return { success: true, revision: nextRevision };
        } catch (e: any) {
            console.error('[DatabaseManager] applyModeSettingsMutation failed:', e);
            return { success: false, error: e?.message ?? 'mutation_failed' };
        }
    }

    /**
     * The composite write boundary for template changes and preset resets:
     * the revisioned mode-row mutation AND the wholesale note-section
     * replacement land in ONE transaction or not at all (deleteMode's atomic
     * discipline; createModeWithNoteSections' composite shape). A
     * section-rewrite failure rolls the row mutation back too, so the mode
     * can never be left with new kind/settings but stale or half-rewritten
     * sections — and a retry after a failed attempt re-applies the full
     * change because nothing pre-landed. When `noteSections` is undefined the
     * section tables are untouched (pure settings mutation, still one
     * transaction). Revision/conflict semantics and the three-state preset
     * identity are identical to applyModeSettingsMutation; errors surface as
     * a structured {success:false}, never thrown.
     */
    public applyModeSettingsMutationWithNoteSections(params: {
        modeId: string;
        settingsJson: string;
        userPrompt?: string;
        templateType?: string;
        modeKind?: string;
        name?: string;
        description?: string;
        icon?: string;
        presetId?: string | null;
        presetVersion?: number;
        expectedRevision?: number;
        noteSections?: Array<{ id: string; title: string; description: string; sortOrder: number }>;
    }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            const existing = this.db.prepare('SELECT settings_revision FROM modes WHERE id = ?').get(params.modeId) as { settings_revision?: number } | undefined;
            if (!existing) return { success: false, error: 'mode_not_found' };
            const currentRevision = Number(existing.settings_revision ?? 0);
            if (params.expectedRevision !== undefined && params.expectedRevision !== currentRevision) {
                return { success: false, conflict: true, revision: currentRevision };
            }
            const nextRevision = currentRevision + 1;
            // Three-state preset identity: undefined omits the assignment (the
            // stored column survives verbatim); null binds an explicit clear.
            const presetIdSpecified = params.presetId !== undefined;
            const db = this.db;
            const tx = db.transaction(() => {
                db.prepare(`
                    UPDATE modes
                    SET
                        settings_json = ?,
                        user_prompt = COALESCE(?, user_prompt),
                        template_type = COALESCE(?, template_type),
                        mode_kind = COALESCE(?, mode_kind),
                        name = COALESCE(?, name),
                        description = COALESCE(?, description),
                        icon = COALESCE(?, icon),
                        ${presetIdSpecified ? 'preset_id = ?,' : ''}
                        preset_version = COALESCE(?, preset_version),
                        updated_at = datetime('now'),
                        settings_revision = ?
                    WHERE id = ?
                `).run(
                    params.settingsJson,
                    params.userPrompt ?? null,
                    params.templateType ?? null,
                    params.modeKind ?? null,
                    params.name ?? null,
                    params.description ?? null,
                    params.icon ?? null,
                    ...(presetIdSpecified ? [params.presetId ?? null] : []),
                    params.presetVersion ?? null,
                    nextRevision,
                    params.modeId,
                );
                if (params.noteSections !== undefined) {
                    db.prepare('DELETE FROM mode_note_sections WHERE mode_id = ?').run(params.modeId);
                    for (const section of params.noteSections) {
                        db.prepare(`
                            INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order)
                            VALUES (?, ?, ?, ?, ?)
                        `).run(section.id, params.modeId, section.title, section.description, section.sortOrder);
                    }
                }
            });
            tx();
            return { success: true, revision: nextRevision };
        } catch (e: any) {
            opsLog({ event: 'mode_settings_mutation_with_sections_failed', severity: 'error', properties: { component: 'DatabaseManager', errorClass: opsErrorClass(e) } });
            return { success: false, error: e?.message ?? 'mutation_failed' };
        }
    }

    /**
     * Returns a structured result instead of a silent/void write (mirrors
     * setActiveMode / updateMode / addNoteSection): the `modes:delete` IPC ack
     * resolves with this result, so a deletion that did not land must never
     * read as success to the settings UI. db-unavailable → database_unavailable;
     * a stale/unknown id → mode_not_found WITHOUT deleting anything; a SQL
     * error rolls the whole transaction back and surfaces as {success:false}.
     * Success means every row was actually deleted inside the one transaction.
     */
    public deleteMode(id: string): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        const db = this.db;
        try {
            const hasDocumentLinks = Boolean(
                db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mode_documents'").get(),
            );
            // Never rely on ON DELETE CASCADE alone: foreign-key enforcement
            // may be unavailable on a connection, so document link removal and
            // unlinked-document pruning are explicit and transactional.
            //
            // Errors SURFACE as a structured failure (never thrown, never
            // swallowed): a failed transaction rolls every row back and the
            // IPC handler propagates {success:false} — the settings UI must be
            // able to report and retry a deletion that never landed.
            const documentRepository = hasDocumentLinks ? new ModeDocumentRepository(db) : null;
            const deleteModeTx = db.transaction((): { success: boolean; error?: string } => {
                // A stale/unknown id fails INSIDE the transaction before any
                // destructive statement runs — the destructive mirror of
                // setActiveMode's verify-then-mutate guard: nothing is touched
                // and the caller gets mode_not_found instead of a fabricated
                // success.
                const modeRow = db.prepare('SELECT 1 FROM modes WHERE id = ?').get(id);
                if (!modeRow) return { success: false, error: 'mode_not_found' };
                if (documentRepository) {
                    const linkedDocumentIds = (db.prepare('SELECT document_id FROM mode_documents WHERE mode_id = ?').all(id) as any[])
                        .map((row) => String(row.document_id));
                    db.prepare('DELETE FROM mode_documents WHERE mode_id = ?').run(id);
                    db.prepare('DELETE FROM modes WHERE id = ?').run(id);
                    for (const documentId of linkedDocumentIds) documentRepository.pruneUnlinkedDocument(documentId);
                } else {
                    db.prepare('DELETE FROM modes WHERE id = ?').run(id);
                }
                return { success: true };
            });
            return deleteModeTx();
        } catch (e: any) {
            opsLog({ event: 'mode_delete_failed', severity: 'error', properties: { component: 'DatabaseManager', errorClass: opsErrorClass(e) } });
            return { success: false, error: e?.message ?? 'mode_delete_failed' };
        }
    }

    /**
     * Returns a structured result instead of swallowing the write: mode
     * activation drives session-clear, broadcast, and runtime rebind side
     * effects in the IPC layer, so a failed persistence must surface as
     * {success:false} (mirrors addNoteSection/updateMode). Callers that
     * fire-and-forget may ignore the result; the method itself never throws.
     *
     * A stale/unknown id fails mode_not_found WITHOUT touching the prior
     * active row: the target row is activated FIRST and the others are
     * deactivated only when that landed — the old clear-first order turned a
     * stale id into "no active mode at all" while still reading as success.
     * `null` keeps the legitimate "no active mode" clear semantics.
     */
    public setActiveMode(id: string | null): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            const txn = this.db.transaction((): { success: boolean; error?: string } => {
                if (id) {
                    const result = this.db!.prepare('UPDATE modes SET is_active = 1 WHERE id = ?').run(id);
                    if (result.changes === 0) {
                        return { success: false, error: 'mode_not_found' };
                    }
                    this.db!.prepare('UPDATE modes SET is_active = 0 WHERE id != ?').run(id);
                } else {
                    this.db!.prepare('UPDATE modes SET is_active = 0').run();
                }
                return { success: true };
            });
            return txn();
        } catch (e: any) {
            opsLog({ event: 'mode_activation_failed', severity: 'error', properties: { component: 'DatabaseManager', errorClass: opsErrorClass(e) } });
            return { success: false, error: e?.message ?? 'mode_activation_failed' };
        }
    }

    // ── Note Sections ─────────────────────────────────────────────

    public getNoteSections(modeId: string): any[] {
        if (!this.db) return [];
        try {
            return this.db.prepare(
                'SELECT * FROM mode_note_sections WHERE mode_id = ? ORDER BY sort_order ASC, created_at ASC'
            ).all(modeId);
        } catch (e) {
            console.error('[DatabaseManager] getNoteSections failed:', e);
            return [];
        }
    }

    /**
     * Returns a structured result instead of swallowing the write: template
     * change / preset reset paths replace a mode's note sections wholesale and
     * must surface a failed rewrite instead of reporting success on a
     * half-applied state. Callers that fire-and-forget may ignore the result.
     */
    public addNoteSection(section: { id: string; modeId: string; title: string; description: string; sortOrder: number }): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            this.db.prepare(`
                INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order)
                VALUES (?, ?, ?, ?, ?)
            `).run(section.id, section.modeId, section.title, section.description, section.sortOrder);
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] addNoteSection failed:', e);
            return { success: false, error: e?.message ?? 'note_section_add_failed' };
        }
    }

    /**
     * Returns a structured result instead of swallowing the write (same
     * discipline as addNoteSection): ModesManager propagates it to
     * `modes:update-note-section`, so the renderer's result-inspection must
     * see the truth. Fire-and-forget callers (the section prompt compiler)
     * may ignore the result.
     *
     * All present fields are written by ONE UPDATE statement (a multi-field
     * edit can never commit one field and lose another), and the affected-row
     * count gates success: a stale/unknown id matches zero rows and reports
     * note_section_not_found instead of a fabricated success (setActiveMode's
     * changes()===0 guard, applyModeSettingsMutation's mode_not_found seam).
     */
    public updateNoteSection(id: string, updates: { title?: string; description?: string; sortOrder?: number; compiledPrompt?: string }): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            const assignments: string[] = [];
            const values: Array<string | number> = [];
            if (updates.title !== undefined) { assignments.push('title = ?'); values.push(updates.title); }
            if (updates.description !== undefined) { assignments.push('description = ?'); values.push(updates.description); }
            if (updates.sortOrder !== undefined) { assignments.push('sort_order = ?'); values.push(updates.sortOrder); }
            if (updates.compiledPrompt !== undefined) { assignments.push('compiled_prompt = ?'); values.push(updates.compiledPrompt); }
            if (assignments.length === 0) {
                // Nothing to write — existence still gates success, so a stale
                // id never reports success either way.
                const row = this.db.prepare('SELECT 1 FROM mode_note_sections WHERE id = ?').get(id);
                return row ? { success: true } : { success: false, error: 'note_section_not_found' };
            }
            const result = this.db
                .prepare(`UPDATE mode_note_sections SET ${assignments.join(', ')} WHERE id = ?`)
                .run(...values, id);
            if (result.changes === 0) return { success: false, error: 'note_section_not_found' };
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] updateNoteSection failed:', e);
            return { success: false, error: e?.message ?? 'note_section_update_failed' };
        }
    }

    /** Look up the mode that owns a given note-section id (used by the prompt compiler). */
    public getNoteSectionOwnerMode(sectionId: string): { sectionId: string; modeId: string; title: string; description: string; templateType?: string } | null {
        if (!this.db) return null;
        try {
            const row = this.db.prepare(`
                SELECT s.id as section_id, s.mode_id, s.title, s.description, m.template_type
                FROM mode_note_sections s JOIN modes m ON m.id = s.mode_id
                WHERE s.id = ?
            `).get(sectionId) as any;
            if (!row) return null;
            return { sectionId: row.section_id, modeId: row.mode_id, title: row.title, description: row.description, templateType: row.template_type };
        } catch (e) {
            console.error('[DatabaseManager] getNoteSectionOwnerMode failed:', e);
            return null;
        }
    }

    /**
     * Returns a structured result instead of swallowing the write (same
     * discipline as deleteAllNoteSections): ModesManager propagates it to
     * `modes:delete-note-section` so the settings UI keeps the row on failure
     * instead of silently dropping a section that survived the delete. The
     * affected-row count gates success: removing a stale/unknown id matches
     * zero rows and reports note_section_not_found rather than a fabricated
     * success (mirrors updateNoteSection and deleteMode's stale-id guard).
     */
    public deleteNoteSection(id: string): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            const result = this.db.prepare('DELETE FROM mode_note_sections WHERE id = ?').run(id);
            if (result.changes === 0) return { success: false, error: 'note_section_not_found' };
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] deleteNoteSection failed:', e);
            return { success: false, error: e?.message ?? 'note_section_delete_failed' };
        }
    }

    /**
     * Returns a structured result instead of swallowing the write (same
     * discipline as addNoteSection): a failed bulk delete during a template
     * change / preset reset must not report success on a half-applied state.
     */
    public deleteAllNoteSections(modeId: string): { success: boolean; error?: string } {
        if (!this.db) return { success: false, error: 'database_unavailable' };
        try {
            this.db.prepare('DELETE FROM mode_note_sections WHERE mode_id = ?').run(modeId);
            return { success: true };
        } catch (e: any) {
            console.error('[DatabaseManager] deleteAllNoteSections failed:', e);
            return { success: false, error: e?.message ?? 'note_sections_delete_failed' };
        }
    }

    /**
     * Task 5 — atomic mode duplication write boundary. Inserts the new mode
     * row (always inactive, never builtin, never preset-linked), copies the
     * source mode's note sections onto fresh section ids (carrying
     * compiled_prompt verbatim), and copies the source mode's document LINKS
     * (reusing shared documents byte rows) — all inside ONE throwing
     * transaction. Any failure (including the pinned-document budget check
     * inside the link copy) rolls the whole duplicate back, so a mode can
     * never be left half-copied. Unlike createMode/addNoteSection (which
     * catch/log and convert errors into structured {success:false} results),
     * every statement here throws to the caller; the service/IPC layers
     * convert errors into structured results.
     */
    public duplicateModeWithDocuments(params: {
        sourceModeId: string;
        targetMode: {
            id: string;
            name: string;
            templateType: string;
            userPrompt: string;
            settingsJson?: string;
            modeKind?: string;
            description?: string;
            icon?: string;
        };
        noteSections: Array<{ title: string; description: string; sortOrder: number; compiledPrompt?: string }>;
    }): void {
        if (!this.db) throw new Error('database_unavailable');
        const db = this.db;
        const documentStore = this.getModeDocumentStore();
        const tx = db.transaction(() => {
            db.prepare(`
                INSERT INTO modes (
                    id, name, template_type, user_prompt, is_active,
                    settings_json, preset_id, preset_version, is_builtin, mode_kind,
                    description, icon, updated_at, settings_revision
                )
                VALUES (?, ?, ?, ?, 0, ?, NULL, 0, 0, ?, ?, ?, datetime('now'), 0)
            `).run(
                params.targetMode.id,
                params.targetMode.name,
                params.targetMode.templateType,
                params.targetMode.userPrompt,
                params.targetMode.settingsJson ?? null,
                params.targetMode.modeKind ?? params.targetMode.templateType,
                params.targetMode.description ?? '',
                params.targetMode.icon ?? '',
            );
            params.noteSections.forEach((section, index) => {
                const sectionId = `ns_${crypto.randomUUID()}`;
                db.prepare(`
                    INSERT INTO mode_note_sections (id, mode_id, title, description, sort_order)
                    VALUES (?, ?, ?, ?, ?)
                `).run(sectionId, params.targetMode.id, section.title, section.description, section.sortOrder ?? index);
                if (section.compiledPrompt) {
                    try { db.prepare('UPDATE mode_note_sections SET compiled_prompt = ? WHERE id = ?').run(section.compiledPrompt, sectionId); } catch { /* column may not exist on very old DB */ }
                }
            });
            if (documentStore) {
                const copied = documentStore.duplicateModeDocuments(params.sourceModeId, params.targetMode.id);
                if (copied.ok === false) {
                    const error = new Error(copied.error.message);
                    (error as any).code = copied.error.code;
                    throw error;
                }
            }
        });
        tx();
    }

    // ============================================
    // System KV Store (app_state)
    // ============================================

    public getAppState(key: string): string | null {
        if (!this.db) return null;
        try {
            const stmt = this.db.prepare('SELECT value FROM app_state WHERE key = ?');
            const row = stmt.get(key) as { value: string } | undefined;
            return row ? row.value : null;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to get app_state for key: ${key}`, error);
            return null;
        }
    }

    public setAppState(key: string, value: string): void {
        if (!this.db) return;
        try {
            const stmt = this.db.prepare('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)');
            stmt.run(key, value);
        } catch (error) {
            console.error(`[DatabaseManager] Failed to set app_state for key: ${key}`, error);
        }
    }

    public deleteAppState(key: string): void {
        if (!this.db) return;
        try {
            const stmt = this.db.prepare('DELETE FROM app_state WHERE key = ?');
            stmt.run(key);
        } catch (error) {
            console.error(`[DatabaseManager] Failed to delete app_state for key: ${key}`, error);
        }
    }

    /**
     * One-time migration: Copy existing BLOB embeddings into vec0 virtual tables.
     */
    private migrateExistingEmbeddings(): void {
        if (!this.db) return;

        // Migrate chunk embeddings
        try {
            const chunkRows = this.db.prepare(
                'SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL'
            ).all() as any[];

            if (chunkRows.length > 0) {
                const insert = this.db.prepare(
                    'INSERT OR IGNORE INTO vec_chunks(chunk_id, embedding) VALUES (?, ?)'
                );
                const migrateAll = this.db.transaction(() => {
                    for (const row of chunkRows) {
                        try {
                            insert.run(row.id, row.embedding);
                        } catch (err) {
                            // On mismatch (e.g. mixed 768 and 3072 dims), nullify to re-embed later
                            this.db.prepare('UPDATE chunks SET embedding = NULL WHERE id = ?').run(row.id);
                        }
                    }
                });
                migrateAll();
                console.log(`[DatabaseManager] Migrated ${chunkRows.length} chunk embeddings to vec_chunks`);
            }
        } catch (e) {
            console.error('[DatabaseManager] Failed to migrate chunk embeddings:', e);
        }

        // Migrate summary embeddings
        try {
            const summaryRows = this.db.prepare(
                'SELECT id, embedding FROM chunk_summaries WHERE embedding IS NOT NULL'
            ).all() as any[];

            if (summaryRows.length > 0) {
                const insert = this.db.prepare(
                    'INSERT OR IGNORE INTO vec_summaries(summary_id, embedding) VALUES (?, ?)'
                );
                const migrateAll = this.db.transaction(() => {
                    for (const row of summaryRows) {
                        try {
                            insert.run(row.id, row.embedding);
                        } catch (err) {
                            this.db.prepare('UPDATE chunk_summaries SET embedding = NULL WHERE id = ?').run(row.id);
                        }
                    }
                });
                migrateAll();
                console.log(`[DatabaseManager] Migrated ${summaryRows.length} summary embeddings to vec_summaries`);
            }
        } catch (e) {
            console.error('[DatabaseManager] Failed to migrate summary embeddings:', e);
        }
    }

    /**
     * Known embedding dimension tiers.
     * Used by the v8 migration, delete operations, and table provisioning.
     * When a new provider dimension is encountered at runtime, ensureVecTableForDim() handles it.
     */
    public static readonly KNOWN_DIMS: readonly number[] = [768, 1536, 3072];

    /** Cache: dimensions for which vec0 tables have already been verified/created this session. */
    private ensuredDims = new Set<number>();

    /**
     * Lazily create a per-dimension vec0 table pair if not already present.
     * Called by v8 migration and at runtime when a new embedding dimension is first seen.
     * Uses an in-memory cache to avoid redundant CREATE TABLE IF NOT EXISTS on every insert.
     */
    public ensureVecTableForDim(dim: number): void {
        if (this.ensuredDims.has(dim)) return; // Already verified this session
        if (!this.db) return;
        // Guard against SQL injection: dim must be a positive integer
        if (!Number.isInteger(dim) || dim <= 0 || dim > 100_000) {
            console.error(`[DatabaseManager] Invalid dimension for vec0 table: ${dim}`);
            return;
        }
        try {
            this.db.exec(`
                CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks_${dim} USING vec0(
                    chunk_id INTEGER PRIMARY KEY,
                    embedding float[${dim}]
                );
            `);
            this.db.exec(`
                CREATE VIRTUAL TABLE IF NOT EXISTS vec_summaries_${dim} USING vec0(
                    summary_id INTEGER PRIMARY KEY,
                    embedding float[${dim}]
                );
            `);
            this.ensuredDims.add(dim);
            console.log(`[DatabaseManager] Ensured vec0 tables for dim=${dim}`);
        } catch (e) {
            console.error(`[DatabaseManager] Failed to create vec0 tables for dim=${dim}:`, e);
        }
    }

    /**
     * Enumerate every embedding dimension that actually has a vec0 table, unioned
     * with KNOWN_DIMS. Used by delete/clear paths so they cover dims provisioned
     * at runtime via ensureVecTableForDim() — not just the static KNOWN_DIMS list.
     *
     * Without this, a provider that introduced a dimension outside KNOWN_DIMS (e.g.
     * a future model at 1024d) would have its rows created on insert but NEVER
     * deleted, orphaning vec0 rows on re-index/fallback.
     */
    public getExistingVecDims(): number[] {
        const dims = new Set<number>(DatabaseManager.KNOWN_DIMS);
        if (!this.db) return [...dims];
        try {
            const rows = this.db.prepare(
                `SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'vec_chunks_%'`
            ).all() as { name: string }[];
            for (const r of rows) {
                const m = r.name.match(/^vec_chunks_(\d+)$/);
                if (m) dims.add(Number(m[1]));
            }
        } catch (e) {
            console.warn('[DatabaseManager] getExistingVecDims failed; falling back to KNOWN_DIMS:', e);
        }
        return [...dims];
    }

    /**
     * Check if sqlite-vec is available (any per-dimension vec0 table must exist)
     */
    public hasVecExtension(): boolean {
        if (!this.db) return false;
        try {
            // Check the most common dimension (Ollama 768); any may suffice
            this.db.prepare("SELECT count(*) FROM vec_chunks_768 LIMIT 1").get();
            return true;
        } catch (e) {
            return false;
        }
    }

    // ============================================
    // Public API
    // ============================================

    /**
     * Expose the raw database instance for external managers (e.g. the modes stores).
     */
    public getDb(): Database.Database | null {
        return this.db;
    }

    /** Path to the SQLite database file on disk. Used by worker threads. */
    public getDbPath(): string {
        return this.dbPath;
    }

    /**
     * Composition root for the shared mode-document store (Task 3): lazily
     * binds the production DB handle to the deduped document
     * repository/store. The DB handle is assigned exactly once in init() and
     * never reopened, so the memoized store stays valid for the process
     * lifetime. Returns null while the DB is unavailable so retrieval callers
     * degrade gracefully instead of throwing.
     */
    private modeDocumentStore: ModeDocumentStore | null = null;
    public getModeDocumentStore(): ModeDocumentStore | null {
        if (this.modeDocumentStore) return this.modeDocumentStore;
        if (!this.db) return null;
        try {
            this.modeDocumentStore = new ModeDocumentStore(new ModeDocumentRepository(this.db));
        } catch (e) {
            opsLog({ event: 'mode_document_store_init_failed', severity: 'error', properties: { component: 'DatabaseManager', errorClass: opsErrorClass(e) } });
            return null;
        }
        return this.modeDocumentStore;
    }

    /**
     * Resolved sqlite-vec extension path (without platform file suffix).
     * Used by worker threads that open their own DB connection.
     */
    public getExtPath(): string {
        return this.resolvedExtPath;
    }

    public saveMeeting(meeting: Meeting, startTimeMs: number, durationMs: number) {
        if (!this.db) {
            console.error('[DatabaseManager] DB not initialized');
            return;
        }

        const insertMeeting = this.db.prepare(`
            INSERT OR REPLACE INTO meetings (id, title, start_time, duration_ms, summary_json, created_at, calendar_event_id, source, is_processed, summary_status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        const insertTranscript = this.db.prepare(`
            INSERT INTO transcripts (meeting_id, speaker, content, timestamp_ms, end_timestamp_ms)
            VALUES (?, ?, ?, ?, ?)
        `);

        const insertInteraction = this.db.prepare(`
            INSERT INTO ai_interactions (meeting_id, type, timestamp, user_query, ai_response, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?)
        `);

        // Idempotency: the meetings row uses INSERT OR REPLACE, but transcripts
        // and ai_interactions are append-only with autoincrement ids, so a second
        // saveMeeting() for the same id (the normal flow: stopMeeting writes a
        // placeholder snapshot, then processAndSaveMeeting writes the final one —
        // see MeetingPersistence) would APPEND a duplicate copy of every child
        // row. Recovery re-saves and RAG reprocessing would then read doubled
        // transcripts. Clearing the existing children inside the same transaction
        // before re-inserting makes saveMeeting idempotent for a given meeting id.
        const deleteTranscripts = this.db.prepare(`DELETE FROM transcripts WHERE meeting_id = ?`);
        const deleteInteractions = this.db.prepare(`DELETE FROM ai_interactions WHERE meeting_id = ?`);

        const summaryJson = JSON.stringify({
            legacySummary: meeting.summary,
            detailedSummary: meeting.detailedSummary
        });

        const runTransaction = this.db.transaction(() => {
            // 1. Insert Meeting
            insertMeeting.run(
                meeting.id,
                meeting.title,
                startTimeMs,
                durationMs,
                summaryJson,
                meeting.date, // Using the ISO string as created_at for sorting simply
                meeting.calendarEventId || null,
                meeting.source || 'manual',
                meeting.isProcessed ? 1 : 0,
                meeting.summaryStatus || (meeting.isProcessed ? 'completed' : 'queued')
            );

            // 2. Insert Transcript
            // Clear any prior child rows for this meeting first so re-saving the
            // same meeting id (placeholder → final) does not duplicate them.
            deleteTranscripts.run(meeting.id);
            if (meeting.transcript) {
                for (const segment of meeting.transcript) {
                    insertTranscript.run(
                        meeting.id,
                        segment.speaker,
                        segment.text,
                        segment.timestamp,
                        typeof segment.endTimestamp === 'number' ? segment.endTimestamp : null
                    );
                }
            }

            // 3. Insert Interactions
            deleteInteractions.run(meeting.id);
            if (meeting.usage) {
                for (const usage of meeting.usage) {
                    let metadata = null;
                    if (usage.items) {
                        metadata = JSON.stringify(usage.items);
                    } else if (usage.type === 'followup_questions' && usage.answer) {
                        // Sometimes answer is the array for questions, or we store it in metadata
                        // In intelligence manager we pushed: { type: 'followup_questions', answer: fullQuestions }
                        // Let's store that 'answer' (array) in metadata for this type
                        if (Array.isArray(usage.answer)) {
                            metadata = JSON.stringify(usage.answer);
                        }
                    }

                    // Normalization
                    const answerText = Array.isArray(usage.answer) ? null : usage.answer || null;
                    const queryText = usage.question || null;

                    insertInteraction.run(
                        meeting.id,
                        usage.type,
                        usage.timestamp,
                        queryText,
                        answerText,
                        metadata
                    );
                }
            }
        });

        try {
            runTransaction();
            console.log(`[DatabaseManager] Successfully saved meeting ${meeting.id}`);
        } catch (err) {
            console.error(`[DatabaseManager] Failed to save meeting ${meeting.id}`, err);
            throw err;
        }
    }

    public updateMeetingTitle(id: string, title: string): boolean {
        if (!this.db) return false;
        try {
            const stmt = this.db.prepare('UPDATE meetings SET title = ? WHERE id = ?');
            const info = stmt.run(title, id);
            return info.changes > 0;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to update title for meeting ${id}:`, error);
            return false;
        }
    }

    public updateSummaryStatus(id: string, status: SummaryStatus): boolean {
        if (!this.db) return false;
        try {
            const allowed = new Set(['queued', 'chunking', 'summarizing_chunks', 'reducing', 'validating', 'completed', 'failed']);
            if (!allowed.has(status)) return false;
            const info = this.db.prepare('UPDATE meetings SET summary_status = ? WHERE id = ?').run(status, id);
            return info.changes > 0;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to update summary status for meeting ${id}:`, error);
            return false;
        }
    }

    public getMeetingsWithSummaryStatus(status: SummaryStatus): Array<{ id: string; title: string; summaryStatus: SummaryStatus; date: string }> {
        if (!this.db) return [];
        try {
            const rows = this.db.prepare('SELECT id, title, created_at, summary_status FROM meetings WHERE summary_status = ? ORDER BY created_at DESC').all(status) as Array<{ id: string; title: string; created_at: string; summary_status: SummaryStatus }>;
            return rows.map(row => ({ id: row.id, title: row.title, date: row.created_at, summaryStatus: row.summary_status }));
        } catch (error) {
            console.error(`[DatabaseManager] Failed to get meetings with summary status ${status}:`, error);
            return [];
        }
    }

    public updateMeetingSummary(id: string, updates: { overview?: string, actionItems?: string[], keyPoints?: string[], actionItemsTitle?: string, keyPointsTitle?: string }): boolean {
        if (!this.db) return false;

        try {
            // 1. Get current summary_json
            const row = this.db.prepare('SELECT summary_json FROM meetings WHERE id = ?').get(id) as any;
            if (!row) return false;

            const existingData = JSON.parse(row.summary_json || '{}');
            const currentDetailed = existingData.detailedSummary || {};

            // 2. Merge updates
            const newDetailed = {
                ...currentDetailed,
                ...updates
            };

            // Should likely filter out undefined updates if spread doesn't handle them how we want,
            // but spread over undefined is fine. We want to overwrite if provided.
            // If updates.overview is empty string, it overwrites.
            // If updates.overview is undefined, we use ...updates trick:
            // Actually spread only includes own enumerable properties. If I pass { overview: "new" }, it works.

            // However, we need to be careful not to wipe legacySummary if it exists
            const newData = {
                ...existingData,
                detailedSummary: newDetailed
            };

            const jsonStr = JSON.stringify(newData);

            // 3. Write back
            const stmt = this.db.prepare('UPDATE meetings SET summary_json = ? WHERE id = ?');
            const info = stmt.run(jsonStr, id);
            return info.changes > 0;

        } catch (error) {
            console.error(`[DatabaseManager] Failed to update summary for meeting ${id}:`, error);
            return false;
        }
    }

    /**
     * Replace the entire detailedSummary blob (used by regenerate-notes). Preserves any
     * sibling keys in summary_json (e.g. legacy fields). Also updates the title column when
     * the new summary carries one. summary_status is set to the provided value.
     */
    public replaceDetailedSummary(id: string, detailedSummary: Meeting['detailedSummary'], opts?: { title?: string; summaryStatus?: SummaryStatus }): boolean {
        if (!this.db) return false;
        try {
            const row = this.db.prepare('SELECT summary_json FROM meetings WHERE id = ?').get(id) as any;
            if (!row) return false;
            const existingData = JSON.parse(row.summary_json || '{}');
            const newData = { ...existingData, detailedSummary };
            const jsonStr = JSON.stringify(newData);
            if (opts?.title && opts?.summaryStatus) {
                const info = this.db.prepare('UPDATE meetings SET summary_json = ?, title = ?, summary_status = ? WHERE id = ?').run(jsonStr, opts.title, opts.summaryStatus, id);
                return info.changes > 0;
            }
            if (opts?.summaryStatus) {
                const info = this.db.prepare('UPDATE meetings SET summary_json = ?, summary_status = ? WHERE id = ?').run(jsonStr, opts.summaryStatus, id);
                return info.changes > 0;
            }
            const info = this.db.prepare('UPDATE meetings SET summary_json = ? WHERE id = ?').run(jsonStr, id);
            return info.changes > 0;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to replace detailed summary for meeting ${id}:`, error);
            return false;
        }
    }

    /**
     * Persist the per-meeting speaker rename map into detailedSummary.speakerLabels.
     * Additive: never touches transcript rows or other summary fields.
     */
    public updateSpeakerLabels(id: string, speakerLabels: Record<string, string>): boolean {
        if (!this.db) return false;
        try {
            const row = this.db.prepare('SELECT summary_json FROM meetings WHERE id = ?').get(id) as any;
            if (!row) return false;
            const existingData = JSON.parse(row.summary_json || '{}');
            // Preserve whatever detailedSummary shape exists (V3, legacy, or none). When it is
            // absent we attach labels to a minimal object WITHOUT inventing empty
            // actionItems/keyPoints arrays that the renderer would treat as "processed but
            // empty" — labels alone is a safe additive blob a later summarize will merge into.
            const currentDetailed = existingData.detailedSummary;
            const newDetailed = currentDetailed && typeof currentDetailed === 'object'
                ? { ...currentDetailed, speakerLabels }
                : { speakerLabels };
            const newData = { ...existingData, detailedSummary: newDetailed };
            const info = this.db.prepare('UPDATE meetings SET summary_json = ? WHERE id = ?').run(JSON.stringify(newData), id);
            return info.changes > 0;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to update speaker labels for meeting ${id}:`, error);
            return false;
        }
    }

    public getRecentMeetings(limit: number = 50): Meeting[] {
        if (!this.db) return [];

        const stmt = this.db.prepare(`
            SELECT * FROM meetings
            ORDER BY created_at DESC
            LIMIT ?
        `);

        const rows = stmt.all(limit) as any[];

        return rows.map(row => {
            const summaryData = JSON.parse(row.summary_json || '{}');

            // Format duration string if needed, but we typically store ms
            // Let's recreate the 'duration' string "MM:SS" from duration_ms
            const minutes = Math.floor(row.duration_ms / 60000);
            const seconds = Math.floor((row.duration_ms % 60000) / 1000);
            const durationStr = `${minutes}:${seconds.toString().padStart(2, '0')}`;

            return {
                id: row.id,
                title: row.title,
                date: row.created_at, // Use the stored ISO string
                duration: durationStr,
                summary: summaryData.legacySummary || '',
                detailedSummary: summaryData.detailedSummary,
                calendarEventId: row.calendar_event_id,
                source: row.source as any,
                summaryStatus: row.summary_status as SummaryStatus | undefined,
                // We don't load full transcript/usage for list view to keep it light
                transcript: [] as any[],
                usage: [] as any[]
            };
        });
    }

    public getMeetingDetails(id: string): Meeting | null {
        if (!this.db) return null;

        const meetingStmt = this.db.prepare('SELECT * FROM meetings WHERE id = ?');
        const meetingRow = meetingStmt.get(id) as any;

        if (!meetingRow) return null;

        // Get Transcript
        const transcriptStmt = this.db.prepare('SELECT * FROM transcripts WHERE meeting_id = ? ORDER BY timestamp_ms ASC');
        const transcriptRows = transcriptStmt.all(id) as any[];

        // Get Usage
        const usageStmt = this.db.prepare('SELECT * FROM ai_interactions WHERE meeting_id = ? ORDER BY timestamp ASC');
        const usageRows = usageStmt.all(id) as any[];

        // Reconstruct
        const summaryData = JSON.parse(meetingRow.summary_json || '{}');
        const minutes = Math.floor(meetingRow.duration_ms / 60000);
        const seconds = Math.floor((meetingRow.duration_ms % 60000) / 1000);
        const durationStr = `${minutes}:${seconds.toString().padStart(2, '0')}`;

        const transcript = transcriptRows.map(row => ({
            speaker: row.speaker,
            text: row.content,
            timestamp: row.timestamp_ms,
            ...(typeof row.end_timestamp_ms === 'number' ? { endTimestamp: row.end_timestamp_ms } : {})
        }));

        const usage = usageRows.map(row => {
            let items: string[] | undefined;
            let answer = row.ai_response;

            if (row.metadata_json) {
                try {
                    const parsed = JSON.parse(row.metadata_json);
                    if (Array.isArray(parsed)) {
                        items = parsed;
                        // Special case: for 'followup_questions', earlier we treated 'answer' as the array in memory
                        // UI expects appropriate field. If type is 'followup_questions', usually answer is null and items has the questions.
                    }
                } catch (e) { console.warn('[DatabaseManager] Failed to parse metadata_json for interaction:', row?.id, e); }
            }

            return {
                type: row.type,
                timestamp: row.timestamp,
                question: row.user_query,
                answer: answer,
                items: items
            };
        });

        return {
            id: meetingRow.id,
            title: meetingRow.title,
            date: meetingRow.created_at,
            duration: durationStr,
            summary: summaryData.legacySummary || '',
            detailedSummary: summaryData.detailedSummary,
            calendarEventId: meetingRow.calendar_event_id,
            source: meetingRow.source,
            summaryStatus: meetingRow.summary_status as SummaryStatus | undefined,
            transcript: transcript,
            usage: usage
        };
    }

    public deleteMeeting(id: string): boolean {
        if (!this.db) return false;

        try {
            const stmt = this.db.prepare('DELETE FROM meetings WHERE id = ?');
            const info = stmt.run(id);
            console.log(`[DatabaseManager] Deleted meeting ${id}. Changes: ${info.changes}`);
            return info.changes > 0;
        } catch (error) {
            console.error(`[DatabaseManager] Failed to delete meeting ${id}:`, error);
            return false;
        }
    }

    public getUnprocessedMeetings(): Meeting[] {
        if (!this.db) return [];

        // is_processed = 0 means false
        const stmt = this.db.prepare(`
            SELECT * FROM meetings
            WHERE is_processed = 0
            ORDER BY created_at DESC
        `);

        const rows = stmt.all() as any[];

        return rows.map(row => {
            // Reconstruct minimal meeting object for processing
            // We mainly need ID to fetch transcripts later
            const summaryData = JSON.parse(row.summary_json || '{}');
            const minutes = Math.floor(row.duration_ms / 60000);
            const seconds = Math.floor((row.duration_ms % 60000) / 1000);
            const durationStr = `${minutes}:${seconds.toString().padStart(2, '0')}`;

            return {
                id: row.id,
                title: row.title,
                date: row.created_at,
                duration: durationStr,
                summary: summaryData.legacySummary || '',
                detailedSummary: summaryData.detailedSummary,
                calendarEventId: row.calendar_event_id,
                source: row.source,
                isProcessed: false,
                summaryStatus: row.summary_status as SummaryStatus | undefined,
                transcript: [] as any[], // Fetched separately via getMeetingDetails or manually if needed
                usage: [] as any[]
            };
        });
    }

    public clearAllData(): boolean {
        if (!this.db) return false;

        try {
            // Clear all tables atomically (order matters due to foreign keys,
            // but SQLite handles cascades). Using a transaction ensures we never
            // end up in a half-cleared state if one statement fails.
            this.db.transaction(() => {
                this.db!.exec('DELETE FROM embedding_queue');
                this.db!.exec('DELETE FROM chunk_summaries');
                this.db!.exec('DELETE FROM chunks');
                this.db!.exec('DELETE FROM ai_interactions');
                this.db!.exec('DELETE FROM transcripts');
                this.db!.exec('DELETE FROM meetings');
            })();

            console.log('[DatabaseManager] All data cleared from database.');
            return true;
        } catch (error) {
            console.error('[DatabaseManager] Failed to clear all data:', error);
            return false;
        }
    }

    public seedDemoMeeting() {
        if (!this.db) return;

        // Check if demo meeting already exists
        const existing = this.db.prepare('SELECT id FROM meetings WHERE id = ?').get('demo-meeting');
        if (existing) {
            console.log('[DatabaseManager] Demo meeting already exists, skipping seed.');
            return;
        }

        // Do NOT flush all meetings. Preserving user data is critical.
        // If we really need to clean up old demo data, we should delete only that ID.
        // this.deleteMeeting('demo-meeting'); // Optional safety if we wanted to force update

        const demoId = 'demo-meeting';

        // Set date to today 9:30 AM
        const today = new Date();
        today.setHours(9, 30, 0, 0);

        const durationMs = 300000; // 5 min

        const summaryMarkdown = `# Overview

Iago is a real-time AI meeting assistant designed to help you stay focused, informed, and fast-moving during calls. Get live insights while you speak, instant answers to questions, and structured notes after every meeting.

# Getting Started

### Start a Session
Click **Start Session** from the dashboard.
Join a scheduled meeting and start directly from the meeting notification.

### During a Meeting
- Use the **five quick action buttons** for real-time assistance
- Show or hide Iago at any time:
  - **Mac**: Cmd + B
  - **Windows**: Ctrl + B
- Move the widget anywhere on your screen by hovering over the top pill and dragging

# Main Features

## Five Quick Action Buttons
- **What to answer**: Instantly generates a context-aware response to the current topic.
- **Clarify**: Asks a targeted, senior-level clarifying question to establish constraints.
- **Recap**: Generates a comprehensive summary of the conversation so far.
- **Follow Up Question**: Suggests strategic questions you can ask to drive the conversation.
- **Answer**: Manually trigger a response or use voice input to ask specific questions.

## Meeting Insights (Launcher)
- **Smart Note Taking**: Automatically captures key points, action items, and structured summaries.
- **Summary**: A concise high-level brief of the entire meeting.
- **Transcript**: Full real-time speech-to-text transcript, available during and after the call.
- **Usage**: Track your interaction history and see how Iago assisted you.

## Live Insights
Click **Live Insights** during a call to view:
- Real-time questions and prompts
- Detected keywords and topics
- Context-aware suggestions based on the conversation
- Click any insight to get an instant response.

## AI Chat
- Type your question and press **Enter** or click **Submit**
- Enable **Smart Mode** for advanced reasoning and coding assistance

## Screenshots
- **Full Screen Screenshot**: Cmd + H
- **Selective Screenshot**: Cmd + Shift + H

# Making the Most of Iago

### Modes & Documents
Create a Mode for the session you're in and add its documents (specs, briefs, notes) so answers stay grounded in that material. Open the **Modes** panel in the launcher to set one up.

### Language Preferences
Go to **Settings → Language Preferences** to:
- Change input and output language
- Enable real-time translation during calls

### Undetectability
Unlock the **Undetectability** add-on to keep Iago invisible during screen sharing.

# Interface Basics

- **Dashboard**: Start meetings and view recent activity
- **Start Session**: Begin a new meeting instantly
- **Settings**: Configure API keys, language, and visibility
- **History**: Review past meetings, notes, and transcripts

# API Setup

1. Open **Settings**
2. Scroll to **Credentials**
3. Add your API keys:
   - **Gemini**
   - **Groq**
4. To enable real-time transcription, select the location of your **Google Cloud service account JSON file**.

If you don’t already have one, follow the steps below to create it.

# Creating a Google Speech-to-Text Service Account

## 1. Create or Select a Project
- Open **Google Cloud Console**
- Create a new project or select an existing one
- Ensure billing is enabled

## 2. Enable Speech-to-Text API
- Go to **APIs & Services → Library**
- Enable **Speech-to-Text API**

## 3. Create a Service Account
- Navigate to **IAM & Admin → Service Accounts**
- Click **Create Service Account**
- **Name**: iago-stt
- **Description**: optional

## 4. Assign Permissions
- Grant the following role: **Speech-to-Text User** (\`roles/speech.client\`)

## 5. Create a JSON Key
- Open the service account
- Go to **Keys → Add Key → Create new key**
- Select **JSON**
- Download the file

**Once downloaded, return to Settings → Credentials in Iago and select this file to complete setup.**

# Free Google Cloud Credit (New Users)

New Google Cloud accounts receive **$300 in free credits**, valid for 90 days.

To activate:
1. Visit [cloud.google.com](https://cloud.google.com)
2. Click **Get started for free**
3. Sign in with a Google account
4. Add billing details (card required)
5. Activate the free trial

The credit can be used for Speech-to-Text and is sufficient for extended testing and regular usage.

# Support

Use Settings for setup and keep credentials local.`;

        const demoMeeting: Meeting = {
            id: demoId,
            title: "Iago Demo & Guide",
            date: today.toISOString(),
            duration: "5:00",
            summary: "Complete guide to using Iago - your real-time AI meeting assistant.",
            detailedSummary: {
                overview: summaryMarkdown,
                actionItems: [],
                keyPoints: []
            },
            transcript: [
                { speaker: 'interviewer', text: "Welcome to Iago! Let me show you how it works.", timestamp: 0 },
                { speaker: 'user', text: "Thanks! I'm excited to try it out.", timestamp: 5000 },
                { speaker: 'interviewer', text: "You have 5 quick action buttons. 'What to answer' listens to the conversation and suggests what you should say.", timestamp: 10000 },
                { speaker: 'user', text: "That sounds helpful for interviews.", timestamp: 18000 },
                { speaker: 'interviewer', text: "Check out the 'How to Use' section in the notes for API setup instructions.", timestamp: 20000 },
                { speaker: 'interviewer', text: "'Clarify' asks a targeted question to get missing constraints. 'Recap' summarizes the entire conversation so far.", timestamp: 22000 },
                { speaker: 'user', text: "What about the other buttons?", timestamp: 30000 },
                { speaker: 'interviewer', text: "'Follow Up Questions' suggests questions you can ask. 'Answer' lets you speak a question and get an instant response.", timestamp: 35000 },
                { speaker: 'user', text: "Can I take screenshots during calls?", timestamp: 45000 },
                { speaker: 'interviewer', text: "Yes! Press Cmd+H for full screen or Cmd+Shift+H to select an area. The AI will analyze it and help you.", timestamp: 50000 },
                { speaker: 'user', text: "How do I hide Iago during screen share?", timestamp: 60000 },
                { speaker: 'interviewer', text: "Press Cmd+B to toggle visibility anytime. You can also enable undetectable mode in settings.", timestamp: 65000 },
                { speaker: 'user', text: "This is amazing. What happens after the call?", timestamp: 75000 },
                { speaker: 'interviewer', text: "You get detailed meeting notes with action items, key points, full transcript, and a log of all AI interactions.", timestamp: 80000 }
            ],
            usage: [
                { type: 'assist', timestamp: 15000, question: 'What features does Iago have?', answer: 'Iago offers 5 quick action buttons, screenshot analysis, real-time transcription, and comprehensive meeting notes.' },
                { type: 'followup', timestamp: 40000, question: 'How do the action buttons work?', answer: 'Each button serves a specific purpose: suggest answers, clarify questions, recap conversations, generate follow-up questions, or get instant voice-to-answer responses.' }
            ],
            isProcessed: true
        };

        this.saveMeeting(demoMeeting, today.getTime(), durationMs);
        console.log('[DatabaseManager] Seeded demo meeting.');
    }
}
