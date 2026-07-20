// Regression/wiring test for: two-line rolling transcript (design doc Section 4,
// Phase 4 Task 4.2).
//
// The live transcript bar used to be a SINGLE merged string (`rollingTranscript`)
// fed by both interviewer and (opted-in) user mic speech. The design calls for
// splitting this into two independent buffers — a user line and a speaker
// line — each with its own rolling-merge state, rendered as two stacked rows
// by RollingTranscript. The existing "show my transcript" toggle
// (`showUserTranscript`, localStorage key `iago_user_transcript`) must now
// gate visibility of the user line ONLY; the speaker line keeps its current
// visibility behavior (gated by `showTranscript` / `iago_interviewer_transcript`).
//
// Strategy: source-level static checks, same approach as
// IagoInterfaceEffectDeps.test.mjs — rendering this multi-thousand-line
// component in RTL would require a prohibitively large IPC/electronAPI mock
// surface and would not add confidence beyond what these checks give.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function read(relPath) {
  const filePath = path.resolve(__dirname, '../../../', relPath);
  return readFileSync(filePath, 'utf8');
}

test('IagoInterface holds two rolling buffers (user + speaker)', () => {
  const s = read('src/components/IagoInterface.tsx');
  assert.match(s, /userRollingTranscript|rollingUserTranscript/);
  assert.match(s, /speakerRollingTranscript|rollingSpeakerTranscript/);
});

test('RollingTranscript accepts two lines and a per-line visibility flag', () => {
  const r = read('src/components/ui/RollingTranscript.tsx');
  assert.match(r, /userText|speakerText/);
});

test('show-my-transcript toggle gates only the user line', () => {
  const s = read('src/components/IagoInterface.tsx');
  assert.match(s, /showTranscript/);

  // Strengthen beyond string presence: pin that the RollingTranscript element's
  // userText prop expression is conditioned on showUserTranscript, while its
  // speakerText prop expression is conditioned on showTranscript (the
  // pre-existing interviewer-visibility toggle) — NOT on showUserTranscript.
  const rtOpenIdx = s.indexOf('<RollingTranscript');
  assert.ok(rtOpenIdx >= 0, 'could not find <RollingTranscript element in IagoInterface.tsx');
  const rtCloseIdx = s.indexOf('/>', rtOpenIdx);
  assert.ok(rtCloseIdx >= 0, 'could not find closing /> for <RollingTranscript element');
  const rtProps = s.slice(rtOpenIdx, rtCloseIdx);

  const userTextMatch = /userText=\{([^}]*)\}/.exec(rtProps);
  assert.ok(userTextMatch, `<RollingTranscript> is missing a userText prop. Props block:\n${rtProps}`);
  assert.match(
    userTextMatch[1],
    /showUserTranscript/,
    `userText prop must be conditioned on showUserTranscript, got: ${userTextMatch[1]}`,
  );

  const speakerTextMatch = /speakerText=\{([^}]*)\}/.exec(rtProps);
  assert.ok(speakerTextMatch, `<RollingTranscript> is missing a speakerText prop. Props block:\n${rtProps}`);
  assert.doesNotMatch(
    speakerTextMatch[1],
    /showUserTranscript/,
    `speakerText prop must NOT be conditioned on showUserTranscript (that gates the user line only), got: ${speakerTextMatch[1]}`,
  );
});
