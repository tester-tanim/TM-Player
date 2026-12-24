# TM Player

> A modern Windows media player for local video, audio, and YouTube links.

Built with **Tauri 2**, **React**, **TypeScript**, and **Rust**, TM Player uses
libmpv for playback in a lightweight desktop app.

## Highlights

| | Feature | Details |
|---|---|---|
| ▶️ | **Video and audio** | Play local media with libmpv. Seek, skip ±10 seconds, adjust volume, mute, and use fullscreen controls. |
| 💬 | **External subtitles** | Load and select an external subtitle file for the current media. SRT, ASS, SSA, WebVTT, SUB, and IDX are supported. |
| 📃 | **Queue and history** | Add multiple files to a reorderable playback queue, jump between tracks, and reopen recent media. |
| ⏩ | **Playback options** | Adjust speed from 0.5× to 2×, repeat a track or queue, and resume recent files from their saved position. |
| 🎧 | **Audio details** | Show available title, artist, album, and embedded cover art while playing audio. |
| 🌐 | **YouTube** | Open public HTTPS video and Shorts links. The bundled yt-dlp resolves streams for playback in libmpv. |
| 🎨 | **Themes** | Choose Nothing Signature, Material Theme, Charcoal Accent, Glassmorphism, Neon / Synthwave, Minimal Light, or Album-art Adaptive. Your choice is saved between sessions. |
| 🖼️ | **Adaptive color** | Album-art Adaptive uses available cover art or a YouTube thumbnail, with a teal fallback when artwork is unavailable. |
| 📴 | **Offline-friendly** | Local media playback does not require an internet connection. YouTube playback does. |

The interface combines a frameless library header with a translucent playback
HUD. Its visual direction takes high-level inspiration from
[VLC Reborn](https://github.com/shahaayush265/vlcreborn); TM Player's UI is
implemented independently.

## Windows development

### Prerequisites

- Node.js and npm
- Rust stable with the `x86_64-pc-windows-msvc` toolchain
- Visual Studio 2022 Build Tools with **Desktop development with C++**

The repository includes the native libmpv files and yt-dlp used by the app.
You do not need to install yt-dlp separately.

### Run the app

```powershell
npm install
npm run tauri:dev
```

### Build installers

```powershell
npm run tauri:build
```

The build produces both installer formats:

| Format | Default output directory |
|---|---|
| NSIS installer (`.exe`) | `src-tauri/target/release/bundle/nsis/` |
| MSI installer (`.msi`) | `src-tauri/target/release/bundle/msi/` |

Tauri names each installer with the app version and architecture. If
`CARGO_TARGET_DIR` is set, replace `src-tauri/target` in these paths with the
configured directory.

The first installer build may download the NSIS and WiX bundling tools. Allow
network access for that initial build.

## YouTube playback

Use the **YouTube** button to open a public HTTPS video or Shorts URL. The app
uses the bundled
[yt-dlp Windows release](https://github.com/yt-dlp/yt-dlp) to resolve streams,
then plays them through libmpv. Video is selected up to 1080p when available;
the actual quality depends on the formats offered for that video.

## External subtitles

Start playing media, reveal the playback controls, and choose **Load subtitles**
to select an external subtitle file. TM Player supports SRT, ASS, SSA, WebVTT,
SUB, and IDX files; the selected subtitle is applied to the current playback.

## Releases and in-app updates

TM Player updates itself from GitHub Releases (Settings → Updates, plus a check on startup and every 6 hours). Update packages are signed with Tauri's minisign key; the public key is in `src-tauri/tauri.conf.json`.

One-time setup: in the GitHub repo go to **Settings → Secrets and variables → Actions** and add `TAURI_SIGNING_PRIVATE_KEY` (full contents of `~/.tauri/tm-player-updater.key`, kept out of the repo) and, if the key has a password, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

To publish a version, push the code, then tag it:

```powershell
git tag -a v0.4.0 -m "TM Player 0.4.0"
git push origin v0.4.0
```

The `Windows release` workflow syncs the version number from the tag, builds the NSIS `.exe` and `.msi` installers, signs the updater package and publishes a GitHub Release with `latest.json` and `SHA256SUMS.txt`. Installed copies of the app then offer the update.
