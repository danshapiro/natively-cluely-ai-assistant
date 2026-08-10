# Fixture smoke test runner (Windows-only).
#
# Runs the app in dev-only fixture playback mode (see electron/FixtureRun.ts /
# tools/audio-fixtures/README.md) against a short pre-generated audio fixture,
# waits for the autorun to complete, tears down the process tree, and verifies
# the JSONL run log with tools/audio-fixtures/verify-run.mjs.
#
# Usage (from the repo checkout root on Windows):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/fixture-smoke.ps1
#   # or: npm run test:fixture-smoke
#
# Exit code: verify-run.mjs's exit code (0 = PASS), or 1 on runner failure.

param(
  [string]$Fixture = "dnd-smoke",
  [string]$Mode = "dnd-dm-helper",
  [string]$Stt = "local-whisper",
  [int]$TimeoutMinutes = 8,
  # Task 4.7 (design Section 8): a second scenario, built on the Task 4.6
  # N-candidate fixture harness, proving Auto-mode discovery end-to-end
  # (correct candidate latches, opening words present via pre-roll, no
  # capture-issue warning while ARMED). Runs by default alongside the
  # existing scenario above (untouched); pass -SkipDiscovery to run only
  # the original scenario.
  [switch]$SkipDiscovery,
  [int]$DiscoveryTimeoutMinutes = 8
)

$ErrorActionPreference = "Stop"

# Assume CWD = repo checkout root (how npm run invokes scripts).
$repoDir = (Get-Location).Path
if (-not (Test-Path (Join-Path $repoDir "package.json"))) {
  Write-Error "scripts/fixture-smoke.ps1 must be run from the repo checkout root (package.json not found in $repoDir)."
  exit 1
}

$micWav = Join-Path $repoDir "test\fixtures\audio\$Fixture.mic.wav"
$speakerWav = Join-Path $repoDir "test\fixtures\audio\$Fixture.speaker.wav"
foreach ($wav in @($micWav, $speakerWav)) {
  if (-not (Test-Path $wav)) {
    Write-Error "Fixture WAV not found: $wav (generate it with tools/audio-fixtures/generate.mjs)."
    exit 1
  }
}

# Seed a fixture userData dir with the real installed app's saved window
# bounds (%APPDATA%\Iago\window-bounds.json), so the smoke-test window opens
# wherever the user keeps their Iago window (out of the way) instead of the
# default centered-top placement. Fixture runs get isolated userData (see
# electron/fixtureUserData.ts), which is otherwise empty. Harmless if the
# real file doesn't exist yet, and the app's own off-screen guard resets any
# bounds that are no longer usable on the current display layout.
function Copy-RealWindowBounds([string]$userDataDir) {
  $realBounds = Join-Path $env:APPDATA "Iago\window-bounds.json"
  if (Test-Path $realBounds) {
    New-Item -ItemType Directory -Force -Path $userDataDir | Out-Null
    Copy-Item $realBounds (Join-Path $userDataDir "window-bounds.json") -Force
  }
}

$log = Join-Path $env:TEMP "iago-fixture-$Fixture.jsonl"
$devOut = Join-Path $env:TEMP "iago-dev-out-$Fixture.log"
Remove-Item $log -ErrorAction SilentlyContinue
Remove-Item $devOut -ErrorAction SilentlyContinue

$env:IAGO_FIXTURE_MIC = $micWav
$env:IAGO_FIXTURE_SPEAKER = $speakerWav
if ($Mode -ne "") { $env:IAGO_FIXTURE_MODE = $Mode }
if ($Stt -ne "") { $env:IAGO_FIXTURE_STT = $Stt }
$env:IAGO_FIXTURE_AUTORUN = "1"
$env:IAGO_FIXTURE_LOG = $log
$env:IAGO_FIXTURE_TIMEOUT_MS = [string]($TimeoutMinutes * 60 * 1000)

