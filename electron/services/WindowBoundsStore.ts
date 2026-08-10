/**
 * WindowBoundsStore -- durable persistence for the LAUNCHER window's bounds.
 *
 * Scope note: the overlay window is deliberately EXCLUDED from persistence.
 * Its centered placement per meeting is intentional product behavior
 * (see WindowHelper.ts overlay constructor comment and resetOverlayPosition()).
 */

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
