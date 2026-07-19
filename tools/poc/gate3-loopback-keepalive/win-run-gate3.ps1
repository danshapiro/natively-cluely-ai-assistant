$ErrorActionPreference = 'Stop'
$buildDir = Join-Path $env:TEMP 'iago-build'
$workDir = Join-Path $buildDir 'tools\poc\gate3-loopback-keepalive'
$logPath = Join-Path $env:TEMP 'gate3-result.log'
$errPath = Join-Path $env:TEMP 'gate3-result.err.log'
if (Test-Path $logPath) { Remove-Item $logPath -Force }
if (Test-Path $errPath) { Remove-Item $errPath -Force }

Set-Location $workDir

# Identify the current default playback (Render) device so we know which
# endpoint the beeps below will actually go to.
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    function Await($WinRtTask, $ResultType) {
        $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
        $netTask = $asTask.Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        $netTask.Result
    }
    [Windows.Media.Devices.MediaDevice,Windows.Media.Devices,ContentType=WindowsRuntime] | Out-Null
    $defaultRenderId = [Windows.Media.Devices.MediaDevice]::GetDefaultAudioRenderId([Windows.Media.Devices.AudioDeviceRole]::Default)
    Write-Output "DEFAULT_RENDER_ID: $defaultRenderId"
} catch {
    Write-Output "DEFAULT_RENDER_ID: <lookup failed: $($_.Exception.Message)>"
}
try {
    Get-CimInstance -ClassName Win32_SoundDevice | Where-Object { $_.Status -eq 'OK' } | ForEach-Object {
        Write-Output "SOUND_DEVICE: $($_.Name)"
    }
} catch {}

$proc = Start-Process -FilePath 'cargo' -ArgumentList @('run','--release') `
    -WorkingDirectory $workDir -NoNewWindow -PassThru `
    -RedirectStandardOutput $logPath -RedirectStandardError $errPath

Write-Output "Started cargo run (PID=$($proc.Id)). Waiting 2s for candidate enumeration..."
Start-Sleep -Seconds 2

Write-Output "PLAYING AUDIO on the default output device for ~10s (within the 15s window)..."
for ($i = 0; $i -lt 11; $i++) {
    [System.Media.SystemSounds]::Beep.Play()
    Start-Sleep -Milliseconds 850
}
Write-Output "Done playing audio."

$proc.WaitForExit()
Write-Output "RUN_DONE (exit code $($proc.ExitCode))"

Write-Output "----- gate3-result.log -----"
Get-Content $logPath
if (Test-Path $errPath) {
    $errContent = Get-Content $errPath -Raw
    if ($errContent -and $errContent.Trim().Length -gt 0) {
        Write-Output "----- stderr -----"
        Write-Output $errContent
    }
}