# This scenario relies on fixtureUserData.ts's default isolated dir; pin it
# explicitly so the bounds seed below deterministically targets the same dir.
$fixtureUserData = Join-Path $env:TEMP "iago-fixture-userdata"
$env:IAGO_FIXTURE_USER_DATA = $fixtureUserData
Copy-RealWindowBounds $fixtureUserData

Write-Output "SMOKE: starting npm start (fixture=$Fixture mode=$Mode stt=$Stt timeout=${TimeoutMinutes}m)"
Write-Output "SMOKE: run log    : $log"
Write-Output "SMOKE: dev console: $devOut"

$proc = Start-Process -FilePath "cmd.exe" `
  -ArgumentList "/c", "npm start > `"$devOut`" 2>&1" `
  -WorkingDirectory $repoDir -PassThru -WindowStyle Hidden

# Poll for the run_end line the autorun driver writes just before quitting.
$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$result = "timeout"
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 5
  if ((Test-Path $log) -and (Select-String -Path $log -Pattern 'run_end' -Quiet)) { $result = "run_end"; break }
  if ($proc.HasExited) { $result = "proc_exited"; break }
}
Write-Output "SMOKE: run finished ($result). Tearing down process tree..."

# Grace period for the app's own exit path (FixtureRun flushes + app.exit),
# then hard-kill the launcher tree AND any node/electron children still
# anchored in this checkout (vite dev server, wait-on, electron main).
Start-Sleep -Seconds 3
& taskkill /PID $proc.Id /T /F *> $null
Get-CimInstance Win32_Process -Filter "Name = 'node.exe' or Name = 'electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*$repoDir*" } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F 2>$null }

if (-not (Test-Path $log)) {
  Write-Output "SMOKE: FAIL - no run log was produced ($result). See dev console: $devOut"
  exit 1
}

Write-Output ""
& node (Join-Path $repoDir "tools\audio-fixtures\verify-run.mjs") $log --expect-actions dm_scene_break,dm_rules_question
$verifyExit = $LASTEXITCODE

Write-Output ""
Write-Output "SMOKE: run log    : $log"
Write-Output "SMOKE: dev console: $devOut"

if ($SkipDiscovery) {
  exit $verifyExit
}

# ─── Discovery scenario (Task 4.7, design Section 8) ────────────────────────
#
# Second, independent app invocation: 'auto' prefs (both sides) + the Task
# 4.6 N-candidate fixture-discovery manifest, using the SAME dnd-smoke WAVs
# as both the winning candidate's ARMED-phase script AND the post-HANDOFF
# live IAGO_FIXTURE_MIC/SPEAKER continuation (see FixtureCapture's
# startOffsetBytes option / tools/audio-fixtures/README.md's "HANDOFF
# continuation" section for why this proves pre-roll prepend for real,
# rather than vacuously). Silent losers exercise loser teardown. Asserts:
#   (a) each side latches to its scripted winner device id
#   (b) each channel's transcript contains its known opening words
#       (dnd-smoke.timeline.json: speaker/"interviewer" opens with "Finally,
#       we made it to the vault door"; mic/"user" opens with "You see a
#       rusted iron door") -- pre-roll prepend proof
#   (c) no capture-issue warning fired while any side was ARMED
# The original scenario above is completely unaffected -- this is a
# separate process invocation with its own env vars and log file.

Write-Output ""
Write-Output "SMOKE: discovery scenario starting (fixture=dnd-smoke, auto/auto prefs, N-candidate race)..."

$discoveryLog = Join-Path $env:TEMP "iago-fixture-discovery.jsonl"
$discoveryDevOut = Join-Path $env:TEMP "iago-dev-out-discovery.log"
Remove-Item $discoveryLog -ErrorAction SilentlyContinue
Remove-Item $discoveryDevOut -ErrorAction SilentlyContinue

$discoveryMicWav = Join-Path $repoDir "test\fixtures\audio\dnd-smoke.mic.wav"
$discoverySpeakerWav = Join-Path $repoDir "test\fixtures\audio\dnd-smoke.speaker.wav"

