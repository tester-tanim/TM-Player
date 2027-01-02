# TM Player

> A modern Windows media player for local video and audio, and network streams.

Built with **Tauri 2**, **React**, **TypeScript**, and **Rust**, TM Player uses
libmpv for playback in a lightweight desktop app.

## Download

Get the latest installer from the
[Releases page](https://github.com/tester-tanim/TM-Player/releases/latest):

- **`TM.Player_<version>_x64-setup.exe`**: recommended installer
- **`TM.Player_<version>_x64_en-US.msi`**: MSI installer

After the first install, TM Player updates itself (see
[Releases and in-app updates](#releases-and-in-app-updates)). Windows SmartScreen
may warn on first run because the installers are not Authenticode-signed.

## Highlights

| | Feature | Details |
|---|---|---|
| ▶️ | **Video and audio** | Play local media with libmpv. Seek, skip ±10 seconds, adjust volume (boost up to 200% for quiet videos), mute, and use fullscreen controls. Hover the timeline to preview the time under the cursor. |
| 📃 | **Play queue** | Open or drop several files to build a queue. Next/previous, shuffle, repeat (off, queue, or one track), auto-advance, and a queue panel to jump, remove, or add files. |
| 📁 | **Folders and library** | Open a whole folder as a playlist, drop a folder in, or build a Library from folders you choose (searchable, filter videos/music, Play all / Shuffle). Opening a file from Explorer queues the rest of its folder. |
| 🔖 | **Saved playlists** | Name and save the current queue, then reload it later. |
| 🕘 | **Recents and resume** | The welcome screen lists videos you have not finished, with the time left, and recently played files. Local files longer than a minute resume where you stopped. |
| ⏩ | **Playback options** | Speed from 0.5× to 2×, switch audio tracks, pick subtitle tracks, fix sound that is out of sync, and step frame by frame. |
| 🔊 | **Sound** | Choose speakers or headphones (Settings → Audio & equalizer). The volume is remembered, up to 100%. |
| 💬 | **Subtitles** | Choose embedded subtitle tracks, load an external SRT, ASS, SSA, VTT, or SUB file, and nudge subtitle timing in 0.1 s steps. |
| ⌨️ | **Media keys** | Play, pause, previous and next from a keyboard or headset, even while TM Player is in the background, with the title shown in Windows' media controls. |
| 🌙 | **Night mode** | Turns loud parts down and quiet parts up so dialogue stays clear at low volume (Tools `⋯` menu or Settings → Audio & equalizer). |
| 🎚️ | **Equalizer** | 10-band equalizer (31 Hz to 16 kHz) with Flat, Bass boost, Treble boost, Vocal, Rock, Pop, and Classical presets. Saved between sessions. |
| 📸 | **Screenshots** | Save the current frame, with subtitles, to `Pictures\TM Player`. |
| 🔁 | **A-B loop and sleep timer** | Loop a section with markers on the timeline. Pause after 15, 30 or 60 minutes, or at the end of the current track. |
| 🪟 | **Mini player** | Always-on-top toggle and a compact floating mini player. |
| 🎞️ | **Chapters** | Chapter markers on the timeline, chapter names on hover, a chapter list, and `Shift` + `←`/`→` to jump. |
| 🎛️ | **Video and subtitle tuning** | Brightness, contrast, saturation, gamma, zoom, rotation, aspect ratio, and subtitle size, position and color. |
| 🎶 | **Visualizer and lyrics** | Songs play inside a ring of dashed spikes that follows the music's frequencies, with the cover art in the middle. Synced lyrics show from a `.lrc` file next to the song (same name). |
| 📱 | **Phone remote** | Optional, off by default: control playback from a phone on the same Wi-Fi with a PIN (Settings → Phone remote). |
| 🎧 | **Audio details** | Show title, artist, album, and embedded cover art while playing audio. |
| 🌐 | **Network stream** | Paste any link, as in VLC: video and audio files, internet radio, live streams, `.m3u` and `.pls` playlists, RTSP and RTMP, and, with the optional YouTube support, pages from YouTube and other video sites. |
| 🎨 | **Themes** | Nothing Signature, Nothing Red & Black, Material Theme, Charcoal Accent, Glassmorphism, Neon / Synthwave, Minimal Light, or Album-art Adaptive. Saved between sessions. |
| 🔄 | **Auto-updates** | Checks GitHub Releases on startup and every 6 hours; install with one click from the in-app banner. |
| 📴 | **Offline-friendly** | Local media playback does not require an internet connection. Network streams do. |

On-screen messages confirm volume, seek, speed, shuffle, and repeat changes, and
a title pill shows what is playing.

The interface combines a frameless library header with a translucent playback
HUD. Its visual direction takes high-level inspiration from
[VLC Reborn](https://github.com/shahaayush265/vlcreborn); TM Player's UI is
implemented independently.

## Keyboard shortcuts

Press `?` in the app to see this list.

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `←` / `→` | Seek 10 seconds |
| `↑` / `↓` or mouse wheel | Volume |
| `M` / `F` | Mute / fullscreen |
| `Esc` | Close a menu, or leave fullscreen |
| `N` / `P` | Next / previous track |
| `[` / `]` | Slower / faster |
| `0`–`9` | Jump to 0–90% of the media |
| `Q` | Show or hide the queue |
| `S` / `R` | Shuffle / cycle repeat mode |
| `L` | A-B loop: set A, set B, clear |
| `Shift` + `←` / `→` | Previous / next chapter |
| `C` | Save a screenshot |
| `Z` / `X` | Subtitles 0.1 s earlier / later |
| `J` / `K` | Sound 0.1 s earlier / later |
| `,` / `.` | Previous / next video frame |

## Licence

TM Player is free software under the [GNU General Public License, version 3](LICENSE).
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists the software it includes and
where to get its source code.

## Windows development

### Prerequisites

- Node.js and npm
- Rust stable with the `x86_64-pc-windows-msvc` toolchain
- Visual Studio 2022 Build Tools with **Desktop development with C++**

The repository includes the native libmpv files used by the app. yt-dlp is not
in the repository or the installer; TM Player downloads it if you choose to add
YouTube support.

`mpv-dev/libmpv-2.dll` (about 121 MB) is stored with
[Git LFS](https://git-lfs.com), so install Git LFS (`git lfs install`) before
cloning. Without it you get a small text stub instead of the DLL and the app
will not run.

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

## Opening files from Windows

The installer registers TM Player for common video and audio types, so it
appears under **Open with**. Opening a file queues the other media in the same
folder, and opening another file while TM Player is running plays it in the
existing window instead of starting a second copy.

## Phone remote

Turn it on in **Settings → Phone remote**. TM Player shows a link and a
six-digit PIN. Open the link on a phone connected to the same Wi-Fi to get
play/pause, seek, next/previous, volume and mute. The remote is off every time
the app starts, every request needs the PIN, and it only works on your local
network. Windows may ask you to allow the firewall prompt for private networks.

## Network streams

Use the **Network stream** button and paste a link:

- A direct link to a video or audio file, internet radio or a live stream
  (`http`, `https`, `rtsp`, `rtmp`, `rtp`, `udp`, `mms`, `ftp`, `srt`) plays
  straight through libmpv.
- A playlist link (`.m3u`, `.pls`) fills the queue, so next and previous switch
  between its entries. Entries that do not answer are passed over.
- A web page, such as a YouTube video, is resolved with
  [yt-dlp](https://github.com/yt-dlp/yt-dlp). Video is selected up to 1080p when
  available. A page that lists several videos plays the first.

yt-dlp is not part of the installer, to keep it small. TM Player asks on first
run whether to add it, and it can be added later in **Settings → YouTube
support**. It is downloaded (about 19 MB) from its official GitHub releases,
checked against the published checksum, and kept in
`%LOCALAPPDATA%\com.tmplayer.app`. If a page stops working, TM Player looks for a
newer yt-dlp and tries again.

Links you play appear in **Recently played**, except links that contain a user
name or password. The audio ring does not move for network streams.

## Subtitles

Open the **tracks** button in the playback controls to pick an embedded subtitle
track, turn subtitles off, adjust the delay, or choose **Load subtitle file…**
to add an external SRT, ASS, SSA, VTT, or SUB file. `Z` and `X` shift timing by
0.1 s.

## Releases and in-app updates

TM Player updates itself from GitHub Releases (Settings → Updates, plus a check on startup and every 6 hours). Update packages are signed with Tauri's minisign key; the public key is in `src-tauri/tauri.conf.json`.

One-time setup: in the GitHub repo go to **Settings → Secrets and variables → Actions** and add `TAURI_SIGNING_PRIVATE_KEY` (full contents of `~/.tauri/tm-player-updater.key`, kept out of the repo) and, if the key has a password, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

To publish a version, push the code, then tag it with the next version:

```powershell
git tag -a v0.4.2 -m "TM Player 0.4.2"
git push origin v0.4.2
```

The `Windows release` workflow syncs the version number from the tag, builds the
NSIS `.exe` and `.msi` installers, signs the updater package and publishes a
GitHub Release with `latest.json` and `SHA256SUMS.txt`. Installed copies of the
app then offer the update. The workflow fetches the Git LFS libmpv DLL, which
counts against GitHub's free LFS bandwidth quota (about 1 GB per month).
