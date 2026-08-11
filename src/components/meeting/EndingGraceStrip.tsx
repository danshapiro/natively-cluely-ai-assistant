// §3.5 ENDING_GRACE strip: directly above the provenance badge —
// "{App} released the mic · ending in 0:{ss}" with an inline Keep recording button.
export default function EndingGraceStrip({ appName, secondsLeft, onKeep }: {
    appName: string; secondsLeft: number; onKeep: () => void;
}) {
    const ss = String(Math.max(0, secondsLeft)).padStart(2, '0');
    return (
        <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-1 text-[12px] text-amber-200 backdrop-blur-xl">
            <span>{appName} released the mic · ending in 0:{ss}</span>
            <button
                type="button"
                onClick={onKeep}
                className="rounded-full bg-amber-400 px-2 py-0.5 text-[11px] font-semibold text-black hover:brightness-110"
            >
                Keep recording
            </button>
        </div>
    );
}
