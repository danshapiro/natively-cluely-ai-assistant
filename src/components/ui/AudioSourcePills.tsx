import React from 'react';

/**
 * Per-side audio source pill state (design doc Section 4/5).
 *
 * - mode 'auto': discovery is the source of truth. While `armed` is true the
 *   side is still listening for its winning candidate (ARMED/CONFIRMING/
 *   HANDOFF); the pill shows "Auto" with a soft pulsing dot instead of any
 *   banner (Section 1: "the pulsing dot is the only signal").
 * - mode 'pinned': a concrete device is in effect — either discovery latched
 *   a non-default winner, or the user manually picked a device. `resolvedName`
 *   is shown, truncated.
 */
export type AudioSourcePillState = {
  mode: 'auto' | 'pinned';
  armed: boolean;
  resolvedName?: string;
};

export type AudioSourceSide = 'mic' | 'speaker';

interface AudioSourcePillsProps {
  micState: AudioSourcePillState;
  speakerState: AudioSourcePillState;
  /** Parent wires this to open the device dropdown for the clicked side. */
  onOpenPicker: (side: AudioSourceSide) => void;
}

/** Hand-drawn inline mic icon — no emoji, no external assets. */
const MicIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    width="11"
    height="11"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <rect x="9" y="2" width="6" height="11" rx="3" />
    <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
    <line x1="12" y1="18" x2="12" y2="22" />
    <line x1="8" y1="22" x2="16" y2="22" />
  </svg>
);

/** Hand-drawn inline speaker icon — no emoji, no external assets. */
const SpeakerIcon: React.FC = () => (
  <svg
    viewBox="0 0 24 24"
    width="11"
    height="11"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M4 9v6h4l5 4V5L8 9H4z" />
    <path d="M17 8a5 5 0 0 1 0 8" />
  </svg>
);

const ICONS: Record<AudioSourceSide, React.FC> = {
  mic: MicIcon,
  speaker: SpeakerIcon,
};

/**
 * A single stacked source pill — narrow, row-aligned with its transcript
 * line. Isolated and dumb: no IPC here, just the click-through to the
 * parent-supplied onOpenPicker.
 */
const SourcePill: React.FC<{
  side: AudioSourceSide;
  state: AudioSourcePillState;
  onClick: () => void;
}> = ({ side, state, onClick }) => {
  const Icon = ICONS[side];
  const label = side === 'mic' ? 'Microphone source' : 'Speaker source';

  return (
    <button
      type="button"
      aria-label={label}
      title={state.mode === 'auto' ? 'Auto — click to pick a device' : state.resolvedName}
      onClick={onClick}
      className="flex items-center gap-1 rounded-full border px-1.5 py-0.5 overlay-status-pill-surface text-left no-drag hover:bg-white/10 transition-colors"
    >
      <span className="shrink-0 opacity-70">
        <Icon />
      </span>
      {state.mode === 'auto' ? (
        <span className="flex items-center gap-1">
          <span className="italic text-[10px] overlay-text-muted">Auto</span>
          {state.armed && (
            <span
              className="w-[4px] h-[4px] rounded-full bg-emerald-400/80 animate-pulse"
              aria-hidden="true"
            />
          )}
        </span>
      ) : (
        <span
          className="text-[10px] overlay-text-primary truncate max-w-[110px]"
          style={{ maxWidth: '110px' }}
        >
          {state.resolvedName || 'Unknown device'}
        </span>
      )}
    </button>
  );
};

/**
 * AudioSourcePills — Option C narrow left column (design doc Section 4):
 * two stacked pills (mic on top, speaker below) row-aligned with the
 * two-line transcript. Purely presentational — parent owns discovery
 * state and picker wiring.
 */
const AudioSourcePills: React.FC<AudioSourcePillsProps> = ({
  micState,
  speakerState,
  onOpenPicker,
}) => {
  return (
    <div className="flex flex-col gap-1.5 shrink-0 justify-center">
      <SourcePill side="mic" state={micState} onClick={() => onOpenPicker('mic')} />
      <SourcePill side="speaker" state={speakerState} onClick={() => onOpenPicker('speaker')} />
    </div>
  );
};

export default AudioSourcePills;
