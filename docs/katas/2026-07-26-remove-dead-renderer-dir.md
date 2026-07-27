# Kata: Remove the dead `renderer/` directory

**Filed**: 2026-07-26
**Severity**: LOW — context poisoning risk, zero runtime impact

## Evidence

2026-07-25 font investigation: `renderer/` is a stale second copy of app source —
not referenced by `vite.config.mts` (which aliases only `./src`), not the entry
point (root `index.html` loads `/src/main.tsx`), last touched by the port commit
`d599a32` (July 3). It carries its own divergent styles/font stack and repeatedly
misleads code sweeps (font/color audits had to explicitly exclude it).

## Work

- Confirm nothing imports from `renderer/` (build + grep)
- Delete the directory; run the exclude-and-baseline test protocol to confirm
  no behavioral change

## References

- 2026-07-25 explorer survey (font architecture investigation)
