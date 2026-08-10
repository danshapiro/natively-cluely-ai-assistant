/**
 * Pure-function tests for the window-bounds off-screen guard.
 * Imports the COMPILED module from dist-electron; run `npm run build:electron` first.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import Module from 'node:module';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const COMPILED = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  '../../../dist-electron/electron/services/WindowBoundsStore.js',
);

// Minimal electron stub so loading the compiled module never touches the real
// `electron` package (whose export under plain node is a binary-path string).
// Needed because Task 2 adds `import { app } from 'electron'` to this module.
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') {
    return { app: { getPath: () => os.tmpdir() } };
  }
  return origLoad.apply(this, arguments);
};
test.after(() => {
  Module._load = origLoad;
});

const { isBoundsUsable } = require(COMPILED);

// 1080p primary minus a taskbar.
const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 };
// A monitor positioned to the LEFT of the primary => negative coordinates.
const LEFT_MONITOR = { x: -2560, y: -200, width: 2560, height: 1400 };

describe('isBoundsUsable', () => {
  test('bounds fully inside the primary work area are usable', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: 52, width: 1200, height: 800 }, [PRIMARY]),
      true,
    );
  });

  test('bounds on a secondary monitor with negative coordinates are usable', () => {
    assert.equal(
      isBoundsUsable({ x: -2000, y: 100, width: 1200, height: 800 }, [PRIMARY, LEFT_MONITOR]),
      true,
    );
  });

  test('bounds on a disconnected monitor are NOT usable', () => {
    // Saved while on LEFT_MONITOR, but only PRIMARY is connected now.
    assert.equal(
      isBoundsUsable({ x: -2000, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('bounds almost entirely off the right edge are NOT usable', () => {
    // Only a 50px sliver visible (< 100px minimum).
    assert.equal(
      isBoundsUsable({ x: 1870, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('a sliver of at least 100x40 with a reachable top edge IS usable', () => {
    // 150px visible on the right edge, top edge on-screen: recoverable by dragging.
    assert.equal(
      isBoundsUsable({ x: 1770, y: 100, width: 1200, height: 800 }, [PRIMARY]),
      true,
    );
  });

  test('top edge above every work area is NOT usable (drag region unreachable)', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: -500, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('top edge below the bottom of the work area is NOT usable', () => {
    assert.equal(
      isBoundsUsable({ x: 360, y: 1030, width: 1200, height: 800 }, [PRIMARY]),
      false,
    );
  });

  test('non-finite or degenerate values are NOT usable', () => {
    assert.equal(isBoundsUsable({ x: NaN, y: 0, width: 1200, height: 800 }, [PRIMARY]), false);
    assert.equal(isBoundsUsable({ x: 0, y: 0, width: 0, height: 0 }, [PRIMARY]), false);
  });

  test('empty display list is never usable', () => {
    assert.equal(isBoundsUsable({ x: 360, y: 52, width: 1200, height: 800 }, []), false);
  });
});
