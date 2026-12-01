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

The playback timeline shows elapsed and total time. Drag its slider and release
to seek to a position; the displayed time follows playback.

Use the **YouTube** button to paste a public HTTPS video or Shorts URL. The app
resolves it with the bundled [yt-dlp 2026.11.23 Windows release](https://github.com/yt-dlp/yt-dlp).
The Windows installer includes `yt-dlp.exe` with the app, so users do not need
to install yt-dlp separately. TM Player plays the returned video and audio
streams through libmpv, including YouTube formats that separate the two tracks.
It selects video up to 1080p where available; quality depends on the formats
YouTube makes available for that video.
