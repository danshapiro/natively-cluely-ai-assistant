$ErrorActionPreference = 'Stop'
$buildDir = Join-Path $env:TEMP 'iago-build'
if (!(Test-Path $buildDir)) {
    git clone --branch main "\\wsl.localhost\Ubuntu\home\dan\code\iago" $buildDir
}
Set-Location $buildDir
git fetch origin
git reset --hard origin/main
Write-Output "HEAD after refresh:"
git log --oneline -1
Set-Location (Join-Path $buildDir 'tools\poc\gate3-loopback-keepalive')
Write-Output "Building (release, no run)..."
cargo build --release
Write-Output "BUILD_DONE"
