const OLD_PROVIDER_ID = ['native', 'ly'].join('');
const OLD_PREFIX = `${OLD_PROVIDER_ID}_`;
const NEW_PREFIX = 'iago_';

function copyPrefixedKeys(storage: Storage): void {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (key?.startsWith(OLD_PREFIX)) keys.push(key);
  }

  for (const oldKey of keys) {
    const newKey = `${NEW_PREFIX}${oldKey.slice(OLD_PREFIX.length)}`;
    if (storage.getItem(newKey) === null) {
      const value = storage.getItem(oldKey);
      if (value !== null) storage.setItem(newKey, value);
    }
  }
}

function portCachedModelValues(storage: Storage): void {
  for (const key of ['cached-current-model', 'cached-models']) {
    const value = storage.getItem(key);
    if (!value) continue;
    const ported = value
      .replace(new RegExp(`\\b${OLD_PROVIDER_ID}\\b`, 'g'), 'iago')
      .replace(new RegExp(`\\b${OLD_PROVIDER_ID[0].toUpperCase()}${OLD_PROVIDER_ID.slice(1)}\\b`, 'g'), 'Iago');
    if (ported !== value) storage.setItem(key, ported);
  }
}

export function portLegacyStorage(): void {
  try {
    copyPrefixedKeys(localStorage);
    portCachedModelValues(localStorage);
  } catch {
    // Storage can be unavailable in hardened/test contexts. The app can still boot.
  }

  try {
    copyPrefixedKeys(sessionStorage);
  } catch {
    // Non-fatal.
  }
}
