import { ModePresetService } from './ModePresetService';

export type ModeStartupStatus = 'complete' | 'complete_with_warnings' | 'failed';

export interface ModeStartupResult {
    status: ModeStartupStatus;
    warningCount: number;
    error?: string;
}

export function initializeSavedModesAtStartup(service = new ModePresetService()): ModeStartupResult {
    try {
        const result = service.ensureSeeded();
        return {
            status: result.warnings.length ? 'complete_with_warnings' : 'complete',
            warningCount: result.warnings.length,
        };
    } catch (error: any) {
        console.error(JSON.stringify({
            severity: 'error',
            event: 'saved_mode_startup_failed',
            message: error?.message ?? 'unknown',
        }));
        return { status: 'failed', warningCount: 0, error: error?.message ?? 'unknown' };
    }
}
