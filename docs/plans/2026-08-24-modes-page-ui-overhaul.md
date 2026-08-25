# Modes page UI overhaul — agreed design and work items

**Date**: 2026-08-24
**Status**: implemented 2026-08-24 (this branch) — see git history; e2e cases updated/green under WSL+xvfb, 356/356 mode service tests, light+dark screenshots verified. Data reset of Dan's live DB performed at implementation time per this file.
**Follow-up same day**: Dan found the top TEMPLATE tile grid confusing (a mode-named list duplicating the rail). The grid was removed outright: the editor now shows a read-only provenance line ("Template: X — what it's for") plus the confirm-gated **Reset to template** button; templates stay a create-time choice only (to re-base a mode: create a new one). The template-switch confirm branch and `handleSaveTemplate` went away with it; the e2e failure case now covers mocked reset failure instead.
**Code**: branch `modes-profile-unification` (worktree `/home/dan/code/iago/.worktrees/modes-profile-unification`). The page is `src/components/settings/ModesSettings.tsx`, rendered as a centered modal from `src/App.tsx` (currently a fixed 860×620 box). Save path is `src/components/settings/modeSettingsSaveQueue.ts` (revision-checked autosave, ~800ms debounce).

## Where this came from

Dan asked for an examination of the Modes settings page. The review combined a full read of the component with screenshots of the real built app (Playwright + xvfb, isolated profile, a D&D mode created from its preset with documents attached). Dan went through the findings, made decisions, and redirected the core interaction model. This file is the agreement, in prose, written to hand to whoever implements it. Nothing here is implemented yet.

## The core change: one concept on the left rail

Today the left rail lists modes with a green dot on the active one, while the editor header separately repeats the state with an "Active" pill and "Set Active" / "Deactivate" buttons. Dan's call: these fight each other, and the rail keeps on the concept.

The left rail becomes a single-choice list. Its first row is **None** (just that word, no parenthetical). Below it are the modes. Choosing a mode turns it on and opens it for editing — picking and activating are the same gesture, indicated visually on the chosen row. Choosing None turns everything off and empties the right side; the right side then shows only the text `Choose a mode on the left to activate and edit` (no icon, no other chrome). When the page opens, the currently-active mode is selected; if nothing is active, None is selected and the right side is empty.

The "Active" pill, "Set Active" button, and "Deactivate" button are removed from the editor header entirely.

Two accepted consequences, deliberate and not to be "fixed": creating a new mode immediately turns it on and selects it (there is no create-for-later), and duplicating a mode immediately turns on and selects the copy. Both reverse with one click. A further accepted consequence: clicking a different mode during a live meeting switches the live assistant's behavior at that instant.

Duplicated modes are named `<original name> (copy)` — lowercase, in parentheses — replacing the current `"Copy"` suffix.

## Renaming

The mode-name field stays inline but gains an affordance so it reads as editable (a pencil hint or visible input styling) plus a brief saved acknowledgement when a rename lands. Attempting to rename a mode to a name that already belongs to another mode shows an error and does not save. Dan was explicit: this is a quality-of-life helper, not an invariant — a UI-level check and message, no database constraint machinery.

## Destructive actions ask first; edits don't

The page's rule becomes: anything that edits autosaves silently; anything that discards asks first. Three actions discard and each gets a confirmation with plain wording:

