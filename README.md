# Iago

Iago is a personal local desktop assistant. It runs as an Electron app on Windows, with the source edited from WSL and built from the Windows checkout.

## What It Does

- Starts live assistance sessions from the desktop launcher.
- Captures microphone and system audio with configurable speech-to-text providers.
- Shows transcript-aware suggestions, answers, recaps, and follow-up questions.
- Supports saved custom modes, reference documents, and local-first profile context.
- Preserves existing local data by continuing to use the legacy application data path.

## Local Development

Edit from WSL:

```bash
npm run typecheck:electron
npx tsc --noEmit --pretty false --incremental false --tsBuildInfoFile /tmp/iago-renderer.tsbuildinfo
```

Build and install from Windows:

```powershell
cd <windows-build-checkout>
git pull
npm install
npm run dist
release\Iago-Setup-<version>.exe /S
Start-Process "$env:LOCALAPPDATA\Programs\Iago\Iago.exe"
```

The packaged app does not use `.env`. Keep API keys and credentials in local settings only.
