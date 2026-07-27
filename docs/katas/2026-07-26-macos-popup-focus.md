# Kata: macOS follow-up for popup close-on-app-switch

**Filed**: 2026-07-26
**Severity**: LOW — macOS-only, unverifiable from the Windows/WSL dev loop

## Evidence

The 2026-07-25 popup-focus rework (settings + model-selector close on outside-click /
app-switch) ships a focus heuristic ("wait one tick, then check if any app window has
focus") that is supported by Electron source reading but has no documented guarantee,
and could only be verified on Windows. macOS NSPanel non-activating blur semantics are
the documented-unreliable case (see comment history in
`electron/ModelSelectorWindowHelper.ts`).

The accepted-path decision (A12, docs/plans/2026-07-25-post-rebrand-visual-qa.md)
recorded a native macOS focus-observer approach as the follow-up fix.

## Work

- On macOS hardware: run the manual QA checklist focus items
  (docs/plans/verification/2026-07-25-post-rebrand-visual-qa-manual-checklist.md)
- If the heuristic misbehaves: implement the native observer approach documented in
  the plan (NSApplication didResignActiveNotification path)

## References

- docs/plans/2026-07-25-post-rebrand-visual-qa.md (assumption A12)
