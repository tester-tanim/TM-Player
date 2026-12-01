# TM Player

Tauri 2 + React + TypeScript + Tailwind media player using libmpv, with local
media playback and YouTube URL streaming.

The player uses a frameless dark library header and a translucent playback HUD
with seek, ±10-second skip, play/pause, volume, mute, and fullscreen controls.
Its visual direction takes high-level inspiration from
[VLC Reborn](https://github.com/shahaayush265/vlcreborn), with this app's UI
implemented independently.

Choose between **Nothing Signature**, **Material Theme**, **Charcoal Accent**,
**Glassmorphism**, **Neon / Synthwave**, **Minimal Light**, and
**Album-art Adaptive** from the settings panel. The selected appearance is
remembered between sessions. Album-art Adaptive samples embedded/external audio
cover art with libmpv, or a YouTube thumbnail with yt-dlp; when no artwork is
available it uses a teal fallback accent.

## Windows setup

1. Install Visual Studio 2022 Build Tools with the **Desktop development with C++** workload.
2. Download the matching 64-bit libmpv development build and copy `libmpv-2.dll` next to `TM Player.exe`:
   - https://sourceforge.net/projects/mpv-player-windows/
   - Official mpv builds: https://mpv.io/installation/
3. Run:

   ```powershell
   npm install
   npm run tauri:dev
   ```

`npm run tauri:build` names the app executable `TM Player.exe`. When Windows
installers are built, it also creates exact-name copies while retaining
Tauri's versioned artifacts:

- `src-tauri\target\release\bundle\nsis\TM Player.EXE` (NSIS installer)
- `src-tauri\target\release\bundle\msi\TM Player.MSI` (MSI installer)

The Tauri bundler downloads the NSIS and WiX build tools when needed, so a
separate system-wide install is not required. Allow network access during the
first installer build.

## In-app updates and publishing releases

The desktop app checks GitHub Releases on startup and at the configured
interval (six hours by default) when automatic checks are enabled. Users can
also check manually from **Settings → Updates**. Only stable
`vMAJOR.MINOR.PATCH` releases are offered. Update packages are verified with
Tauri's minisign signature and the SHA-256 digest published by GitHub before
the installer is launched.

One-time repository setup:

1. Keep the updater private key generated for this app in a secure backup
   outside the repository. It is at
   `%USERPROFILE%\.tauri\tm-player-updater.key` on the machine where it was
   generated. Never commit or share it. Do not generate a replacement: the
   matching public key is already configured in `src-tauri/tauri.conf.json`,
   and replacing the key would prevent existing installations from accepting
   future updates.
2. In the GitHub repository, add an Actions secret named
   `TAURI_SIGNING_PRIVATE_KEY` containing the complete private-key file
   contents. Add `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` only if the key has a
   password.
3. Ensure Actions are enabled and the workflow has permission to create
   releases (`contents: write`).

To copy the existing key to the clipboard without printing it in the terminal,
run this in PowerShell, then paste it into the GitHub Actions secret:

```powershell
$keyPath = Join-Path $env:USERPROFILE ".tauri\tm-player-updater.key"
if (-not (Test-Path $keyPath)) { throw "Updater key not found: $keyPath" }
Get-Content -Raw $keyPath | Set-Clipboard
```

To publish a release:

1. Review `git status`, commit the intended changes, and push the commit to
   `master`. A normal branch push does not publish an update.
2. Use a new stable semantic-version tag. The current app version is `0.1.0`;
   `v0.2.0` is a suitable next version for these new features. For future
   releases, increment the minor version for features and the patch version for
   fixes.
3. Confirm the tag is unused, then create and push it:

   ```powershell
   git tag --list v0.2.0
   git tag -a v0.2.0 -m "TM Player 0.2.0"
   git push origin v0.2.0
   ```

The tag-triggered workflow validates the tag, synchronizes `package.json`,
`package-lock.json`, `src-tauri/Cargo.toml`, and `src-tauri/Cargo.lock`, runs the
frontend build and Rust tests, builds a signed Windows NSIS updater, prepares a
draft GitHub Release with generated notes, uploads `latest.json` and
`SHA256SUMS.txt`, then publishes only after all assets are ready. Monitor the
run in the repository's **Actions** tab. If it fails, fix the cause and rerun
the workflow for that tag; never move or reuse a published version tag.
Prerelease tags are rejected.

Users on versions built before the updater was added must install this first
updater-enabled release manually. Once they have installed it, future stable
releases can be detected and installed in-app.

The updater signature protects package integrity and authenticity. Windows
Authenticode signing and publisher-name pinning are not configured; they
require a code-signing certificate and are separate from Tauri's updater
signature. Automatic rollback after a partially failed installer is also not
implemented; recovery requires reinstalling a valid release. App data remains
outside the installed application files.

The playback timeline shows elapsed and total time. Drag its slider and release
to seek to a position; the displayed time follows playback.

Use the **YouTube** button to paste a public HTTPS video or Shorts URL. The app
resolves it with the bundled [yt-dlp 2026.11.23 Windows release](https://github.com/yt-dlp/yt-dlp).
The Windows installer includes `yt-dlp.exe` with the app, so users do not need
to install yt-dlp separately. TM Player plays the returned video and audio
streams through libmpv, including YouTube formats that separate the two tracks.
It selects video up to 1080p where available; quality depends on the formats
YouTube makes available for that video.
