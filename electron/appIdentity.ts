import { app } from 'electron';
import path from 'path';

const LEGACY_PROFILE_NAME = 'Natively';

function resolveLegacyUserDataPath(): string | null {
  try {
    return path.join(app.getPath('appData'), LEGACY_PROFILE_NAME);
  } catch {
    return null;
  }
}

const legacyUserDataPath = resolveLegacyUserDataPath();
if (legacyUserDataPath) {
  app.setPath('userData', legacyUserDataPath);
}

