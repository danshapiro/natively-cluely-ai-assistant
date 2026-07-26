# Gold/Crimson Accent Rebrand — Manual Visual Checklist (Windows build)

Build per AGENTS.md (commit in WSL → fetch/reset in %TEMP%\iago-build →
`npm run dist` → install). Check EVERY item in all four combinations:
dark/light (Settings → theme) × default/modern (meeting interface theme),
at 100% overlay opacity (the default).

- [ ] Send button (meeting overlay): gold fill, dark text readable, hover state visible. MODERN: gold→crimson jelly gradient + gloss + hover lift + press effect all still fire (selector-hook regression check).
- [ ] User chat bubble: gold wash (default theme) / jelly gradient with readable dark text (modern).
- [ ] User bubble (modern): amber-tail gradient, dark text readable to the bubble's bottom edge; send button keeps the crimson tail.
- [ ] Focus rings (keyboard-Tab through Settings and the overlay): gold, visible in both themes; modern overlay ring visible against the slate panel.
- [ ] Toggles (Settings, Phone Mirror): ON = gold; the LAN-expose toggle stays AMBER with a gold focus ring; passthrough toggle is ORANGE.
- [ ] Primary action buttons (Settings save, Update modal buttons, onboarding): gold/amber fills, text readable in BOTH themes (near-black on gold in dark; white on the deepened amber #A55B00 in light), disabled state visibly muted.
- [ ] Links (meeting details markdown, AI response cards): gold family (deepened amber #A55B00 in light), readable in both themes and both interface themes. Note: light links sit at ~3.9:1 on the darkest modern-light card stop (marginal — eyeball it).
- [ ] Light theme overlay: warm (not blue) tint on panels/pills/dividers; selection highlight warm.
- [ ] Info-card categories (Help settings, About): gold / orange / rose / stone families all mutually distinguishable; provider select icons/badges correct.
- [ ] ERROR states unchanged: recording-stop button, validation errors, red pulses — still the old bright red, clearly distinct from brand crimson.
- [ ] WARNING states unchanged: amber callouts and permission warnings.
- [ ] Launcher: gold wash gradient, progress bar, "Finalizing..." spinner all gold; refresh glow gold.
- [ ] Onboarding permissions toaster + full screen: gold chips/gradients, no blue halo. "Open Settings" CTA and the active step buttons: near-black text readable on the gold->amber gradient in BOTH themes (light theme especially — never white-on-gold).
- [ ] Interface card "What should I answer?" pill: near-black text readable on the gradient in both themes; the circular arrow button keeps the crimson tail with its white icon.
- [ ] Browser extension popup: gold primary button, readable text, hover darkens (never white-on-bright-gold), gold focus ring.
- [ ] Update modal: gold progress bar + buttons.
- [ ] Launcher start button: idle state = gold gradient with readable near-black label (amber-capped tail); active meeting state = green layer with white label; both readable in both themes.
