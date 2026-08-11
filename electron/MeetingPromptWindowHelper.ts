// v2 floating prompt window (design doc §3.2, §7). ModelSelectorWindowHelper pattern, with the
// §3.2 deltas: 348×192, focusable:false, shown with showInactive() (never steals focus from the
// meeting app), content-protected like overlayWindow (G5), one instance at a time, destroyed on
// resolve. Placement: the detected app's foreground-window display is unknowable without native
// window enumeration (Phase 3), so we use the §7 fallback ladder: display under the cursor,
// then primary. Anchored top-center of the work area, 48 px below the top edge; re-clamped on
// display/DPI changes.
//
// Win32 hardening (validator V5 — every content-protected window in this repo needs both):
// - Opacity shield on show (repo precedents: ModelSelectorWindowHelper.ts:72-84,
//   WindowHelper.ts:860-876): setOpacity(0) → show → setContentProtection → restore opacity
//   after DWM applies WDA_EXCLUDEFROMCAPTURE — prevents a first-frame capture leak.
// - setAlwaysOnTop(true, 'screen-saver') re-asserted on EVERY show — DWM can silently demote
//   the HWND after hide/show (WindowHelper.ts:872-873 precedent).
// Phase 1 limitation (deliberate): the window is fixed top-center and NOT draggable —
// `-webkit-app-region: drag` does not work under `focusable: false` on Windows 11
// (https://github.com/electron/electron/issues/42282).

import { BrowserWindow, app, screen } from 'electron';
import path from 'path';

const isDev = process.env.NODE_ENV === 'development' && !app.isPackaged;
const startUrl = isDev
    ? 'http://localhost:5180'
    : `file://${path.join(app.getAppPath(), 'dist/index.html')}`;

const WIDTH = 348;
const HEIGHT = 192;

export class MeetingPromptWindowHelper {
    private window: BrowserWindow | null = null;
    private contentProtection = true;
    private opacityTimeout: NodeJS.Timeout | null = null;

    public setContentProtection(enabled: boolean): void {
        this.contentProtection = enabled;
        if (this.window && !this.window.isDestroyed()) {
            this.window.setContentProtection(enabled);
        }
    }

    // Win32 opacity shield + z-order re-assert, applied on EVERY show (repo precedents:
    // ModelSelectorWindowHelper.ts:72-84, WindowHelper.ts:860-876): show at 0 opacity until
    // Windows DWM processes WDA_EXCLUDEFROMCAPTURE (prevents a first-frame capture leak),
    // then restore opacity and re-assert the 'screen-saver' always-on-top level — DWM can
    // silently demote the HWND after hide/show (WindowHelper.ts:872-873).
    private showShielded(win: BrowserWindow): void {
        if (process.platform === 'win32' && this.contentProtection) {
            win.setOpacity(0);
            win.showInactive();
            win.setContentProtection(true);
            if (this.opacityTimeout) clearTimeout(this.opacityTimeout);
            this.opacityTimeout = setTimeout(() => {
                if (win && !win.isDestroyed()) {
                    win.setOpacity(1);
                    win.setAlwaysOnTop(true, 'screen-saver');
                }
            }, 60);
        } else {
            win.showInactive();
            win.setAlwaysOnTop(true, 'screen-saver');
        }
    }

    public showPrompt(): void {
        if (this.window && !this.window.isDestroyed()) {
            // One instance at a time (§5 global rule): a replacing prompt reuses the window;
            // the renderer re-renders from the meeting-detection:prompt broadcast.
            this.position();
            this.showShielded(this.window);
            return;
        }
        const win = new BrowserWindow({
            width: WIDTH,
            height: HEIGHT,
            frame: false,
            transparent: true,
            resizable: false,
            fullscreenable: false,
            hasShadow: false,
            alwaysOnTop: true,
            backgroundColor: '#00000000',
            show: false,
            skipTaskbar: true,
            focusable: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js'),
                backgroundThrottling: false,
            },
        });
        this.window = win;
        win.setContentProtection(this.contentProtection);
        win.loadURL(`${startUrl}?window=meeting-prompt`);
        win.once('ready-to-show', () => {
            this.position();
            this.showShielded(win);
        });
        win.on('closed', () => {
            if (this.window === win) this.window = null;
        });
        screen.on('display-metrics-changed', this.onDisplayChange);
    }

    public closePrompt(): void {
        if (this.opacityTimeout) { clearTimeout(this.opacityTimeout); this.opacityTimeout = null; }
        screen.removeListener('display-metrics-changed', this.onDisplayChange);
        if (this.window && !this.window.isDestroyed()) this.window.destroy();
        this.window = null;
    }

    private onDisplayChange = (): void => {
        if (this.window && !this.window.isDestroyed()) this.position();
    };

    private position(): void {
        if (!this.window || this.window.isDestroyed()) return;
        let display;
        try {
            display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        } catch {
            display = screen.getPrimaryDisplay();
        }
        const wa = display.workArea;
        this.window.setPosition(Math.round(wa.x + (wa.width - WIDTH) / 2), wa.y + 48);
    }
}
