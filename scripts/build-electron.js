#!/usr/bin/env node
/**
 * Fast electron build using esbuild (transpile-only, no type checking).
 * ~10-50x faster than `tsc` for dev builds.
 * Run `npm run typecheck:electron` separately for type safety.
 */

const { build } = require('esbuild');
const path = require('path');
const fs = require('fs');

const rootDir = path.resolve(__dirname, '..');
const outDir = path.resolve(rootDir, 'dist-electron');

const entryPoints = [];

// Function to recursively find all .ts files in a directory
const findTs = (dir) => {
  const results = [];
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name);
    if (f.isDirectory()) results.push(...findTs(full));
    else if (f.name.endsWith('.ts') && !f.name.endsWith('.d.ts')) results.push(full);
  }
  return results;
};

const electronDir = path.resolve(rootDir, 'electron');
if (fs.existsSync(electronDir)) {
  entryPoints.push(...findTs(electronDir).map(f => path.relative(rootDir, f)));
}

// Premium entry points. Task 8 (modes/profile unification): only the licensing
// module has a tracked build surface — the profile/knowledge/search modules were
// removed. FAIL LOUDLY if a removed premium knowledge entry exists on disk, so an
// orphaned checkout can never silently re-ship the deleted modules
// (Fresh Eyes R3-3).
const REMOVED_PREMIUM_ENTRIES = [
  'premium/electron/knowledge/KnowledgeOrchestrator.ts',
  'premium/electron/knowledge/KnowledgeDatabaseManager.ts',
  'premium/electron/knowledge/NegotiationConversationTracker.ts',
];
for (const rel of REMOVED_PREMIUM_ENTRIES) {
  const abs = path.resolve(rootDir, rel);
  if (fs.existsSync(abs)) {
    console.error(`[build-electron] FATAL: removed premium knowledge module exists on disk: ${rel}`);
    console.error('[build-electron] Task 8 deleted these modules from the build surface. Do not ship them; delete the file or re-read the modes/profile unification plan.');
    process.exit(1);
  }
}
const premiumDir = path.resolve(rootDir, 'premium/electron');
if (fs.existsSync(premiumDir)) {
  const allowed = ['services/LicenseManager.ts'];
  entryPoints.push(...findTs(premiumDir)
    .map(f => path.relative(rootDir, f))
    .filter(rel => allowed.some(a => rel.endsWith(a.replace(/\//g, path.sep)) || rel.endsWith(a))));
}

const start = Date.now();

build({
  entryPoints,
  bundle: true,           // resolve all static + dynamic imports so postProcessor
                         // is inlined and the path rewrite works (vs bundle:false
                         // which copies files as-is and leaves unresolved relative paths)
  outdir: outDir,
  outbase: rootDir,       // preserve directory structure (electron/main.ts → dist-electron/electron/main.js)
  platform: 'node',
  target: 'node20',
  format: 'cjs',          // Electron loads package.json main as CommonJS in this repo
                          // (package.json has no "type": "module").
  external: ['electron', 'better-sqlite3', 'keytar', 'sqlite-vec', '@vectorize-io/hindsight-client'],
  sourcemap: true,
  jsx: 'automatic',
  loader: {
    '.ts': 'ts',
    '.js': 'js',
  },
  logLevel: 'warning',
}).then(() => {
  console.log(`[build-electron] Done in ${Date.now() - start}ms`);
}).catch((err) => {
  console.error('[build-electron] Build failed:', err.message);
  process.exit(1);
});
