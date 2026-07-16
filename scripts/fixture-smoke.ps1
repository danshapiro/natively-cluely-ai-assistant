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
  [int]$TimeoutMinutes = 8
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
exit $verifyExit
