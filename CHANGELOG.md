# Changelog

Each `## vX.Y.Z` section below becomes the release notes for that version on GitHub and in the in-app update screen.

## v0.4.7

- New logo, used in the app and for the app icon.
- Cleaner top bar: the "Media" label next to the file name is gone.
- If the taskbar still shows the old orange icon after updating, unpin TM Player and pin it again.

## v0.4.6

- Release notes: each GitHub release and the in-app update screen now list what changed in that version.
- No changes to playback or features.

## v0.4.5

### Security
- Updated `serde_json` to fix three published vulnerabilities (RUSTSEC-2026-0649, 0650, 0659), including a possible crash when parsing malicious JSON.
- Updated `serde` crates that had been withdrawn from the registry.

## v0.4.4

### Security
- Phone remote: wrong-PIN lockout is now per device (10 tries, then 60 s), so one device can't lock out the others.
- Phone remote: requests from other web pages are rejected, and open connections are capped.
- Opening media and subtitles now requires a real local file, so mpv can't be pointed at network URLs or special schemes.
- Stricter content security policy (no plugins, no `<base>` changes, no form posts).

## v0.4.3

### New
- **Folders and files:** open a folder as a playlist, drop a folder in, and open files from Explorer ("Open with") with the rest of the folder queued. A second file opened while the app is running plays in the same window.
- **Library:** add folders and browse, search and filter your videos and music. Play all or shuffle.
- **Saved playlists:** name and save the queue, reload it later.
- **A-B loop** (`L`) with markers on the timeline, **sleep timer** (15/30/60 min or end of track), **always on top** and a **mini player**, all in the new Tools (`⋯`) menu.
- **Chapters:** markers on the timeline, names on hover, a chapter list and `Shift` + `←`/`→` to jump.
- **Video adjustments:** brightness, contrast, saturation, gamma, zoom, rotation and aspect ratio.
- **Subtitle style:** size, position and color.
- **Live audio visualizer** that reacts to the real output level, and **synced lyrics** from a `.lrc` file next to the song.
- **Phone remote** (Settings → Phone remote): control playback from a phone on the same Wi-Fi with a PIN. Off by default.

## v0.4.2

- The welcome screen now shows the app version.

## v0.4.1

### New
- First release published on GitHub with the `.exe` and `.msi` installers.
- Automatic updates: the app checks GitHub on startup and every 6 hours, with Settings → Updates and a one-click "Update & restart".

### Also included since 0.3
- Play queue with shuffle and repeat, recent files, and resume where you left off.
- 10-band equalizer, screenshots (`C`), subtitle delay (`Z`/`X`) and external subtitle loading.
- Album art and track info for audio, and on-screen messages for volume, seek and speed.
