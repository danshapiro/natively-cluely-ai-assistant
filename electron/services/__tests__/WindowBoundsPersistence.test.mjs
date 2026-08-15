/**
 * Behavioral persistence tests for WindowBoundsStore.
 * Pattern copied from CredentialPersistenceBehavior.test.mjs: mock `electron`
 * via Module._load, point userData at a temp dir, simulate cold restarts by
 * clearing the require cache and resetting the singleton.
 * Imports COMPILED output from dist-electron; run `npm run build:electron` first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import Module from 'node:module';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const COMPILED = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../dist-electron/electron/services/WindowBoundsStore.js',
);

let CURRENT = null;
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') {
    if (!CURRENT) throw new Error('no electron env active');
    return CURRENT.fakeElectron;
  }
  return origLoad.apply(this, arguments);
};
test.after(() => {
  Module._load = origLoad;
});

function makeEnv() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'window-bounds-'));
  const fakeElectron = {
    app: { getPath: () => userData, isPackaged: false },
  };
  return { fakeElectron, userData };
}

// Simulates a cold app start: reload the compiled module and reset the singleton.
function freshStore(env) {
  CURRENT = env;
  delete require.cache[require.resolve(COMPILED)];
  const mod = require(COMPILED);
  if (mod.WindowBoundsStore.instance) mod.WindowBoundsStore.instance = undefined;
  return mod.WindowBoundsStore.getInstance();
}

const STATE = { x: -1800, y: 240, width: 1000, height: 700, isMaximized: false };

test('saved launcher state survives a cold restart', () => {
  const env = makeEnv();
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null); // nothing saved yet
  store.scheduleSave(STATE);
  store.flush();
  const restarted = freshStore(env);
  assert.deepEqual(restarted.getLauncherState(), STATE);
});

test('isMaximized round-trips', () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave({ ...STATE, isMaximized: true });
  store.flush();
  const restarted = freshStore(env);
  assert.equal(restarted.getLauncherState().isMaximized, true);
});

test('debounced saves collapse to a single write with the last value', async () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave({ ...STATE, x: 1 });
  store.scheduleSave({ ...STATE, x: 2 });
  store.scheduleSave(STATE);
  const file = path.join(env.userData, 'window-bounds.json');
  assert.equal(fs.existsSync(file), false); // debounce window (500ms) still open
  await delay(700);
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).launcher, STATE);
});

test('flush() writes pending state immediately', () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave(STATE);
  store.flush();
  const file = path.join(env.userData, 'window-bounds.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).launcher, STATE);
});

test('UTF-8 BOM-prefixed JSON still loads (editor / cloud-sync artifact)', () => {
  const env = makeEnv();
  // U+FEFF-prefixed JSON: JSON.parse throws on a BOM, which previously made
  // restore silently fall back to default placement for the whole session.
  fs.writeFileSync(
    path.join(env.userData, 'window-bounds.json'),
    '\uFEFF' + JSON.stringify({ launcher: STATE }),
  );
  const store = freshStore(env);
  assert.deepEqual(store.getLauncherState(), STATE);
});

test('overlay position survives a cold restart', () => {
  const env = makeEnv();
  const store = freshStore(env);
  assert.equal(store.getOverlayState(), null);
  store.scheduleOverlaySave({ x: 420.6, y: 77.2 });
  store.flush();
  const restarted = freshStore(env);
  assert.deepEqual(restarted.getOverlayState(), { x: 421, y: 77 }); // rounded int DIPs
});

test('overlay save preserves existing launcher state in the same file', () => {
  const env = makeEnv();
  const store = freshStore(env);
  store.scheduleSave(STATE);
  store.scheduleOverlaySave({ x: 10, y: 20 });
  store.flush();
  const restarted = freshStore(env);
  assert.deepEqual(restarted.getLauncherState(), STATE);
  assert.deepEqual(restarted.getOverlayState(), { x: 10, y: 20 });
});

test('well-formed JSON with invalid overlay fields ignores overlay but keeps launcher', () => {
  const env = makeEnv();
  fs.writeFileSync(
    path.join(env.userData, 'window-bounds.json'),
    JSON.stringify({ launcher: STATE, overlay: { x: 'nope', y: 12 } }),
  );
  const store = freshStore(env);
  assert.deepEqual(store.getLauncherState(), STATE);
  assert.equal(store.getOverlayState(), null);
});

test('corrupt JSON on disk is ignored without throwing', () => {
  const env = makeEnv();
  fs.writeFileSync(path.join(env.userData, 'window-bounds.json'), '{not json!!!');
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null);
});

test('well-formed JSON with invalid fields is ignored', () => {
  const env = makeEnv();
  fs.writeFileSync(
    path.join(env.userData, 'window-bounds.json'),
    JSON.stringify({ launcher: { x: 'nope', y: 0, width: -5, height: 700, isMaximized: false } }),
  );
  const store = freshStore(env);
  assert.equal(store.getLauncherState(), null);
});

test('a failed disk write does not throw and keeps in-memory state', () => {
  const env = makeEnv();
  const store = freshStore(env);
  fs.chmodSync(env.userData, 0o500); // read-only dir -> writeFileSync fails
  try {
    store.scheduleSave(STATE);
    store.flush(); // must not throw
    assert.deepEqual(store.getLauncherState(), STATE);
  } finally {
    fs.chmodSync(env.userData, 0o700);
  }
});
