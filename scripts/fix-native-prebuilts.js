/**
 * Windows guard against the "stale native binary shadows the Electron-ABI
 * prebuilt" pitfall (see AGENTS.md).
 *
 * better-sqlite3/keytar's `prebuild-install` fetches a correctly-ABI-matched
 * binary into `node_modules/<pkg>/bin/win32-x64-<abi>/` and is supposed to
 * copy it into `node_modules/<pkg>/build/Release/<name>.node` — the path the
 * `bindings` package resolves first. In a long-lived build checkout that copy
 * can silently fail (e.g. a running Iago/Electron process still has the old
 * DLL loaded), leaving a stale/wrong-arch binary in `build/Release/` that
 * shadows the fresh one forever. `npm install` AND `npm run dist`
 * (electron-builder's native-deps step) can both re-trigger the breakage,
 * while `prebuild-install` still reports success.
 *
 * Observed 2026-08-09: `npm run dist` is not just a re-trigger risk — it
 * DETERMINISTICALLY corrupts build/Release. electron-builder packages x64
 * first, then ia32 (see package.json build.win.target), and its per-arch
 * "installing native dependencies" step leaves the LAST arch's binaries
 * (PE32 / Intel 80386) in each module's build/Release. The packaged
 * installers are fine; the checkout used by `npm start` / fixture-smoke is
 * left 32-bit-poisoned after every single dist.
 *
 * This script makes the copy deterministic: for each affected module it
 * byte-compares `build/Release/<name>.node` against the Electron-ABI prebuilt
 * in `bin/win32-x64-<abi>/` and re-copies when they differ, failing LOUDLY if
 * the copy is blocked (kill stray Iago.exe/electron.exe and retry).
 *
 * Wired into `postdist` and `pretest:fixture-smoke` (see package.json), so
 * every path that can corrupt build/Release is followed by a repair, and the
 * smoke test never runs against a poisoned checkout. No-op on non-Windows.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

// module dir -> { bin file name (in bin/win32-x64-<abi>/), build file name (in build/Release/) }
const MODULES = {
  'better-sqlite3': { bin: 'better-sqlite3.node', build: 'better_sqlite3.node' },
  keytar: { bin: 'keytar.node', build: 'keytar.node' },
};

function electronAbi() {
  // node-abi is present transitively (prebuild-install / @electron/rebuild).
  const electronVersion = require(path.join(root, 'node_modules', 'electron', 'package.json')).version;
  const nodeAbi = require(path.join(root, 'node_modules', 'node-abi'));
  return nodeAbi.getAbi(electronVersion, 'electron');
}

function filesEqual(a, b) {
  const [sa, sb] = [fs.statSync(a), fs.statSync(b)];
  if (sa.size !== sb.size) return false;
  return fs.readFileSync(a).equals(fs.readFileSync(b));
}

function main() {
  if (process.platform !== 'win32') return; // pitfall is Windows-specific

  let abi;
  try {
    abi = electronAbi();
  } catch (err) {
    console.warn(`[fix-native-prebuilts] Could not resolve Electron ABI (${err.message}) — skipping.`);
    return;
  }

  const failures = [];

  for (const [pkg, names] of Object.entries(MODULES)) {
    const rel = (...p) => path.join('node_modules', pkg, ...p);
    const prebuilt = path.join(root, rel('bin', `win32-${process.arch}-${abi}`, names.bin));
    const installed = path.join(root, rel('build', 'Release', names.build));

    if (!fs.existsSync(prebuilt)) {
      console.warn(`[fix-native-prebuilts] ${rel('bin', `win32-${process.arch}-${abi}`, names.bin)} not found — nothing to repair from. Run \`npm install\` first.`);
      continue;
    }

    if (fs.existsSync(installed) && filesEqual(prebuilt, installed)) {
      console.log(`[fix-native-prebuilts] OK ${rel('build', 'Release', names.build)} matches Electron-ABI ${abi} prebuilt.`);
      continue;
    }

    console.warn(`[fix-native-prebuilts] STALE ${rel('build', 'Release', names.build)} — repairing from bin/win32-${process.arch}-${abi}/.`);
    try {
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.copyFileSync(prebuilt, installed);
      if (!filesEqual(prebuilt, installed)) throw new Error('post-copy verification failed (bytes differ)');
      console.log(`[fix-native-prebuilts] REPAIRED ${rel('build', 'Release', names.build)}.`);
    } catch (err) {
      failures.push(`${pkg}: ${err.message}`);
    }
  }

  if (failures.length > 0) {
    throw new Error(
      '[fix-native-prebuilts] Could not repair native binaries:\n' +
      failures.map((f) => `  - ${f}`).join('\n') +
      '\n\nThe file is likely locked by a running process. Kill stray Iago.exe / electron.exe' +
      '\n(`taskkill /IM Iago.exe /F & taskkill /IM electron.exe /F`) and re-run:' +
      '\n  node scripts/fix-native-prebuilts.js'
    );
  }
}

main();
