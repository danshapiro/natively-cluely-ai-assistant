// §3.5: small pill, lower-left; 12 px, 60% opacity, ghost background, pointer-events off.
// Rendered only while the live meeting is auto-detected. Inherits the overlay's content
// protection, so provenance never leaks into screen shares.
export default function OverlayProvenanceBadge({ appName, kept }: { appName: string; kept: boolean }) {
    return (
        <div className="pointer-events-none rounded-full bg-black/30 px-2.5 py-1 text-[12px] text-white/60">
            auto-detected · {appName}{kept ? ' · kept' : ''}
        </div>
    );
}
