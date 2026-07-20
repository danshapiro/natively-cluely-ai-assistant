import React, { useEffect, useRef } from 'react';

interface ChannelStatus {
    status: 'connected' | 'reconnecting' | 'failed' | 'awaiting-audio';
    error?: string;
    provider?: string;
}

interface RollingTranscriptProps {
    /** User-line text (mic speech). Empty string hides that row's content but keeps layout. */
    userText: string;
    /** Speaker-line text (interviewer / system audio speech). */
    speakerText: string;
    isActive?: boolean;
    surfaceStyle?: React.CSSProperties;
    interviewerChannel?: ChannelStatus;
    microphoneChannel?: ChannelStatus;
}

/**
 * A single scrolling transcript row — the horizontally-scrolling, right-aligned
 * marquee idiom shared by both the user and speaker lines. Extracted so each
 * line scrolls independently (design doc Section 4: two-line transcript).
 */
const TranscriptRow: React.FC<{
    text: string;
    isActive: boolean;
    isNormal: boolean;
    showTranscriptText: boolean;
    surfaceStyle?: React.CSSProperties;
    placeholder: string;
}> = ({ text, isActive, isNormal, showTranscriptText, surfaceStyle, placeholder }) => {
    const containerRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (containerRef.current && showTranscriptText && text) {
            containerRef.current.scrollLeft = containerRef.current.scrollWidth;
        }
    }, [text, showTranscriptText]);

    if (!showTranscriptText) return null;

    return (
        <div className="w-[90%] mx-auto pt-2">
            <div
                ref={containerRef}
                className="overflow-hidden whitespace-nowrap scroll-smooth overlay-transcript-surface transition-all duration-500 text-right"
                style={{
                    ...surfaceStyle,
                    maskImage: 'linear-gradient(to right, transparent, black 10%, black 90%, transparent)',
                }}
            >
                <span className="inline-flex items-center text-[13px] italic leading-7 text-[var(--overlay-text-muted)] transition-all duration-300">
                    {text || placeholder}
                    {isActive && isNormal && (
                        <span className="inline-flex items-center ml-2">
                            <span className="w-[3px] h-[3px] bg-emerald-400/70 rounded-full animate-pulse" />
                        </span>
                    )}
                </span>
            </div>
        </div>
    );
};

const RollingTranscript: React.FC<RollingTranscriptProps> = ({
    userText, speakerText, isActive = true, surfaceStyle,
    interviewerChannel, microphoneChannel,
}) => {
    const intStatus = interviewerChannel?.status ?? 'connected';
    const micStatus = microphoneChannel?.status ?? 'connected';
    const anyAwaitingAudio = intStatus === 'awaiting-audio' || micStatus === 'awaiting-audio';
    const isNormal = intStatus === 'connected' && micStatus === 'connected' && !anyAwaitingAudio;
    const showUserRow = micStatus !== 'failed';
    const showSpeakerRow = intStatus !== 'failed';

    return (
        <div className="relative w-full">
            <div
                className="relative w-full overflow-hidden"
                style={{
                    maskImage: 'linear-gradient(to bottom, black 60%, transparent 100%)',
                    WebkitMaskImage: 'linear-gradient(to bottom, black 60%, transparent 100%)',
                }}
            >
                <TranscriptRow
                    text={userText}
                    isActive={isActive}
                    isNormal={isNormal}
                    showTranscriptText={showUserRow}
                    surfaceStyle={surfaceStyle}
                    placeholder="Listening…"
                />
                <TranscriptRow
                    text={speakerText}
                    isActive={isActive}
                    isNormal={isNormal}
                    showTranscriptText={showSpeakerRow}
                    surfaceStyle={surfaceStyle}
                    placeholder="Listening…"
                />
            </div>
        </div>
    );
};

export default RollingTranscript;