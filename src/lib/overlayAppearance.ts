import type React from 'react';

export type OverlayTheme = 'light' | 'dark';

export interface OverlayAppearance {
    shellStyle: React.CSSProperties;
    pillStyle: React.CSSProperties;
    transcriptStyle: React.CSSProperties;
    subtleStyle: React.CSSProperties;
    chipStyle: React.CSSProperties;
    inputStyle: React.CSSProperties;
    controlStyle: React.CSSProperties;
    iconStyle: React.CSSProperties;
    codeBlockStyle: React.CSSProperties;
    codeHeaderStyle: React.CSSProperties;
    dividerStyle: React.CSSProperties;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export const OVERLAY_OPACITY_MIN = 0.35;
export const OVERLAY_OPACITY_MAX = 1;
/** @deprecated Use getDefaultOverlayOpacity() for theme-aware default. */
export const OVERLAY_OPACITY_DEFAULT = 0.65;
export const OVERLAY_OPACITY_DEFAULT_DARK = 0.80;
export const OVERLAY_OPACITY_DEFAULT_LIGHT = 0.70;

/** Returns the correct default opacity based on the currently active theme. */
export const getDefaultOverlayOpacity = (): number =>
    document.documentElement.getAttribute('data-theme') === 'light'
        ? OVERLAY_OPACITY_DEFAULT_LIGHT
        : OVERLAY_OPACITY_DEFAULT_DARK;

export const clampOverlayOpacity = (opacity: number) => clamp(opacity, OVERLAY_OPACITY_MIN, OVERLAY_OPACITY_MAX);

// All opacity -> alpha/blur math used to live here, duplicated (and slightly
// diverged) from a parallel set of CSS custom properties in src/index.css.
// That duplication is exactly what let some overlay elements respect the
// Interface Opacity slider while others silently drifted from it. The math
// now lives in EXACTLY ONE place: the `--overlay-*` custom properties in
// index.css, driven by `--overlay-opacity` (set on the overlay root - see
// App.tsx) and the derived `--overlay-strength` normalization.
//
// This function keeps its original signature (opacity, theme) so every call
// site keeps working unchanged, but its body is now a frozen object of
// `var(--overlay-*)` references - it computes no math. `opacity` and `theme`
// are intentionally unused: the CSS variables react to the live
// `--overlay-opacity` custom property and the `[data-theme]` attribute on
// the ancestor tree directly, not to a JS-computed snapshot.
const OVERLAY_APPEARANCE: OverlayAppearance = Object.freeze({
    shellStyle: {
        backgroundColor: 'var(--overlay-panel-bg)',
        borderColor: 'var(--overlay-border)',
        boxShadow: 'none',
        backdropFilter: 'blur(var(--overlay-shell-blur)) saturate(140%)',
        WebkitBackdropFilter: 'blur(var(--overlay-shell-blur)) saturate(140%)',
    },
    pillStyle: {
        backgroundColor: 'var(--overlay-pill-bg)',
        borderColor: 'var(--overlay-border)',
        boxShadow: 'none',
        backdropFilter: 'blur(var(--overlay-pill-blur)) saturate(136%)',
        WebkitBackdropFilter: 'blur(var(--overlay-pill-blur)) saturate(136%)',
    },
    transcriptStyle: {
        backgroundColor: 'transparent',
        borderBottomColor: 'transparent',
        backdropFilter: 'none',
        WebkitBackdropFilter: 'none',
    },
    subtleStyle: {
        backgroundColor: 'var(--overlay-chip-bg)',
        borderColor: 'var(--overlay-border-soft)',
    },
    chipStyle: {
        backgroundColor: 'var(--overlay-chip-bg)',
        borderColor: 'transparent',
    },
    inputStyle: {
        backgroundColor: 'var(--overlay-input-bg)',
        borderColor: 'var(--overlay-border-soft)',
    },
    controlStyle: {
        backgroundColor: 'var(--overlay-control-bg)',
        borderColor: 'var(--overlay-border)',
    },
    iconStyle: {
        backgroundColor: 'var(--overlay-icon-bg)',
    },
    codeBlockStyle: {
        backgroundColor: 'var(--overlay-code-bg)',
        borderColor: 'var(--overlay-code-border)',
    },
    codeHeaderStyle: {
        backgroundColor: 'var(--overlay-code-header-bg)',
        borderBottomColor: 'var(--overlay-code-border)',
    },
    dividerStyle: {
        backgroundColor: 'var(--overlay-divider)',
    },
});

export const getOverlayAppearance = (_opacity: number, _theme: OverlayTheme): OverlayAppearance =>
    OVERLAY_APPEARANCE;
