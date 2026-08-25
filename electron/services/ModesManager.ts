import * as crypto from 'crypto';
import { DatabaseManager } from '../db/DatabaseManager';
import { ModeContextRetriever } from './ModeContextRetriever';
import type { EmbeddingPipeline } from '../rag/EmbeddingPipeline';
import type { ModeRetrievedContext } from './modes/ModeHybridRetriever';
import type { ActiveModeInfo } from '../llm/modeProfiles';
import {
    buildPinnedModeDocumentsBlock,
} from './modes/ModeDocumentPrompt';
import { buildActiveModeUserPromptBlock } from './context/PromptAssembler';
import {
    MODE_GENERAL_PROMPT,
    MODE_LOOKING_FOR_WORK_PROMPT,
    MODE_SALES_PROMPT,
    MODE_RECRUITING_PROMPT,
    MODE_TEAM_MEET_PROMPT,
    MODE_LECTURE_PROMPT,
    MODE_TECHNICAL_INTERVIEW_PROMPT,
    SHARED_MODE_PREFIX,
    SHARED_MODE_PREFIX_SHORT,
} from '../llm/prompts';
import { ModePresetService } from './modes/ModePresetService';
import { FACTORY_MODE_PRESETS } from './modes/factoryModePresets';
import type { ModeRuntimeSnapshot } from './modes/ModeRuntimeAdapter';
import { compileSavedDynamicActionTriggers, normalizeModeSettings, type DynamicActionCompileWarning, type ModeSettings } from './modes/ModeSettings';
import { classifyLegacyModeRow, modeKindToTemplateType, normalizeModeKind, type ModeKind } from './modes/ModeKind';
import type { ModeDocument, ModeDocumentSourceKind } from './modes/ModeDocumentTypes';
import type { ModeDocumentStore } from './modes/ModeDocumentStore';

// ── Live-verification runtime seam (modes/profile unification, Task 10) ─────
// esbuild bundles a PRIVATE copy of this module into every dist-electron entry
// point (IntelligenceEngine.js included), so a probe script cannot inject a
// ModesManager from outside — a guarded globalThis channel is the only seam
// that reaches the SAME bundled copy the live answer path reads. Production
// never sets it; scripts/verify-modes-live-pipeline.mjs sets it BEFORE driving
// the engine (see the mode runtime read paths below). While set, mode runtime
// reads and the mode document store (pin/delete/index/prewarm APIs) route
// through the injected deps; only mode-row and note-section writes still hit
// DatabaseManager directly.
export interface ModesRuntimeDatabasePort {
    getModes(): any[];
    getActiveMode(): any | null;
    getNoteSections(modeId: string): any[];
}

export interface ModesLiveRuntimeDeps {
    database: ModesRuntimeDatabasePort;
    /** Injected temp document store (ModeContextRetriever constructor DI). */
    documentStore?: ModeDocumentStore;
    /** Optional pre-built retriever wrapping that store (lets the verifier also observe queries). */
    retriever?: ModeContextRetriever;
}

function liveRuntimeDeps(): ModesLiveRuntimeDeps | null {
    const deps = (globalThis as { __iagoModesLiveRuntimeDeps?: unknown }).__iagoModesLiveRuntimeDeps;
    if (!deps || typeof deps !== 'object') return null;
    const database = (deps as ModesLiveRuntimeDeps).database;
    if (!database || typeof database.getModes !== 'function' || typeof database.getActiveMode !== 'function' || typeof database.getNoteSections !== 'function') return null;
    return deps as ModesLiveRuntimeDeps;
}

export type ModeTemplateType =
    | 'general'
    | 'looking-for-work'
    | 'sales'
    | 'recruiting'
    | 'team-meet'
    | 'lecture'
    | 'technical-interview'
    | 'dnd-dm-helper';

export interface Mode {
    id: string;
    name: string;
    templateType: ModeTemplateType;
    /** The mode's saved user prompt (always pinned into live answers). */
    userPrompt: string;
    isActive: boolean;
    createdAt: string;
    modeKind?: ModeKind;
    /**
     * Durable factory-ownership marker (classifyLegacyModeRow: stable id or
     * preset_id+is_builtin metadata) — the Modes settings page keys its
     * delete protection on this, NOT on the display name.
     */
    isBuiltin?: boolean;
    description?: string;
    icon?: string;
    settingsRevision?: number;
}

export interface ModeNoteSection {
    id: string;
    modeId: string;
    title: string;
    description: string;
    sortOrder: number;
    createdAt: string;
    /** AI-compiled extraction instruction for this section (cached). Empty = use title+description. */
    compiledPrompt?: string;
}

const TEMPLATE_SYSTEM_PROMPTS: Record<ModeTemplateType, string> = {
    // General = universal adaptive copilot (own prompt, not technical interview)
    general: MODE_GENERAL_PROMPT,
    'technical-interview': MODE_TECHNICAL_INTERVIEW_PROMPT,

    'looking-for-work': MODE_LOOKING_FOR_WORK_PROMPT,
    sales: MODE_SALES_PROMPT,
    recruiting: MODE_RECRUITING_PROMPT,
    'team-meet': MODE_TEAM_MEET_PROMPT,
    lecture: MODE_LECTURE_PROMPT,
    'dnd-dm-helper': FACTORY_MODE_PRESETS.find(preset => preset.id === 'dnd-dm-helper')!.settings.systemPrompt,
};

