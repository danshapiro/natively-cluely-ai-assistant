// Compiled service, fake network and fake child only. Never launch the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OllamaManager } = require('../../../dist-electron/electron/services/OllamaManager.js');

function setup(t, probe) {
  const manager = new OllamaManager();
  const children = [];
  t.mock.method(globalThis, 'fetch', probe);
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    assert.equal(command, 'ollama');
    assert.deepEqual(args, ['serve']);
    assert.equal(options.windowsHide, true);
    const child = new EventEmitter();
    children.push(child);
    return child;
  });
  t.after(() => manager.stop());
  return { manager, children };
}

test('concurrent cold starts wait for a single owned server, even with an empty model list', async t => {
  let ready = false;
  const { manager, children } = setup(t, async () => ({ ok: ready }));
  let settled = false;
  const first = manager.init().then(ok => { settled = true; return ok; });
  const second = manager.init();
  await nextTurn();
  assert.equal(children.length, 1);
  assert.equal(settled, false);
  ready = true;
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(await manager.init(), true);
  assert.equal(manager.ollamaProcess, children[0], 'a later health check must preserve ownership');
  children[0].emit('close', 0);
  assert.equal(manager.ollamaProcess, null);
});

test('a running external server stays external', async t => {
  const { manager, children } = setup(t, async () => ({ ok: true }));
  assert.equal(await manager.init(), true);
  assert.equal(children.length, 0);
  assert.equal(manager.ollamaProcess, null);
});

test('a failed spawn permits a retry and stale close cannot clear the new child', async t => {
  let ready = false;
  const { manager, children } = setup(t, async () => ({ ok: ready }));
  const result = manager.init();
  await nextTurn();
  children[0].emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  assert.equal(await result, false);
  const retry = manager.init();
  await nextTurn();
  assert.equal(children.length, 2);
  children[0].emit('close', 1);
  ready = true;
  assert.equal(await retry, true);
  assert.equal(manager.ollamaProcess, children[1]);
});

test('quit during initial health check prevents a late spawn', async t => {
  let resolve;
  const { manager, children } = setup(t, () => new Promise(r => { resolve = r; }));
  const starting = manager.init();
  manager.stop();
  resolve({ ok: false });
  assert.equal(await starting, false);
  assert.equal(children.length, 0);
});

test('a custom endpoint failure never launches a local daemon', async t => {
  const { manager, children } = setup(t, async () => ({ ok: false }));
  for (const url of ['http://localhost:9999', 'https://models.example.org', 'http://127.0.0.1:11434/proxy']) {
    assert.equal(await manager.init(url), false);
  }
  assert.equal(children.length, 0);
});

test('quit while the child is warming cancels the wait and never spawns again', async t => {
  const { manager, children } = setup(t, async () => ({ ok: false }));
  const result = manager.init();
  await nextTurn();
  assert.equal(children.length, 1);
  manager.stop();
  assert.equal(await result, false);
  assert.equal(await manager.init(), false);
  assert.equal(children.length, 1);
});

test('picker discovery stays passive, restoring a saved model starts once and awaits readiness', async t => {
  const { LLMHelper } = require('../../../dist-electron/electron/LLMHelper.js');
  // Exercise the real selection and discovery methods without initializing any cloud clients.
  const helper = Object.create(LLMHelper.prototype);
  helper.ollamaUrl = 'http://127.0.0.1:11434';
  let ready = false;
  const { children } = setup(t, async () => ({
    ok: ready, json: async () => ({ models: [{ name: 'synthetic' }] }),
  }));
  assert.deepEqual(await helper.getOllamaModels(), []);
  assert.equal(children.length, 0);
  helper.setModel('ollama-synthetic');
  const discovery = helper.getOllamaModels();
  await nextTurn();
  assert.equal(children.length, 1);
  ready = true;
  assert.deepEqual(await discovery, ['synthetic']);
  assert.equal(helper.getCurrentModel(), 'synthetic');
  children[0].emit('close', 0);
});
