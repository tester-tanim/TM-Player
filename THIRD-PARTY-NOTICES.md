# Third-party software in TM Player

TM Player is free software under the GNU General Public License, version 3. The
full text is in the `LICENSE` file. The source code for every release is at
<https://github.com/tester-tanim/TM-Player>, under the matching version tag.

## Video engine: `libmpv-2.dll`

The installers include an unchanged `libmpv-2.dll` from
[shinchiro/mpv-winbuild-cmake](https://github.com/shinchiro/mpv-winbuild-cmake),
release `20261108` (`mpv-dev-x86_64-20261108-git-55d3feb45c.7z`).

SHA-256: `cd99c0f06abd0090a4d216f24755aefa2d7cc594b623959dce961dc52333cd46`

It is mpv, built with FFmpeg, x264 and other libraries, and is covered by the GNU
General Public License. Its source code:

- [mpv, commit 55d3feb45c](https://github.com/mpv-player/mpv/tree/55d3feb45c3dda1afd02b3087d3463c57d6514f7)
- [FFmpeg, commit 1ddef7d76d](https://github.com/FFmpeg/FFmpeg/tree/1ddef7d76d8112358885243bde6b9e7c11e8dcaa)
- [x264](https://code.videolan.org/videolan/x264)
- [Build scripts](https://github.com/shinchiro/mpv-winbuild-cmake), which list
  the other libraries and where each one comes from

## Libraries built into the app

Tauri, React and many other libraries, under the MIT, Apache 2.0, BSD, ISC,
Zlib, MPL 2.0, Unicode and LGPL 2.1 licences, among others that allow use in GPL
software. `src-tauri/Cargo.lock` and `package-lock.json` list them with their
exact versions.

## Added only if you choose it

yt-dlp is not part of TM Player. If you add YouTube support, the app downloads it
from [its own releases](https://github.com/yt-dlp/yt-dlp), under its own licences.
