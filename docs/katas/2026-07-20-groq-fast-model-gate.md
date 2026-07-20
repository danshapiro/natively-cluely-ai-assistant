# Kata: Fast-model gate — groq endpoint 404

**Filed**: 2026-07-20
**Severity**: HIGH — kills live dynamic actions every meeting

## Evidence

2026-07-20 meeting, `main-2026-07-20.log`:

```
271x  Fast-model gate error (model=groq/llama-3.1-8b-instant): 404 This model is not
      supported in the v1/chat/completions endpoint. Use the v1/responses endpoint instead.
```

The primary path for real-time action/trigger detection was 100% dead for the entire
meeting (271 consecutive failures, zero successes).

## Work

- Migrate the groq call to the `v1/responses` endpoint, **or** switch the fast-model
  gate to a model still served on `chat/completions`.
- Add a startup/log-once health check so a dead gate is loud (single WARN on first
  failure, not 271 identical ERROR lines with no escalation).

## Note

The Codex CLI fallback path was ALSO broken (`--ask-for-approval` removed in
codex-cli 0.144.x) — fixed in commit `0887732`. After the next rebuild the fallback
works, but the primary groq path remains dead until this kata is done, so every
meeting still burns through 271 failed primary attempts before falling back.

## Related

13 pre-existing test failures in the `DynamicActionEngine` /
`Issue315CodexFastModeModelOverride` / `CodexCliServiceModelRegistryRepoint` suites
appear related to this model-routing problem — verify and fix together.

## References

- `main-2026-07-20.log` (271x error above)
- Commit `0887732` — fix(codex): replace removed --ask-for-approval flag with
  -c approval_policy config (codex-cli 0.144.x)
