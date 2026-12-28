// Run with node scripts/test-idle-renderers.cjs after build and build:electron.
// Exercise the built UI and real preload, without starting Iago, a model or any
// external services. Only synthetic IPC replies are available to these windows.
// Set IAGO_IDLE_ROUNDS=1000 for the longer memory comparison.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const tmp = path.join(root, '.test-tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const profile = fs.mkdtempSync(path.join(tmp, 'idle-renderers-'));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    require('node:child_process').execFileSync(require('electron'), [__filename, profile], {
      cwd: root, windowsHide: true, timeout: 180_000, stdio: 'inherit', env,
    });
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow, ipcMain, session } = require('electron');
  app.setPath('userData', process.argv[2]);
  app.setPath('sessionData', process.argv[2]);
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('js-flags', '--expose-gc');
  app.commandLine.appendSwitch('enable-precise-memory-info');

  const calls = new Map();
  const count = key => calls.get(key) ?? 0;
  const replies = {
    'get-recent-meetings': Array.from({ length: 50 }, (_, i) => ({
      id: String(i), title: 'Synthetic meeting ' + i, duration: '2:10',
      date: new Date(Date.now() - i * 86400000).toISOString(),
    })),
    'get-upcoming-events': [],
    'get-recognition-languages': {},
    'get-ai-response-languages': [],
    'keybinds:get-all': [],
    'get-available-ollama-models': [],
    'get-custom-providers': [],
    'get-available-litellm-models': [],
    'get-stored-credentials': {},
    'theme:get-mode': { resolved: 'dark' },
    'onboarding:get-flags': { seenModesOnboarding: true, seenProfileOnboarding: true, permsShown: true },
  };
  for (const key of [...Object.keys(replies), 'window-is-maximized', 'get-meeting-active',
    'get-undetectable', 'permissions:check', 'set-recognition-language', 'get-stt-language',
    'get-ai-response-language', 'meeting-detection:get-state', 'seed-demo', 'get-verbose-logging',
    'get-current-llm-config', 'get-codex-cli-config', 'force-restart-ollama', 'ensure-ollama-running']) {
    ipcMain.handle(key, () => {
      calls.set(key, count(key) + 1);
      if (key === 'ensure-ollama-running') {
        replies['get-available-ollama-models'] = ['synthetic-local'];
        return { success: true };
      }
      return replies[key] ?? false;
    });
  }

  async function open(role) {
    const win = new BrowserWindow({
      show: false, width: 1000, height: 760,
      webPreferences: { preload: path.join(root, 'dist-electron/electron/preload.js'), contextIsolation: true },
    });
    await win.loadFile(path.join(root, 'dist/index.html'), { query: { window: role } });
    return win;
  }

  async function until(ready) {
    for (let i = 0; i < 200; i++) {
      if (await ready()) return;
      await sleep(50);
    }
    throw new Error('Timed out waiting for renderer');
  }

  async function run() {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['https://*/*', 'http://*/*'] },
      (_details, callback) => callback({ cancel: true }));
    const launcher = await open('launcher');
    const wc = launcher.webContents;
    const evaluate = source => wc.executeJavaScript(source);
    // Capture the minute timer during the splash, before Launcher mounts.
    await evaluate(`(() => {
      const original = window.setInterval;
      window.setInterval = (fn, ms, ...args) => {
        if (ms !== 60000) return original(fn, ms, ...args);
        window.refreshCalendar = fn;
        return 0;
      };
    })()`);
    await until(() => evaluate('!!window.refreshCalendar && document.body.innerText.includes("Synthetic meeting 49")'));
    await sleep(1500);
    const picker = await open('model-selector');
    await until(() => count('get-current-llm-config'));
    const restarts = count('force-restart-ollama') + count('ensure-ollama-running');
    const mounts = count('get-recent-meetings');
    const initial = count('get-upcoming-events');
    async function sample() {
      const data = await evaluate(`(() => {
        gc(); gc();
        return { measures: performance.getEntriesByType('measure').length,
          heapMiB: Math.round(performance.memory.usedJSHeapSize / 1048576) };
      })()`);
      const { privateBytes, workingSetSize } = app.getAppMetrics().find(m => m.pid === wc.getOSProcessId()).memory;
      console.log(JSON.stringify({ refreshes: count('get-upcoming-events') - initial, mounts, restarts, ...data,
        privateMiB: Math.round(privateBytes / 1024), workingSetMiB: Math.round(workingSetSize / 1024) }));
      return data.measures;
    }
    const before = await sample();
    const rounds = Number(process.env.IAGO_IDLE_ROUNDS || 100);
    assert.ok(Number.isInteger(rounds) && rounds > 0);
    // A minute tick must still refresh reminders, but should not rebuild the
    // whole list. Count row formatting, including in production React.
    await evaluate(`(() => {
      window.rowFormats = 0;
      const format = Date.prototype.toLocaleTimeString;
      Date.prototype.toLocaleTimeString = function (...args) {
        window.rowFormats++;
        return format.apply(this, args);
      };
    })()`);
    for (let i = 1; i <= rounds; i++) {
      await evaluate('window.refreshCalendar(); true');
      await sleep(25);
      if (i % 250 === 0 && i !== rounds) await sample();
    }
    await until(() => count('get-upcoming-events') >= initial + rounds);
    const after = await sample();
    assert.equal(mounts, 1, 'a release renderer should mount the launcher once');
    assert.ok(after - before < 100, 'idle refreshes must not retain React performance tracks');
    assert.equal(restarts, 0, 'preloading the picker must never start or restart Ollama');
    assert.equal(await evaluate('window.rowFormats'), 0, 'idle ticks should not redraw the meeting list');

    // Simulate a local day rollover, then verify the list is still live.
    await evaluate(`(() => {
      const RealDate = Date;
      const tomorrow = new RealDate();
      tomorrow.setDate(tomorrow.getDate() + 1);
      window.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [tomorrow.getTime()])); }
      };
      window.refreshCalendar();
    })()`);
    await until(() => evaluate('window.rowFormats > 0 && document.querySelector("main h3")?.textContent === "Yesterday"'));
    replies['get-recent-meetings'][0].title = 'Updated synthetic meeting';
    wc.send('meetings-updated');
    await until(() => evaluate('document.body.innerText.includes("Updated synthetic meeting")'));

    await picker.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button'))
      .find(b => b.textContent.includes('Start Ollama')).click()`);
    await until(() => picker.webContents.executeJavaScript('document.body.innerText.includes("synthetic-local")'));
    assert.equal(count('ensure-ollama-running'), 1);
    assert.equal(count('force-restart-ollama'), 0);
    picker.destroy();
    launcher.destroy();
  }

  app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}
