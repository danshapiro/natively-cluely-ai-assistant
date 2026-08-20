// electron/services/telemetry/opsLog.ts
//
// The structured (JSONL/severity) logging path for operational failure-path
// events in product code. Every call routes through the TelemetryService's
// local JSONL sink: the record carries a `status` severity, passes through the
// telemetry sanitizer, and rides the service's no-throw guarantee. Product
// code must not grow new bare console.* lines (plan: modes/profile
// unification — "no newly added product console.* logging").
//
// Property discipline: the sanitizer redacts/drops free-text keys, and this
// seam must never receive raw user content (prompts, transcripts, document
// text, display names, error message bodies) in the first place — codes,
// enums, ids, and constructor names only (`opsErrorClass` for errors).

export type OpsSeverity = 'info' | 'warn' | 'error';

export function opsLog(params: { event: string; severity: OpsSeverity; modeId?: string; properties?: Record<string, unknown> }): void {
    try {
        // Lazy require: keeps this seam usable from low-level modules (db,
        // retrievers, ipc) without adding import edges or init-order coupling.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { telemetryService } = require('./TelemetryService');
        telemetryService.track({
            name: params.event,
            status: params.severity,
            modeId: params.modeId,
            properties: params.properties,
        });
    } catch {
        // Logging must never break the product path it observes.
    }
}

/** Error identity for logs: constructor name only — never message text (it can embed SQL, paths, and user content). */
export function opsErrorClass(error: unknown): string {
    return error instanceof Error ? (error.constructor?.name || 'Error') : typeof error;
}
