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

if (iagoUserDataPath) {
  app.setPath('userData', iagoUserDataPath);
}
