import { isFixtureMode } from './captureFactory';
import { FixtureAudioProbe, loadCandidateSamples, type DiscoveryFixtureCandidateSpec } from './FixtureAudioProbe';

// Discovery-fixture manifest + probe factory (Task 4.6, design doc Section
// 8's "fixture harness -- N racing candidates" gap). Fully opt-in: inert
// unless BOTH isFixtureMode() (IAGO_FIXTURE_MIC/IAGO_FIXTURE_SPEAKER, dev-only
// unpackaged build) AND IAGO_FIXTURE_DISCOVERY_CANDIDATES are set -- mirrors
// captureFactory.ts's own isFixtureMode() gating pattern so normal fixture
// runs (the existing single-capture-per-channel scenario) and, a fortiori,
// normal production runs are completely unaffected.
//
// electron/main.ts is the ONLY caller: armAudioDiscovery uses
// getDiscoveryFixtureCandidateIds() in place of AudioDevices.getInputDevices()/
// getOutputDevices() when active, and discoveryOpenCandidates uses
// openDiscoveryFixtureProbe() in place of NativeModule.openAudioProbe().

export type DiscoverySide = 'mic' | 'speaker';

export interface DiscoveryFixtureSideManifest {
  /** Informational only -- the winner is whichever candidate's script actually crosses the energy floor. */
  winner?: string;
  candidates: Array<DiscoveryFixtureCandidateSpec & { deviceId: string }>;
}

export interface DiscoveryFixtureManifest {
  mic?: DiscoveryFixtureSideManifest;
  speaker?: DiscoveryFixtureSideManifest;
}

let cachedManifest: DiscoveryFixtureManifest | null | undefined; // undefined = not parsed yet, null = parse failed/absent
let cachedManifestEnvValue: string | undefined;

function parseManifest(): DiscoveryFixtureManifest | null {
  const raw = process.env.IAGO_FIXTURE_DISCOVERY_CANDIDATES;
  if (!raw) return null;
  // Re-parse if the env value has changed since the last parse (defends
  // against stale cache across fixture test-runner re-execs in the same
  // process, though production/dev never mutates this env var mid-run).
  if (cachedManifest !== undefined && cachedManifestEnvValue === raw) return cachedManifest;
  cachedManifestEnvValue = raw;
  try {
    cachedManifest = JSON.parse(raw) as DiscoveryFixtureManifest;
  } catch (err) {
    console.error('[AudioDiscovery] IAGO_FIXTURE_DISCOVERY_CANDIDATES is not valid JSON -- discovery-fixture mode disabled:', err);
    cachedManifest = null;
  }
  return cachedManifest;
}

/** True only when fixture mode AND a (parseable) discovery-candidate manifest are both active. */
export function isDiscoveryFixtureMode(): boolean {
  return isFixtureMode() && parseManifest() !== null;
}

function sideManifest(side: DiscoverySide): DiscoveryFixtureSideManifest | undefined {
  const manifest = parseManifest();
  return manifest ? manifest[side] : undefined;
}

/** Candidate device ids for `side`, in manifest order -- replaces AudioDevices enumeration in discovery-fixture mode. */
export function getDiscoveryFixtureCandidateIds(side: DiscoverySide): string[] {
  return (sideManifest(side)?.candidates ?? []).map((c) => c.deviceId);
}

// Loaded candidate PCM is cached per (side, deviceId) so re-opening the same
// candidate across an ARMED -> winnerFailed -> re-ARMED cycle doesn't re-read
// (or re-generate) its script every time.
const sampleCache = new Map<string, Float32Array>();

function cacheKey(side: DiscoverySide, deviceId: string): string {
  return `${side}::${deviceId}`;
}

/**
 * Constructs a fresh FixtureAudioProbe for `deviceId` on `side`, scripted from
 * the manifest's candidate entry. Throws if the manifest has no matching
 * candidate -- discoveryOpenCandidates' existing try/catch around each
 * candidate open treats that identically to a real probe failing to open
 * (dropped, logged, does not abort the rest of the race).
 */
export function openDiscoveryFixtureProbe(side: DiscoverySide, deviceId: string): FixtureAudioProbe {
  const candidate = (sideManifest(side)?.candidates ?? []).find((c) => c.deviceId === deviceId);
  if (!candidate) {
    throw new Error(`[AudioDiscovery] no discovery-fixture candidate manifest entry for ${side}/${deviceId}`);
  }
  const key = cacheKey(side, deviceId);
  let samples = sampleCache.get(key);
  if (!samples) {
    samples = loadCandidateSamples(candidate);
    sampleCache.set(key, samples);
  }
  return new FixtureAudioProbe(deviceId, samples);
}
