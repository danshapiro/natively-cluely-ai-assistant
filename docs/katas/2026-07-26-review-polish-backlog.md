# Kata: Review polish backlog from the July 2026 modernization runs

**Filed**: 2026-07-26
**Severity**: LOW — cosmetic/minor items triaged acceptable-as-is by reviewers

## Evidence

Accumulated minor findings from five reviewed-and-merged branches
(gpt-5-6-model-config, accent-gold-crimson, post-rebrand-visual-qa,
atkinson-font-followups, aladin-brand-font). None blocking; all recorded by the
final whole-branch or delta reviews.

## Work

- gpt-5-6-model-config: stale comments, a redundant timeout, an unused import
- accent-gold-crimson: modern-scoped focus-ring token; tokenize hardcoded
  near-black text values (#1A1A1A family); stale plan-doc line
- post-rebrand-visual-qa: remove dead `ignoreBlur` flag; dedupe the repeated
  popup-close code; tighten a couple of test patterns
- aladin-brand-font: vite.config.mts indentation nit; README prose imprecision;
  guard-regex pins config presence rather than behavior
- Free-tier OpenAI keys now fail the key test (deliberate: gpt-5.6 needs paid
  tier) — consider a friendlier error message pointing at the tier requirement
- Effort-suffix composites (`gpt-5.6-sol#low`): no validation on hand-typed
  suffixes; raw composite IDs leak into a few log lines and Help text

## References

- Recipe session recaps 2026-07-24..26 (the-usual runs)
