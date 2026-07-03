import { app } from 'electron';
import fs from 'fs';
import path from 'path';

const OLD_PROFILE_NAME = ['Na', 'tively'].join('');
const PROFILE_NAME = 'Iago';

function resolveAppDataPath(profileName: string): string | null {
  try {
    return path.join(app.getPath('appData'), profileName);
  } catch {
    return null;
  }
}

function hasProfileData(profilePath: string): boolean {
  try {
    return fs.existsSync(profilePath) && fs.readdirSync(profilePath).length > 0;
  } catch {
    return false;
  }
}

function copyLegacyProfileIfNeeded(oldPath: string, newPath: string): void {
  if (!hasProfileData(oldPath) || hasProfileData(newPath)) return;

  try {
    fs.mkdirSync(newPath, { recursive: true });
    fs.cpSync(oldPath, newPath, {
      recursive: true,
      errorOnExist: false,
      force: false,
      verbatimSymlinks: true,
    });
  } catch (error) {
    console.warn('[AppIdentity] Failed to port old profile data into Iago profile:', error);
  }
}

const iagoUserDataPath = resolveAppDataPath(PROFILE_NAME);
const oldUserDataPath = resolveAppDataPath(OLD_PROFILE_NAME);

if (iagoUserDataPath) {
  if (oldUserDataPath) {
    copyLegacyProfileIfNeeded(oldUserDataPath, iagoUserDataPath);
  }
  app.setPath('userData', iagoUserDataPath);
}