1. **Choosing a template tile.** Today a single tile click replaces the mode's prompts, jump-in triggers, and note sections with the template's starter content, with no confirmation. (Dan's live data shows this has already misfired in practice: both of his "General" modes currently carry the D&D DM Helper template.) The confirm says plainly what will happen: the starter content replaces the current prompts, triggers, and note sections, and current edits are discarded.
2. **Reset.** The reset button currently sits next to the System Prompt label with the tooltip "Reset to recommended," but it resets the entire mode, not just the prompt. Move it out of that label row, give it an honest label (it resets the mode to the template's starter content), and gate it on the same kind of confirm.
3. **Delete mode.** Today one click deletes with no undo. Add a confirm, and restyle the control as a visibly available danger button — the current 60%-opacity red text reads as disabled.

## Things to remove or fix outright

- **Remove the Export button.** It only logs to the console; there is no export.
- **Sticky error banner.** The shared failure banner currently sits at the top of the scrolled editor content, invisible when the user is at the bottom of the page. Make it sticky at the top of the editor pane. There is deliberately no "Saved ✓" chrome: silence means saved (the write is a local database write behind a ~0.8s debounce), and failure surfaces in the banner.
- **Close button.** The floating ✕ is absolutely positioned and overlaps scrolled content (and crowds the header buttons). Move it into a real sticky header for the editor pane.
- **Always-visible row actions.** Document pin/unpin/delete and note-section delete are hover-only today (`opacity-0` until group-hover) — an unpinned document row shows zero affordances. Render them always, subdued; hover may intensify.

## Plain language everywhere

Dan's directive: add click/hoverable affordances that say what each thing is for and what it does, avoiding jargon and any presumption that the reader knows how Iago works.

- Every section gets a small "?" affordance that opens one or two plain sentences about the section.
- Rename jargon to outcome language. Known offenders: the transcript-window sliders ("Recent transcript", "Quick check window", "Retrieval query window") need names and descriptions that say what changes for the user; note that the answer-context window and the auto-suggestion lookback window are different knobs that must not read as duplicates. The jump-in trigger **Priority** field gets a visible label and a plain explanation (when several triggers match at the same moment, the higher number goes first).
- The **Documents** section explains itself in plain words — the assistant only uses these when this mode is on; pinned documents are always included, unpinned ones are found when relevant. Rows show the filename and a plain size like "24 KB". Reading/index state becomes plain words ("Reading this file…", "Couldn't read this file" with the reason on hover), and failures are styled as failures, not gray text. Pin tooltips are plain ("Always include" / "Include when relevant"). If a pin can't be honored, the message says what the user can do, not an error code or internal budget number.
- The developer-level innards of Auto-Suggestions (the fast-gate model identifier string and its raw gate prompt) move behind an "Advanced" disclosure so the default view is plain.
- Durations are humanized ("7 min", not "420s") and bare threshold inputs get units.

## Polish batch

- The disabled "Add Section" control must still look like a button (today it is 30%-opacity text, nearly invisible).
- "Add trigger" must not persist an empty stub; a new trigger only saves once it has at least one non-empty pattern.
- Icon-only buttons get `aria-label`s (they are tooltip-only today).
- The General mode's delete protection must key on a durable marker (builtin/kind), not the mode's display name — renaming General currently exposes a delete button for it.
- Sidebar mode-name truncation and general density should survive the typography changes below.

## Typography and the modal box

Right-side type runs 10–13px today and Dan wants it bumped while still looking good: body and field text to 13px, section labels to 12px, helper text to roughly 11–12px, and the mode name to 24px. The modal is a fixed 860×620 box; widen it to roughly 960px and let it take more of the window height so the larger type breathes. Verify the result with fresh screenshots of the real app in both light and dark themes (top, middle, and bottom of the editor; the None empty state; a populated mode) before calling it done. The repo pattern for this exists: `tests/e2e/modes-settings-workflow.spec.ts` launches the real app under Playwright; the review that produced this file replayed that pattern under xvfb from WSL.

## Data cleanup (Dan's machine only)

Every mode in Dan's live database is testing detritus — nothing there is on purpose, including the two duplicate "General" modes, both of which carry the D&D template. This product has never shipped, so no compatibility or migration code is wanted. At implementation time: stop the app, take a fresh database backup, delete all mode rows and their attached documents and note sections, and let the (now atomic) factory seeding recreate the eight presets clean on the next launch. One caution learned this session: do not open the live database from WSL while the app runs (WAL shm unsupported over DrvFs); work on a copied file or on the Windows side with the app closed.

## Tests to update, not just add

The 21 `tests/e2e/modes-settings-workflow.spec.ts` tests and any unit tests pinning the old chrome need to track the new contract: the gone Set Active/Deactivate buttons and Active pill, the removed Export button, the `(copy)` duplicate naming, the confirm-gated template switch and reset, the None row and empty-right-side state. Where a test pinned a behavior that still exists through new UI (activation state, settings persistence, deletion), repoint it at the new controls rather than deleting coverage. Run the mode suites plus typecheck afterwards; the repo's suite baseline note: a set of pre-existing red tests on this branch is cataloged in the worktree's gate triage at `.worktrees/.the-usual-logs/modes-profile-unification/gate-final/triage-report.md` — compare against that list rather than expecting a fully green board.

## Explicit non-goals

No global save indicator. No subscription/plan gating anywhere in this UI (the remnant code for that is a separate kata, not this work). No migration or compatibility shim for old mode data. No restructuring of the page into tabs or collapsibles — the single scroll stays.
