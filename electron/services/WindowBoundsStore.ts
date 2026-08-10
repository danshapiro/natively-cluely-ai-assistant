/**
 * WindowBoundsStore -- durable persistence for the LAUNCHER window's bounds.
 *
 * Scope note: the overlay window is deliberately EXCLUDED from persistence.
 * Its centered placement per meeting is intentional product behavior
 * (see WindowHelper.ts overlay constructor comment and resetOverlayPosition()).
 */

import { app } from 'electron';
import * as path from 'path';
import * as fs from 'fs';

/** Minimum sliver of the window that must remain visible on some display
 *  for saved bounds to be considered restorable. */
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 40;

export interface RectangleLike {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface PersistedLauncherState extends RectangleLike {
    isMaximized: boolean;
}

/**
 * Off-screen guard. Saved bounds are usable iff, on at least one connected
 * display's work area, a sliver of the window at least
 * MIN_VISIBLE_WIDTH x MIN_VISIBLE_HEIGHT is visible AND the window's top
 * edge (the frameless drag region) is within that work area vertically, so
 * the user can still grab the window. All coordinates are Electron DIPs.
 *
 * A window fully on a secondary monitor (including negative coordinates) is
 * usable -- that is the primary use case, never a reset condition.
 */
export function isBoundsUsable(bounds: RectangleLike, workAreas: RectangleLike[]): boolean {
    if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height)
    ) {
        return false;
    }
    if (bounds.width < MIN_VISIBLE_WIDTH || bounds.height < MIN_VISIBLE_HEIGHT) {
        return false;
    }
    return workAreas.some((wa) => {
        const visibleWidth =
            Math.min(bounds.x + bounds.width, wa.x + wa.width) - Math.max(bounds.x, wa.x);
        const visibleHeight =
            Math.min(bounds.y + bounds.height, wa.y + wa.height) - Math.max(bounds.y, wa.y);
        if (visibleWidth < MIN_VISIBLE_WIDTH || visibleHeight < MIN_VISIBLE_HEIGHT) {
            return false;
        }
        // The top strip of the window is the frameless drag region -- it must
        // be reachable on this display or the user cannot recover the window.
        return bounds.y >= wa.y && bounds.y <= wa.y + wa.height - MIN_VISIBLE_HEIGHT;
    });
}

export class WindowBoundsStore {
    private static instance: WindowBoundsStore | undefined;
    private static readonly SAVE_DEBOUNCE_MS = 500;

    private configPath: string;
    private state: PersistedLauncherState | null = null;
    private pending: PersistedLauncherState | null = null;
    private saveTimer: ReturnType<typeof setTimeout> | null = null;

    private constructor() {
        // Computed in the constructor (NOT module scope) so tests can inject a
        // temp userData and so appIdentity.ts has already rebound the path.
        this.configPath = path.join(app.getPath('userData'), 'window-bounds.json');
        this.load();
    }

    public static getInstance(): WindowBoundsStore {
        if (!WindowBoundsStore.instance) {
            WindowBoundsStore.instance = new WindowBoundsStore();
        }
        return WindowBoundsStore.instance;
    }

    /** Last-known launcher state (validated on load), or null if none. */
    public getLauncherState(): PersistedLauncherState | null {
        return this.state;
    }

    /**
     * Debounced save. Called from move/resize listeners which fire at drag
     * frequency -- collapses bursts into one disk write, last value wins.
     */
    public scheduleSave(state: PersistedLauncherState): void {
        this.pending = { ...state };
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => this.flush(), WindowBoundsStore.SAVE_DEBOUNCE_MS);
    }

    /**
     * Write any pending state NOW (synchronous -- safe in before-quit, which
     * has no async continuation). No-op when nothing is pending. Never throws.
     */
    public flush(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (!this.pending) {
            return;
        }
        this.state = this.pending;
        this.pending = null;
        try {
            const tmpPath = this.configPath + '.tmp';
            fs.writeFileSync(tmpPath, JSON.stringify({ launcher: this.state }, null, 2));
            fs.renameSync(tmpPath, this.configPath);
        } catch (error) {
            console.error('[WindowBoundsStore] Failed to save window bounds:', error);
        }
    }

    private load(): void {
        try {
            if (!fs.existsSync(this.configPath)) {
                return;
            }
            const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as {
                launcher?: Partial<PersistedLauncherState>;
            } | null;
            const l = raw?.launcher;
            if (
                l &&
                typeof l.x === 'number' && Number.isFinite(l.x) &&
                typeof l.y === 'number' && Number.isFinite(l.y) &&
                typeof l.width === 'number' && Number.isFinite(l.width) && l.width >= 1 &&
                typeof l.height === 'number' && Number.isFinite(l.height) && l.height >= 1
            ) {
                this.state = {
                    x: Math.round(l.x),
                    y: Math.round(l.y),
                    width: Math.round(l.width),
                    height: Math.round(l.height),
                    isMaximized: l.isMaximized === true,
                };
            }
        } catch (error) {
            console.error('[WindowBoundsStore] Failed to load window bounds:', error);
            this.state = null;
        }
    }
}
