// Regression guard for the minimized-launcher startup defect (2026-08-15).
//
// Observed on Windows: the launcher could end up MINIMIZED at app start
// (Windows parks minimized windows at a far off-screen placeholder rect,
// ~(-20053,-21333) 158x26). In that state:
//   - the user perceives the app as "not starting where I left it" / invisible,
//   - getBounds() returns the parked placeholder rect, so any show-path guard
//     (centerAndShowWindow's isBoundsUsable off-screen check) reads garbage.
//
// Fixes guarded here (in electron/WindowHelper.ts):
//   1. switchToLauncher() restores a minimized launcher BEFORE show/focus, so
//      every show path (startup ready-to-show, tray show, second-instance,
//      calendar notification) un-parks the window to its real saved bounds.
//   2. The "skip duplicate show" dedupe must not treat a minimized launcher as
//      already visible (it reports isVisible()=true even while minimized), or
//      a show request could be skipped while the window sits in the taskbar.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../../..');
const helperPath = path.join(root, 'electron/WindowHelper.ts');
const source = fs.readFileSync(helperPath, 'utf8');

// Find `public switchToLauncher(...)` and return its body (brace-walked,
// string/comment-aware enough for this file).
function getSwitchToLauncherBody() {
  const re = /public\s+switchToLauncher\s*\([^)]*\)\s*[:\w\s]*\{/g;
  const m = re.exec(source);
  assert.ok(m, 'could not locate `public switchToLauncher(...) {` in electron/WindowHelper.ts');
  let depth = 0;
  for (let i = m.index + m[0].length - 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(m.index + m[0].length, i);
    }
  }
  throw new Error('switchToLauncher: unterminated body');
}

const body = getSwitchToLauncherBody();

describe('minimized-launcher startup guard', () => {
  it('switchToLauncher restores a minimized launcher before showing', () => {
    const restoreIdx = body.indexOf('if (this.launcherWindow.isMinimized())');
    assert.ok(
      restoreIdx >= 0,
      'BUG: switchToLauncher must call restore() when the launcher is minimized, ' +
        'or show-path consumers read the parked minimized rect instead of real bounds.',
    );
    const showIdx = body.indexOf('this.launcherWindow.show()');
    assert.ok(showIdx >= 0, 'sanity: switchToLauncher still shows the launcher window');
    assert.ok(
      restoreIdx < showIdx,
      'BUG: the isMinimized() -> restore() guard must run BEFORE show()/focus().',
    );
  });

  it('the duplicate-show dedupe does not treat a minimized launcher as already visible', () => {
    const guardIdx = body.indexOf('launcherAlreadyVisible');
    assert.ok(guardIdx >= 0, 'sanity: launcherAlreadyVisible still exists');
    assert.ok(
      body.includes('!this.launcherWindow.isMinimized()'),
      'BUG: launcherAlreadyVisible must include !isMinimized() — a minimized window reports ' +
        'isVisible()=true, so without this the dedupe can skip a needed show/restore.',
    );
  });
});
