# Changelog

Each `## vX.Y.Z` section below becomes the release notes for that version on GitHub and in the in-app update screen.

## v0.11.0

- **Continue watching:** the welcome screen shows the last three videos you did not finish, with a progress bar and the time left. Click one to go on from where you stopped, or point at it and press × to remove it.
- **Smoother 4K at 60 fps:** 4K video drops far fewer frames on computers with built-in graphics. AV1 files can still stutter if the graphics chip cannot decode them.
- **Clean fullscreen:** the top bar and the control bar both hide in fullscreen, also while paused. Move the mouse to bring them back. Space now pauses after you click the fullscreen button, instead of leaving fullscreen.

## v0.10.0

- **New theme, Nothing Red & Black:** pure black with red highlights, a dot grid on the welcome screen and a red audio ring. Pick it in Settings → Appearance.

## v0.9.2

- **Free and open source:** TM Player now has the GPL-3.0 licence. The licence and the list of third-party software are installed with the app.
- Nothing else changes in how the app works.

## v0.9.1

- **Bigger Settings window:** every page now fits without scrolling.
- **Blur is back:** the control bar, menus, queue and other panels blur what is behind them again. You notice it most in the Glassmorphism theme.

## v0.9.0

- **Smaller download:** the setup.exe is about a third smaller.
- **YouTube support is now optional:** TM Player asks whether to add it (about 19 MB), and you can add it later in Settings → YouTube support. **If you play YouTube links, click Install once after this update.** It fetches a newer version by itself when a page stops working.
- **Esc leaves full screen.** If a menu or Settings is open, the first press closes it.

## v0.8.0

- **Volume is remembered:** the app opens at your last volume. A boost above 100% comes back as 100%.
- **Sound output:** pick speakers or headphones in Settings → Audio & equalizer. If the device you picked is not connected, the system default is used.
- **Audio delay:** move the sound earlier or later with `J` / `K`, or in the audio and subtitle menu.
- **Frame by frame:** step through a video with the `,` and `.` keys.
- The settings page “Audio equalizer” is now called “Audio & equalizer”.

## v0.7.2

- Settings: the text in the search box is no longer cut off.

## v0.7.1

- Settings → Audio equalizer: the Night mode button now stays on one line, and Night mode has its own box, apart from the equalizer presets.

## v0.7.0

- **New audio ring:** songs now play inside a ring of dashed spikes, yellow to teal, that moves with the music. Cover art stays in the middle.
- The audio screen now has a plain black background.

## v0.6.0

### New
- **Network stream** (the old YouTube button): paste a link and play it, as in VLC. Works with video and audio files, internet radio, live streams, YouTube and other video sites. Sites that need a login will not play.
- **Playlists:** an `.m3u` or `.pls` link fills the queue, so Next and Previous change station or channel. Entries that do not answer are skipped.
- Links you play show in **Recently played**, except links with a password in them.

### Fixed
- YouTube: when YouTube refuses a video's address, TM Player now asks for a new one.

## v0.5.0

### New
- **Audio ring:** songs now play inside a rainbow ring of bars that moves with the music, with the cover art in the middle.
- **Media keys:** play, pause, previous and next from your keyboard or headset, even while TM Player is in the background. The title shows in Windows' media controls.
- **Volume up to 200%** for quiet videos. Very loud parts can distort above 100%.
- **Night mode** (Tools `⋯` menu, or Settings → Audio equalizer): turns loud parts down and quiet parts up.

### Changed
- Songs with built-in cover art now show it inside the ring instead of filling the window.

### Fixed
- Phone remote: play now works after a file has finished.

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