$discoveryManifest = @{
  mic = @{
    winner = "fixture-mic-winner"
    candidates = @(
      @{ deviceId = "fixture-mic-winner"; wav = $discoveryMicWav }
      @{ deviceId = "fixture-mic-loser-1"; silentMs = 20000 }
      @{ deviceId = "fixture-mic-loser-2"; silentMs = 20000 }
    )
  }
  speaker = @{
    winner = "fixture-speaker-winner"
    candidates = @(
      @{ deviceId = "fixture-speaker-winner"; wav = $discoverySpeakerWav }
      @{ deviceId = "fixture-speaker-loser-1"; silentMs = 20000 }
      @{ deviceId = "fixture-speaker-loser-2"; silentMs = 20000 }
    )
  }
} | ConvertTo-Json -Depth 5 -Compress

# Fresh isolated userData for the discovery run -- a distinct process from
# the scenario above, so it must not share (or corrupt) that run's DB/lock.
$discoveryUserData = Join-Path $env:TEMP "iago-fixture-userdata-discovery"

$env:IAGO_FIXTURE_MIC = $discoveryMicWav
$env:IAGO_FIXTURE_SPEAKER = $discoverySpeakerWav
$env:IAGO_FIXTURE_DISCOVERY_CANDIDATES = $discoveryManifest
$env:IAGO_FIXTURE_MODE = "dnd-dm-helper"
$env:IAGO_FIXTURE_STT = $Stt
$env:IAGO_FIXTURE_AUTORUN = "1"
$env:IAGO_FIXTURE_LOG = $discoveryLog
$env:IAGO_FIXTURE_USER_DATA = $discoveryUserData
$env:IAGO_FIXTURE_TIMEOUT_MS = [string]($DiscoveryTimeoutMinutes * 60 * 1000)
Copy-RealWindowBounds $discoveryUserData

$discoveryProc = Start-Process -FilePath "cmd.exe" `
  -ArgumentList "/c", "npm start > `"$discoveryDevOut`" 2>&1" `
  -WorkingDirectory $repoDir -PassThru -WindowStyle Hidden

$discoveryDeadline = (Get-Date).AddMinutes($DiscoveryTimeoutMinutes)
$discoveryResult = "timeout"
while ((Get-Date) -lt $discoveryDeadline) {
  Start-Sleep -Seconds 5
  if ((Test-Path $discoveryLog) -and (Select-String -Path $discoveryLog -Pattern 'run_end' -Quiet)) { $discoveryResult = "run_end"; break }
  if ($discoveryProc.HasExited) { $discoveryResult = "proc_exited"; break }
}
Write-Output "SMOKE: discovery run finished ($discoveryResult). Tearing down process tree..."

Start-Sleep -Seconds 3
& taskkill /PID $discoveryProc.Id /T /F *> $null
Get-CimInstance Win32_Process -Filter "Name = 'node.exe' or Name = 'electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*$repoDir*" } |
  ForEach-Object { taskkill /PID $_.ProcessId /T /F 2>$null }

if (-not (Test-Path $discoveryLog)) {
  Write-Output "SMOKE: FAIL - no discovery run log was produced ($discoveryResult). See dev console: $discoveryDevOut"
  exit 1
}

Write-Output ""
& node (Join-Path $repoDir "tools\audio-fixtures\verify-discovery-run.mjs") $discoveryLog `
  --expect-latch mic=fixture-mic-winner `
  --expect-latch speaker=fixture-speaker-winner `
  --expect-opening user="you see" `
  --expect-opening interviewer="finally"
$discoveryVerifyExit = $LASTEXITCODE

Write-Output ""
Write-Output "SMOKE: discovery run log    : $discoveryLog"
Write-Output "SMOKE: discovery dev console: $discoveryDevOut"

if ($verifyExit -ne 0) { exit $verifyExit }
exit $discoveryVerifyExit