// Startup invariant: every MODE_*_PROMPT must begin with one of the two shared
// prefixes so getActiveModeSystemPrompt() can strip duplicated tokens.
// If a future template diverges, we silently regress to shipping ~1.6K duplicate
// tokens per request. Warn loudly here instead so the regression is caught at
// app launch, not by a prod cost spike.
for (const [templateType, prompt] of Object.entries(TEMPLATE_SYSTEM_PROMPTS)) {
    if (!prompt.startsWith(SHARED_MODE_PREFIX) && !prompt.startsWith(SHARED_MODE_PREFIX_SHORT)) {
        console.warn(
            `[ModesManager] WARN: MODE template '${templateType}' does not start with ` +
            `SHARED_MODE_PREFIX or SHARED_MODE_PREFIX_SHORT. Token deduplication will fall ` +
            `back to sending the full template — duplicate-token regression. See prompts.ts.`
        );
    }
}

export function encodeModeContextPayload(value: unknown): string {
    return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function rowToMode(row: any): Mode {
    const modeKind = normalizeModeKind(row.mode_kind ?? row.template_type);
    return {
        id: row.id,
        name: row.name,
        templateType: (row.template_type ?? modeKindToTemplateType(modeKind)) as ModeTemplateType,
        userPrompt: row.user_prompt ?? '',
        isActive: row.is_active === 1,
        createdAt: row.created_at,
        modeKind,
        isBuiltin: classifyLegacyModeRow(row).ownership === 'builtin',
        description: row.description ?? '',
        icon: row.icon ?? '',
        settingsRevision: Number(row.settings_revision ?? 0),
    };
}

function rowToSection(row: any): ModeNoteSection {
    return {
        id: row.id,
        modeId: row.mode_id,
        title: row.title,
        description: row.description ?? '',
        sortOrder: row.sort_order ?? 0,
        createdAt: row.created_at,
        compiledPrompt: row.compiled_prompt || undefined,
    };
}

export class ModesManager {
    private static instance: ModesManager;
    // Task 3: retrieval is store/retriever-driven. Not `readonly` so tests can
    // inject a temporary SQLite-backed retriever (this suite also overrides
    // instance methods like getActiveMode on the singleton).
    private modeContextRetriever: ModeContextRetriever = new ModeContextRetriever();
    private presetService: ModePresetService | null = null;
    private _activeRuntimeSnapshotCache: ModeRuntimeSnapshot | null = null;
    private _activeRuntimeSnapshotCacheValid = false;

    private constructor() {}

    public static getInstance(): ModesManager {
        if (!ModesManager.instance) {
            ModesManager.instance = new ModesManager();
        }
        return ModesManager.instance;
    }

    private getPresetService(): ModePresetService {
        const deps = liveRuntimeDeps();
        if (deps) {
            // Live-verification path: the snapshot reads (getModes /
            // getActiveMode / getNoteSections) the preset service performs are
            // part of the injected port's surface.
            return new ModePresetService(deps.database as unknown as DatabaseManager);
        }
        if (!this.presetService) {
            this.presetService = new ModePresetService();
        }
        return this.presetService;
    }

    /** Mode runtime read port: injected during live verification; DatabaseManager otherwise. */
    private getModesDatabase(): ModesRuntimeDatabasePort {
        return liveRuntimeDeps()?.database ?? DatabaseManager.getInstance();
    }

    /** Retriever behind the document APIs: injected during live verification; production default otherwise. */
    private getModeContextRetriever(): ModeContextRetriever {
        const deps = liveRuntimeDeps();
        if (deps?.retriever) return deps.retriever;
        if (deps?.documentStore) return new ModeContextRetriever({ documentStore: deps.documentStore });
        return this.modeContextRetriever;
    }

    /**
     * Main-process startup wiring: share the RAGManager-owned (already
     * initialized) embedding pipeline with the production mode retriever so
     * hybrid retrieval actually runs in production (instead of the retriever's
     * never-initialized self-composed pipeline).
     */
    public setEmbeddingPipeline(pipeline: EmbeddingPipeline): void {
        this.modeContextRetriever.setEmbeddingPipeline(pipeline);
    }

    // ── Modes ─────────────────────────────────────────────────────

    public getModes(): Mode[] {
        const modes = this.getModesDatabase().getModes().map(rowToMode);

        // Always enforce 'general' at the very top of the list.
        // L1: id is the secondary sort key for stable ordering when two modes
        // share createdAt to the millisecond.
        modes.sort((a, b) => {
            if (a.templateType === 'general') return -1;
            if (b.templateType === 'general') return 1;
            const ta = new Date(a.createdAt).getTime();
            const tb = new Date(b.createdAt).getTime();
            if (ta !== tb) return ta - tb;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

        return modes;
    }

    // Seed the un-deletable General mode once at app init. Idempotent.
    public ensureSeeded(): void {
        this.getPresetService().ensureSeeded();
        this.invalidateActiveModeCache();
    }

    public getPresetLibrary(): any[] {
        return this.getPresetService().getPresetLibrary();
    }

    /**
     * Mode creation from a factory preset. The happy path resolves the raw
     * Mode (the established caller/test surface). A failed persistence
     * (database_unavailable / SQL error / failed section seed) THROWS the real
     * error instead of fabricating a mode payload — the `modes:create*` IPC
     * handlers convert thrown failures into {success:false}, so the settings
     * UI never announces/selects a mode row that never landed (mirrors the
     * throw-to-{success:false} shape of modes:duplicate).
     */
    public createModeFromPreset(params: { presetId: string; name: string }): Mode {
        const result = this.getPresetService().createFromPreset(params);
        if (!result.success || !result.mode) throw new Error(result.error ?? 'mode_create_failed');
        this.invalidateActiveModeCache();
        return result.mode;
    }

    public getActiveRuntimeSnapshot(): ModeRuntimeSnapshot | null {
        if (this._activeRuntimeSnapshotCacheValid) return this._activeRuntimeSnapshotCache;
        try {
            this._activeRuntimeSnapshotCache = this.getPresetService().getActiveRuntimeSnapshot();
        } catch {
            this._activeRuntimeSnapshotCache = null;
        }
        this._activeRuntimeSnapshotCacheValid = true;
        return this._activeRuntimeSnapshotCache;
    }

    public getRuntimeSnapshot(modeId: string): ModeRuntimeSnapshot | null {
        try {
            return this.getPresetService().getRuntimeSnapshot(modeId);
        } catch {
            return null;
        }
    }

    public getModeSettings(modeId: string): { id: string; settings: ModeSettings; revision: number; dynamicActionWarnings: DynamicActionCompileWarning[] } {
        const snapshot = this.getRuntimeSnapshot(modeId);
        if (!snapshot) throw new Error('mode_not_found');
        const row = this.getModesDatabase().getModes().find((m: any) => m.id === modeId);
        const settings = normalizeModeSettings({
            modeKind: snapshot.modeKind,
            templateType: snapshot.templateType,
            systemPrompt: snapshot.prompt.systemPrompt,
            userPrompt: snapshot.prompt.userPrompt,
            triggerConfig: snapshot.triggerConfig,
            transcriptPolicy: snapshot.transcriptPolicy,
            dynamicActions: snapshot.dynamicActions,
            routingProfile: snapshot.routingProfile,
            summarySections: snapshot.summarySections,
        });
        return {
            id: modeId,
            revision: Number(row?.settings_revision ?? 0),
            settings,
            // Row-level dynamic-action validation is recomputed on EVERY read
            // with the exact update-time logic (ModePresetService.updateSettings
            // reports the same warnings on saves). An invalid regex row stays
            // persisted but never compiles — without recalculation its warning
            // vanished on every mode switch / preset reload / restart even
            // though the row remained broken.
            dynamicActionWarnings: compileSavedDynamicActionTriggers(settings.dynamicActions).warnings,
        };
    }

    public updateModeSettings(modeId: string, settings: Partial<ModeSettings>, expectedRevision?: number): { success: boolean; revision?: number; conflict?: boolean; error?: string; dynamicActionWarnings?: Array<{ actionId: string; patternId: string | null; message: string }> } {
        const result = this.getPresetService().updateSettings(modeId, settings, expectedRevision);
        if (result.success) this.invalidateActiveModeCache();
        return result;
    }

    public applyLegacyModeUpdate(id: string, updates: { name?: string; templateType?: ModeTemplateType; userPrompt?: string }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const result = this.getPresetService().applyLegacyModeUpdate(id, updates);
        if (result.success) this.invalidateActiveModeCache();
        return result;
    }

    public resetModeToPreset(modeId: string, presetId?: string): { success: boolean; revision?: number; error?: string } {
        const result = this.getPresetService().resetToPreset(modeId, presetId);
        if (result.success) this.invalidateActiveModeCache();
        return result;
    }

    public exportMode(modeId: string): any {
        return this.getPresetService().exportMode(modeId);
    }

    public importMode(payload: any): any {
        const result = this.getPresetService().importMode(payload);
        if (result.success) this.invalidateActiveModeCache();
        return result;
    }

    public getTriggerConfig(modeId?: string): any {
        const snapshot = modeId ? this.getRuntimeSnapshot(modeId) : this.getActiveRuntimeSnapshot();
        return snapshot?.triggerConfig ?? null;
    }

    public setTriggerConfig(modeId: string, config: any): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const currentPolicy = this.getRuntimeSnapshot(modeId)?.transcriptPolicy;
        const transcriptPolicy = {
            ...currentPolicy,
            ...(config?.fastModelGate?.transcriptWindow !== undefined
                ? { fastGateWindowSeconds: config.fastModelGate.transcriptWindow }
                : {}),
            ...(config?.bigModel?.transcriptWindow !== undefined
                ? { answerContextWindowSeconds: config.bigModel.transcriptWindow }
                : {}),
        };
        return this.updateModeSettings(modeId, { triggerConfig: config, transcriptPolicy });
    }

    public getActiveDynamicActionTriggers(): ReturnType<typeof compileSavedDynamicActionTriggers> {
        const snapshot = this.getActiveRuntimeSnapshot();
        return compileSavedDynamicActionTriggers(snapshot?.dynamicActions ?? []);
    }

    public getActiveMode(): Mode | null {
        const row = this.getModesDatabase().getActiveMode();
        return row ? rowToMode(row) : null;
    }

    // ── Pinned-mode resolution (audit finding #6) ─────────────────
    // The live answer path captures the active mode ONCE at t0 (the
    // WhatToAnswerRequestSnapshot) and the prompt builders below take an
    // optional `pinnedModeId` so they read the SAME mode the answer contract was
    // planned from — even if `modes:set-active` flips the active mode while the
    // request is parked at an await. When no id is pinned (every existing
    // caller) this returns the live active mode, so behavior is unchanged.
    private resolveMode(pinnedModeId?: string): Mode | null {
        if (pinnedModeId) {
            // A pinned mode deleted mid-request resolves to NULL — never the
            // live active mode. Falling back would mix an unrelated mode's
            // user prompt / pinned documents / retrieval into a request whose
            // system-prompt accessor resolves nothing for the deleted id (an
            // internally inconsistent, unrelated mode context). Null makes
            // every caller above emit an empty block: NO mode context at all.
            return this.getModes().find(m => m.id === pinnedModeId) ?? null;
        }
        return this.getActiveMode();
    }

    // ── Active-mode info cache (PI v3, W1) ────────────────────────
    // The live answer path consults the active mode on EVERY turn (routing
    // prior, pinned instructions, retrieval). The mode itself changes only via
    // setActiveMode/updateMode/deleteMode, so a tiny invalidate-on-write cache
    // removes the per-question SQLite read without any staleness risk.
    private _activeModeInfoCache: ActiveModeInfo | null = null;
    private _activeModeInfoCacheValid = false;

    private invalidateActiveModeCache(): void {
        this._activeModeInfoCache = null;
        this._activeModeInfoCacheValid = false;
        this._activeRuntimeSnapshotCache = null;
        this._activeRuntimeSnapshotCacheValid = false;
    }

    /**
     * The slice of the active mode the answer planner needs, cached. A mode is
     * "custom" when the user built it from the blank template ('general'
     * templateType but not the seeded General mode) — its name/content are
     * user-authored and surfaced to prompt builders.
     */
    public getActiveModeInfo(): ActiveModeInfo | null {
        if (this._activeModeInfoCacheValid) return this._activeModeInfoCache;
        const mode = this.getActiveMode();
        this._activeModeInfoCache = mode ? {
            id: mode.id,
            templateType: mode.templateType,
            modeKind: mode.modeKind as any,
            name: mode.name,
            isCustom: mode.templateType === 'general' && mode.name !== 'General',
            routingProfile: this.getActiveRuntimeSnapshot()?.routingProfile ?? null,
        } : null;
        this._activeModeInfoCacheValid = true;
        return this._activeModeInfoCache;
    }

    public createMode(params: { name: string; templateType: ModeTemplateType }): Mode {
        const mode = this.createModeFromPreset({ presetId: params.templateType, name: params.name });
        // Compile extraction instructions for all seeded sections in parallel (fire-and-forget,
        // bounded concurrency). Never blocks mode creation / UI.
        this.compileAllSectionsAsync(mode.id);
        return mode;
    }

    /**
     * Row-neutral mode update (name / templateType / userPrompt). Resolves with
     * the revisioned writer's structured result: a structured failure (missing
     * mode, revision conflict, db error) is returned to the caller and NEVER
     * falls through to the legacy partial writer — a partial retry after a
     * failed (or template-changing) revisioned write can leave template_type
     * inconsistent with settings_json, mode_kind, preset identity, and note
     * sections while reporting success. The legacy partial writer is only
     * reachable when the revisioned writer is ABSENT (the live-verification
     * read port); its database errors surface as {success:false} too.
     */
    public updateMode(id: string, updates: { name?: string; templateType?: ModeTemplateType; userPrompt?: string }): { success: boolean; revision?: number; conflict?: boolean; error?: string } {
        const result = this.getPresetService().supportsRevisionedUpdates()
            ? this.applyLegacyModeUpdate(id, updates)
            : this.applyPartialModeUpdate(id, updates);
        this.invalidateActiveModeCache();
        return result;
    }

    /**
     * The legacy partial-writer sink (spy-able seam for tests). Only invoked
     * when the revisioned settings writer is unavailable on the preset
     * service's backing database — e.g. the live-verification read port, where
     * mode-row writes deliberately hit the real DatabaseManager (see the
     * class-header comment). Errors propagate as a structured result; nothing
     * is swallowed here.
     */
    private applyPartialModeUpdate(id: string, updates: { name?: string; templateType?: string; userPrompt?: string }): { success: boolean; error?: string } {
        return DatabaseManager.getInstance().updateMode(id, updates);
    }

    /**
     * Resolves with the persistence layer's structured result (mirrors
     * setActiveMode): database_unavailable / mode_not_found / SQL errors reach
     * the caller as {success:false} instead of being swallowed behind a void
     * return, and `modes:delete` resolves with it directly so the settings UI
     * can report and retry a failed deletion. Atomicity lives in
     * DatabaseManager.deleteMode's single transaction (link removal +
     * unlinked-document pruning + the mode-row delete). Cache invalidation
     * stays unconditional (idempotent and cheap — a failed delete simply
     * recomputes the same state). Never throws.
     */
    public deleteMode(id: string): { success: boolean; error?: string } {
        const result = DatabaseManager.getInstance().deleteMode(id);
        this.invalidateActiveModeCache();
        return result;
    }

    /**
     * Resolves with the persistence layer's structured result: a database
     * error or a stale/unknown id reaches the caller as {success:false}
     * instead of being swallowed behind a void return, and `modes:set-active`
     * gates its session-clear / broadcast / runtime-rebind side effects on
     * this result. Cache invalidation stays unconditional (idempotent and
     * cheap — a failed write simply recomputes the same state). Never throws.
     */
    public setActiveMode(id: string | null): { success: boolean; error?: string } {
        const result = DatabaseManager.getInstance().setActiveMode(id);
        this.invalidateActiveModeCache();
        return result;
    }

    // ── Mode Documents (Task 5) ───────────────────────────────────
    // Public document APIs over the shared deduped document store. Pinned
    // documents are full prompt blocks; unpinned documents are retrieval
    // sources. The pinned budget is enforced at the repository write
    // boundary; failures surface here as structured codes.

    /**
     * Map a store-level document error code onto the IPC-facing vocabulary:
     * the renderer distinguishes "this one document is too large to pin" from
     * "the mode's pinned set is full" to place the message next to the row.
     */
    private mapDocumentErrorCode(code: string): string {
        if (code === 'pinned_documents_over_budget') return 'pinned_document_total_too_large';
        return code || 'mode_document_error';
    }

    private requireDocumentStore(): ModeDocumentStore {
        const store = this.getModeContextRetriever().getDocumentStore();
        if (!store) throw new Error('database_unavailable');
        return store;
    }

    private throwDocumentError(error: { code: string; message: string }): never {
        const err = new Error(error.message);
        (err as any).code = this.mapDocumentErrorCode(error.code);
        throw err;
    }

    public getDocuments(modeId: string): ModeDocument[] {
        const store = this.getModeContextRetriever().getDocumentStore();
        return store?.getModeDocuments(modeId) ?? [];
    }

    /** Link a new document into a mode (upload dialog path). pinned defaults to false. */
    public addDocument(params: { modeId: string; displayName: string; content: string; pinned?: boolean; originalName?: string; mimeType?: string; sourceKind?: ModeDocumentSourceKind }): ModeDocument {
        const result = this.requireDocumentStore().addDocument({
            modeId: params.modeId,
            content: params.content,
            displayName: params.displayName,
            pinned: params.pinned ?? false,
            sourceKind: params.sourceKind ?? 'upload',
            originalName: params.originalName,
            mimeType: params.mimeType,
        });
        if (result.ok === false) this.throwDocumentError(result.error);
        return result.value;
    }

    /** Same store path as addDocument, with no native file dialog involved. */
    public addTextDocument(params: { modeId: string; displayName: string; content: string; pinned?: boolean }): ModeDocument {
        return this.addDocument({ ...params, sourceKind: 'text' });
    }

    public getDocumentIndexStatuses(modeId: string): Array<{ modeDocumentId: string; documentId: string; status: string; chunkCount: number }> {
        return this.getDocuments(modeId).map(doc => {
            const { status, chunkCount } = this.getModeContextRetriever().getDocumentIndexStatus(doc.documentId);
            return { modeDocumentId: doc.id, documentId: doc.documentId, status, chunkCount };
        });
    }

    public setDocumentPinned(modeDocumentId: string, pinned: boolean): { success: boolean; error?: string } {
        const store = this.getModeContextRetriever().getDocumentStore();
        if (!store) return { success: false, error: 'database_unavailable' };
        const result = store.setDocumentPinned(modeDocumentId, pinned);
        if (result.ok === false) return { success: false, error: this.mapDocumentErrorCode(result.error.code) };
        return { success: true };
    }

    public deleteDocument(modeDocumentId: string): { success: boolean; error?: string } {
        // removeDocument deletes the link and prunes the shared byte row (+ its
        // chunks/index state) once no links remain. Store failures arrive as a
        // structured { ok:false } result (the store converts repository throws,
        // e.g. a mid-transaction prune failure, without throwing) — propagate
        // them so `modes:delete-document` reports success:false and the
        // renderer keeps the row instead of silently "deleting" a document
        // that survived the failed transaction.
        const store = this.getModeContextRetriever().getDocumentStore();
        if (!store) return { success: false, error: 'database_unavailable' };
        const result = store.removeDocument(modeDocumentId);
        if (result.ok === false) return { success: false, error: this.mapDocumentErrorCode(result.error.code) };
        return { success: true };
    }

    /**
     * Chunk + embed + persist one unpinned document's vectors (idempotent,
     * never throws). Fire-and-forget from upload/add-text; status broadcasts
     * ride the `mode-document-index-status` event at the IPC layer.
     */
    public async indexModeDocument(document: ModeDocument): Promise<void> {
        if (document.pinned) return; // pinned documents are prompt blocks, never retrieval sources
        await this.getModeContextRetriever().indexDocument(document);
    }

    /**
     * Task 5 — duplicate a mode: copied saved settings (system/user prompts,
     * trigger config, transcript policy, dynamic actions, routing), copied
     * note sections with fresh ids (compiled prompts carried verbatim), and
     * copied document LINKS that reuse shared document byte rows. The new
     * mode is inactive. All writes run inside one throwing DB transaction
     * (DatabaseManager.duplicateModeWithDocuments) so a budget check or
     * insert failure cannot leave a half-copied mode; any error propagates to
     * the IPC caller, which converts it into a structured result.
     */
    public duplicateMode(sourceModeId: string, params?: { name?: string }): Mode {
        const dbm = DatabaseManager.getInstance();
        const sourceRow = dbm.getModes().find((m: any) => m.id === sourceModeId);
        if (!sourceRow) throw new Error('mode_not_found');
        const settings = this.getModeSettings(sourceModeId).settings;
        const noteSections = this.getNoteSections(sourceModeId).map(section => ({
            title: section.title,
            description: section.description,
            sortOrder: section.sortOrder,
            compiledPrompt: section.compiledPrompt ?? '',
        }));
        const id = `mode_${crypto.randomUUID()}`;
        const requestedName = params?.name?.trim();
        const name = requestedName || `${String(sourceRow.name ?? 'Mode')} Copy`;
        try {
            dbm.duplicateModeWithDocuments({
                sourceModeId,
                targetMode: {
                    id,
                    name,
                    templateType: settings.templateType,
                    userPrompt: settings.userPrompt,
                    settingsJson: JSON.stringify(settings),
                    modeKind: settings.modeKind,
                    description: String(sourceRow.description ?? ''),
                    icon: String(sourceRow.icon ?? ''),
                },
                noteSections,
            });
        } catch (e: any) {
            // The duplicate transaction re-throws document-store failures with
            // the store-level code (e.g. pinned_documents_over_budget from the
            // link-copy budget check). Normalize onto the same IPC-facing
            // vocabulary as the add/pin paths so the renderer can place the
            // error (pinned_document_total_too_large) next to the document row.
            if (e && typeof e.code === 'string') e.code = this.mapDocumentErrorCode(e.code);
            throw e;
        }
        this.invalidateActiveModeCache();
        const createdRow = dbm.getModes().find((m: any) => m.id === id);
        if (!createdRow) throw new Error('mode_duplicate_readback_failed');
        return rowToMode(createdRow);
    }

    // ── Upload-time document indexing (PI v3 / Task 3) ───────────
    // Chunk + embed + persist a document's vectors so the per-question hot path
    // embeds ONLY the live query. Fire-and-forget from upload/activation; the
    // retriever degrades to lexical for any document that isn't 'ready' yet.

    /** Kick indexing for every not-yet-ready unpinned document of a mode (mode activation prewarm). */
    public async prewarmModeDocumentIndex(modeId: string): Promise<void> {
        const store = this.getModeContextRetriever().getDocumentStore();
        if (!store) return;
        for (const doc of store.getUnpinnedDocumentsForRetrieval(modeId)) {
            const { status } = this.getModeContextRetriever().getDocumentIndexStatus(doc.documentId);
            if (status !== 'ready') {
                await this.getModeContextRetriever().indexDocument(doc).catch(() => { /* logged inside */ });
            }
        }
    }

    // ── Note Sections ─────────────────────────────────────────────

    public getNoteSections(modeId: string): ModeNoteSection[] {
        return this.getModesDatabase().getNoteSections(modeId).map(rowToSection);
    }

    /**
     * Resolves with the persistence layer's structured result: a failed INSERT
     * (database_unavailable / SQL error) propagates as {success:false} instead
     * of being discarded behind a fabricated section payload, so
     * `modes:add-note-section` — and the settings UI, which keeps the draft
     * inputs on failure — sees the truth.
     */
    public addNoteSection(params: { modeId: string; title: string; description: string }): { success: boolean; section?: ModeNoteSection; error?: string } {
        const existingSections = this.getNoteSections(params.modeId);
        const sortOrder = existingSections.length;
        const id = `ns_${crypto.randomUUID()}`;
        const result = DatabaseManager.getInstance().addNoteSection({
            id,
            modeId: params.modeId,
            title: params.title,
            description: params.description,
            sortOrder,
        });
        if (!result.success) return result;
        // Fire-and-forget: compile a tailored extraction instruction for this section so
        // future summaries fill it faithfully. Never blocks the caller / UI.
        this.compileSectionPromptAsync(id, params.modeId, params.title, params.description);
        return {
            success: true,
            section: {
                id,
                modeId: params.modeId,
                title: params.title,
                description: params.description,
                sortOrder,
                createdAt: new Date().toISOString(),
            },
        };
    }

    /**
     * Resolves with the persistence layer's structured result (a failed UPDATE
     * propagates as {success:false} rather than being swallowed behind a void
     * success). The instruction recompile fires only once the write landed —
     * compiling against an unwritten title/description would cache an
     * instruction for a section row that never changed.
     */
    public updateNoteSection(id: string, updates: { title?: string; description?: string; compiledPrompt?: string }): { success: boolean; error?: string } {
        const result = DatabaseManager.getInstance().updateNoteSection(id, updates);
        if (!result.success) return result;
        // If the section's meaning changed (title/description), recompile its instruction.
        // Skip when we are only writing the compiledPrompt itself (avoids a loop).
        if ((updates.title !== undefined || updates.description !== undefined) && updates.compiledPrompt === undefined) {
            const owner = DatabaseManager.getInstance().getNoteSectionOwnerMode(id);
            if (owner) {
                this.compileSectionPromptAsync(id, owner.modeId, updates.title ?? owner.title, updates.description ?? owner.description);
            }
        }
        return result;
    }

    /**
     * Resolves with the persistence layer's structured result so
     * `modes:delete-note-section` reports {success:false} and the settings UI
     * keeps a section that survived the delete.
     */
    public deleteNoteSection(id: string): { success: boolean; error?: string } {
        return DatabaseManager.getInstance().deleteNoteSection(id);
    }

    /**
     * Compile + cache the AI extraction instruction for a section. Fire-and-forget;
     * resolves silently. Requires an LLMHelper (set via setLlmHelperForCompiler); if absent
     * or scope-denied, leaves compiled_prompt empty so the extractor uses title+description.
     */
    private compileSectionPromptAsync(sectionId: string, modeId: string, title: string, description: string): void {
        void (async () => {
            try {
                const llmHelper = ModesManager.llmHelperForCompiler;
                if (!llmHelper) return; // compiler not available in this context
                // Scope gate: never call a cloud LLM for prompt compilation when post_call_summary
                // is denied (the deterministic fallback covers it at summary time).
                try {
                    const { SettingsManager } = require('./SettingsManager');
                    const scope = SettingsManager.getInstance().get('providerDataScopes');
                    if (scope?.post_call_summary === false) return;
                } catch { /* default allow */ }
                const mode = this.getModes().find(m => m.id === modeId);
                const { SectionPromptCompiler } = require('./meeting/SectionPromptCompiler');
                const { instruction, compiled } = await new SectionPromptCompiler(llmHelper).compile({
                    sectionTitle: title,
                    sectionDescription: description,
                    meetingMode: mode?.templateType,
                });
                if (compiled && instruction) {
                    DatabaseManager.getInstance().updateNoteSection(sectionId, { compiledPrompt: instruction });
                }
            } catch (e) {
                console.warn('[ModesManager] section prompt compile skipped (non-fatal):', (e as any)?.message);
            }
        })();
    }

    /**
     * Compile extraction instructions for EVERY section of a mode, in parallel with bounded
     * concurrency. Used when a custom mode is created (many sections at once). Fire-and-forget.
     */
    public compileAllSectionsAsync(modeId: string): void {
        void (async () => {
            try {
                const llmHelper = ModesManager.llmHelperForCompiler;
                if (!llmHelper) return;
                try {
                    const { SettingsManager } = require('./SettingsManager');
                    if (SettingsManager.getInstance().get('providerDataScopes')?.post_call_summary === false) return;
                } catch { /* default allow */ }
                const mode = this.getModes().find(m => m.id === modeId);
                const sections = this.getNoteSections(modeId).filter(s => !s.compiledPrompt || !s.compiledPrompt.trim());
                if (sections.length === 0) return;
                const { SectionPromptCompiler } = require('./meeting/SectionPromptCompiler');
                const compiler = new SectionPromptCompiler(llmHelper);
                const CONCURRENCY = 3;
                let next = 0;
                await Promise.all(Array.from({ length: Math.min(CONCURRENCY, sections.length) }, async () => {
                    while (next < sections.length) {
                        const s = sections[next++];
                        try {
                            const { instruction, compiled } = await compiler.compile({ sectionTitle: s.title, sectionDescription: s.description, meetingMode: mode?.templateType });
                            if (compiled && instruction) DatabaseManager.getInstance().updateNoteSection(s.id, { compiledPrompt: instruction });
                        } catch { /* per-section non-fatal */ }
                    }
                }));
            } catch (e) {
                console.warn('[ModesManager] compileAllSections skipped (non-fatal):', (e as any)?.message);
            }
        })();
    }

    private static llmHelperForCompiler: import('../LLMHelper').LLMHelper | null = null;

    /** Wire the LLMHelper used by the async section-prompt compiler (called at startup). */
    public static setLlmHelperForCompiler(llmHelper: import('../LLMHelper').LLMHelper): void {
        ModesManager.llmHelperForCompiler = llmHelper;
    }

    /**
     * Same wrapper discipline as the single-section seams: the bulk delete
     * resolves with DatabaseManager's structured result so
     * `modes:remove-all-note-sections` surfaces a failed rewrite instead of
     * fabricated success.
     */
    public removeAllNoteSections(modeId: string): { success: boolean; error?: string } {
        return DatabaseManager.getInstance().deleteAllNoteSections(modeId);
    }

    // ── LLM Context ───────────────────────────────────────────────

    /**
     * The active mode's (user-editable) system prompt text, with the shared
     * global-rules prefix stripped (the global rules already ride the provider
     * system message, so duplicating them in the guarded context block would
     * ship ~1.6K duplicate tokens per request). Returned to prompt builders as
     * guarded untrusted context — NEVER appended to the provider system prompt.
     * Empty string only when no mode is active.
     */
    public getActiveModeSystemPrompt(modeId?: string): string {
        const mode = this.resolveMode(modeId);
        if (!mode) return '';
        const snapshot = modeId ? this.getRuntimeSnapshot(modeId) : this.getActiveRuntimeSnapshot();
        const full = snapshot?.prompt.systemPrompt || '';
        for (const prefix of [SHARED_MODE_PREFIX, SHARED_MODE_PREFIX_SHORT]) {
            if (full.startsWith(prefix)) {
                return full.slice(prefix.length).replace(/^\s+/, '');
            }
        }
        return full;
    }

    /**
     * The active mode's saved user prompt (the mode author-facing "User
     * prompt"), returned in full as guarded untrusted context. Empty string
     * when no mode is active or no prompt is saved.
     */
    public getActiveModeUserPrompt(modeId?: string): string {
        const mode = this.resolveMode(modeId);
        if (!mode) return '';
        const snapshot = modeId ? this.getRuntimeSnapshot(modeId) : this.getActiveRuntimeSnapshot();
        return (snapshot?.prompt.userPrompt || mode.userPrompt || '').trim();
    }

    /**
     * The mode's pinned documents as a full prompt context block. Budget
     * violations (invalid stored data) propagate — callers must surface the
     * pinned_document_* error to the user; never catch-and-truncate here.
     * Returns '' when no mode is active, the document store is unavailable,
     * or nothing is pinned.
     */
    public buildPinnedActiveModeDocumentsBlock(modeId?: string): string {
        const mode = this.resolveMode(modeId);
        if (!mode) return '';
        const store = this.getModeContextRetriever().getDocumentStore();
        if (!store) return '';
        const documents = store.getPinnedDocuments(mode.id);
        return buildPinnedModeDocumentsBlock({ modeName: mode.name, documents });
    }

    /**
     * Task 3 — mode-scoped retrieved context block. Retrieves ONLY the
     * requesting mode's unpinned documents from the shared document tables via
     * the injected document store (hybrid FTS+vector inside the retriever,
     * with lexical fallback). Callers pass a named options object; the old
     * positional `answerType`/blob-scoping parameters are gone
     * because blob retrieval no longer exists (the mode user prompt
     * is pinned separately by getActiveModeUserPrompt()).
     *
     * `params.modeId` pins retrieval to the mode the answer was planned from
     * (audit finding #6); omitted → the live active mode.
     */
    public async buildRetrievedActiveModeContextBlock(params: {
        modeId?: string;
        query: string;
        transcript?: string;
        tokenBudget?: number;
        topK?: number;
    }): Promise<string> {
        // pinnedModeId (audit finding #6): retrieve from the SAME mode the
        // answer was planned from, not a mid-request switch.
        const mode = this.resolveMode(params.modeId);
        if (!mode) return '';

        // Telemetry: rag_query / rag_hit / rag_miss / rag_lexical_fallback.
        try {
            const { telemetryService } = require('./telemetry/TelemetryService');
            telemetryService.track({
                name: 'rag_query',
                modeId: mode.id,
                properties: { modeTemplateType: mode.templateType, hasTranscript: Boolean(params.transcript) },
            });
        } catch { /* non-fatal */ }

        let result: ModeRetrievedContext;
        try {
            // Task 3: mode-scoped retrieval over unpinned documents only.
            result = await this.getModeContextRetriever().retrieveForMode({
                modeId: mode.id,
                query: params.query,
                transcript: params.transcript,
                tokenBudget: params.tokenBudget,
                topK: params.topK,
            });
        } catch (err) {
            // Structured visibility only: rag_miss telemetry (below) records
            // the failure with mode + template metadata — no console breadcrumb.
            try {
                const { telemetryService } = require('./telemetry/TelemetryService');
                telemetryService.track({
                    name: 'rag_miss',
                    modeId: mode.id,
                    properties: { modeTemplateType: mode.templateType },
                });
            } catch { /* non-fatal */ }
            return '';
        }

        try {
            const { telemetryService } = require('./telemetry/TelemetryService');
            telemetryService.track({
                name: result.formattedContext
                    ? (result.usedHybrid ? 'rag_hit' : 'rag_lexical_fallback')
                    : 'rag_miss',
                modeId: mode.id,
                properties: {
                    modeTemplateType: mode.templateType,
                    chunkCount: result.chunks?.length ?? 0,
                    documentCount: result.documentCount ?? 0,
                },
            });
        } catch { /* non-fatal */ }
        return result.formattedContext || '';
    }

    /**
     * Phase 6 — summary-safe context block for post-call summarization.
     *
     * Includes the mode's saved user prompt (as a guarded untrusted block) plus
     * up to a small budget of *retrieved* document snippets. Never returns full
     * raw document bodies, even when retrieval misses.
     *
     * Callers can opt out of the retrieved-snippets portion via
     * `options.includeDocumentSnippets = false` to honor the `documents`
     * provider data scope without losing the mode user prompt.
     */
    public async buildSummarySafeModeContextBlock(
        modeId: string,
        options?: { query?: string; transcript?: string; tokenBudget?: number; includeDocumentSnippets?: boolean }
    ): Promise<string> {
        const mode = this.getModes().find(m => m.id === modeId);
        if (!mode) return '';

        const parts: string[] = [];

        // The mode's saved user prompt composes verbatim as a guarded untrusted
        // block. No topic/sensitivity scoping: the classifier-based negotiation
        // scoping was removed per the modes/profile unification plan; summary
        // safety comes from the provider data-scope contract enforced by
        // LLMHelper.generateMeetingSummary on the final outbound payload.
        if (mode.userPrompt?.trim()) {
            parts.push(buildActiveModeUserPromptBlock(mode.userPrompt.trim()));
        }

        const includeDocumentSnippets = options?.includeDocumentSnippets !== false;
        if (includeDocumentSnippets) {
            try {
                const result = await this.getModeContextRetriever().retrieveForMode({
                    modeId: mode.id,
                    query: options?.query ?? '',
                    transcript: options?.transcript ?? '',
                    tokenBudget: options?.tokenBudget ?? 1200,
                });
                if (result?.formattedContext) {
                    parts.push(result.formattedContext);
                }
            } catch (err) {
                console.warn('[ModesManager] summary-safe retrieval failed (non-fatal):', (err as Error)?.message);
            }
        }

        return parts.length > 0 ? '\n' + parts.join('\n\n') + '\n' : '';
    }
}
