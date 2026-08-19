import { app } from 'electron';
import path from 'path';

const PROFILE_NAME = 'Iago';

if (app.isPackaged) {
  process.env.NODE_ENV = 'production';
}

function resolveAppDataPath(profileName: string): string | null {
  try {
    return path.join(app.getPath('appData'), profileName);
  } catch {
    return null;
  }
}

const iagoUserDataPath = resolveAppDataPath(PROFILE_NAME);

// Playwright E2E isolation override (Task 6): when the electron-app specs
// launch the real app, they point it at a temp userData dir so the run can
// never read or write the user's real Iago profile (DB, settings,
// credentials). This runs before app.setPath('userData', ...) below and
// before DatabaseManager (or any other startup module) reads userData.
// Only the Playwright Electron project sets this variable; never read it in
// product flows (Task 9's local port intentionally targets the real DB).
const e2eUserDataPath = process.env.IAGO_E2E_USER_DATA?.trim();
if (e2eUserDataPath) {
  app.setPath('userData', e2eUserDataPath);
} else if (iagoUserDataPath) {
  app.setPath('userData', iagoUserDataPath);
}
