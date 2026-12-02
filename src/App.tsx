import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";

type PlaybackState = {
  position: number;
  duration: number | null;
  paused: boolean;
  volume: number;
  muted: boolean;
  ended: boolean;
  path: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
};

type RecentMedia = { path: string; position: number; playedAt: number };
type LibraryPanel = "queue" | "recent" | null;
type RepeatMode = "off" | "one" | "all";

type Theme =
  | "nothing"
  | "material"
  | "charcoal"
  | "glass"
  | "synthwave"
  | "light"
  | "adaptive";

type SettingsSection = "appearance" | "shortcuts" | "about";

const THEME_STORAGE_KEY = "tm-player-theme";
const RECENT_MEDIA_STORAGE_KEY = "tm-player-recent-media";
const MAX_RECENT_MEDIA = 20;
const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SETTINGS_SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "shortcuts", label: "Keyboard shortcuts" },
  { id: "about", label: "About" },
];
const THEME_OPTIONS: { value: Theme; label: string; swatch: string }[] = [
  { value: "nothing", label: "Nothing Signature", swatch: "nothing-swatch" },
  { value: "material", label: "Material Theme", swatch: "material-swatch" },
  { value: "charcoal", label: "Charcoal Accent", swatch: "charcoal-swatch" },
  { value: "glass", label: "Glassmorphism", swatch: "glass-swatch" },
  { value: "synthwave", label: "Neon / Synthwave", swatch: "synthwave-swatch" },
  { value: "light", label: "Minimal Light", swatch: "light-swatch" },
  { value: "adaptive", label: "Album-art Adaptive", swatch: "adaptive-swatch" },
];

function isTheme(value: string | null): value is Theme {
  return THEME_OPTIONS.some((option) => option.value === value);
}

function getRecentMedia(): RecentMedia[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(RECENT_MEDIA_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((entry): entry is RecentMedia =>
      typeof entry?.path === "string" &&
      typeof entry.position === "number" &&
      Number.isFinite(entry.position) &&
      typeof entry.playedAt === "number" &&
      Number.isFinite(entry.playedAt),
    ).slice(0, MAX_RECENT_MEDIA);
  } catch {
    return [];
  }
}

function mediaName(path: string) {
  return path.startsWith("https://") ? "YouTube stream" : path.split(/[\\/]/).pop() ?? path;
}

function matchesMediaPath(first: string | null, second: string) {
  if (!first) return false;
  if (first.startsWith("https://") || second.startsWith("https://")) return first === second;
  return first.replaceAll("\\", "/").toLowerCase() === second.replaceAll("\\", "/").toLowerCase();
}

type IconName =
  | "play"
  | "pause"
  | "rewind"
  | "forward"
  | "volume"
  | "mute"
  | "fullscreen"
  | "settings"
  | "minimize"
  | "maximize"
  | "restore"
  | "close"
  | "plus"
  | "chevron"
  | "subtitles"
  | "skip-back"
  | "skip-forward"
  | "queue"
  | "history";

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const paths: Record<IconName, ReactNode> = {
    play: <path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none" />,
    pause: <path d="M8 5h3v14H8zm6 0h3v14h-3z" fill="currentColor" stroke="none" />,
    rewind: <><path d="M3 11a9 9 0 1 1 2.6 6.4" /><path d="M3 4v7h7" /><path d="M12 8v8m0-8-2 2m2-2 2 2" /></>,
    forward: <><path d="M21 11a9 9 0 1 0-2.6 6.4" /><path d="M21 4v7h-7" /><path d="M12 8v8m0-8-2 2m2-2 2 2" /></>,
    volume: <><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M15 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12" /></>,
    mute: <><path d="M11 5 6 9H3v6h3l5 4z" /><path d="m16 9 5 6m0-6-5 6" /></>,
    fullscreen: <><path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.6.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.6-.9l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-1.9l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.6-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.6.9l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1-.1 1.8Z" transform="translate(-1 -1) scale(.99)" /></>,
    minimize: <path d="M5 12h14" />,
    maximize: <rect x="5" y="5" width="14" height="14" rx="1" />,
    restore: <><path d="M8 8V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-3" /><rect x="4" y="8" width="12" height="12" rx="1" /></>,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    plus: <path d="M12 5v14m-7-7h14" />,
    chevron: <path d="m9 18 6-6-6-6" />,
    subtitles: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M6 10h5m-5 4h3m3-4h4m-4 4h4" /></>,
    "skip-back": <><path d="M5 5v14" /><path d="m19 5-11 7 11 7z" /></>,
    "skip-forward": <><path d="M19 5v14" /><path d="m5 5 11 7-11 7z" /></>,
    queue: <><path d="M4 6h16M4 12h10M4 18h10" /><path d="M17 15v6m-3-3h6" /></>,
    history: <><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8" /><path d="M3 3v5h5m4-1v5l3 2" /></>,
  };

  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  );
}

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds)) return "0:00";
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`
    : `${minutes}:${String(remainder).padStart(2, "0")}`;
}

export default function App() {
  const [file, setFile] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(true);
  const [volume, setVolume] = useState(70);
  const [muted, setMuted] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [queue, setQueue] = useState<string[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  const [libraryPanel, setLibraryPanel] = useState<LibraryPanel>(null);
  const [recentMedia, setRecentMedia] = useState<RecentMedia[]>(getRecentMedia);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("off");
  const [mediaInfo, setMediaInfo] = useState<Pick<PlaybackState, "title" | "artist" | "album">>({
    title: null,
    artist: null,
    album: null,
  });
  const [audioArtwork, setAudioArtwork] = useState<string | null>(null);
  const pendingResume = useRef<number | null>(null);
  const handledEndIndex = useRef<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("appearance");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [theme, setTheme] = useState<Theme>(() => {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(storedTheme) ? storedTheme : "nothing";
  });
  const [appVersion, setAppVersion] = useState("0.3.0");
  const [aboutStatus, setAboutStatus] = useState("");
  const [adaptiveAccent, setAdaptiveAccent] = useState("#72d6c6");
  const [adaptiveStatus, setAdaptiveStatus] = useState("");
  const [artworkCaptureVersion, setArtworkCaptureVersion] = useState(0);
  const [streamDialogOpen, setStreamDialogOpen] = useState(false);
  const [streamUrl, setStreamUrl] = useState("");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const appWindow = isTauri() ? getCurrentWindow() : null;
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (!appWindow) return;

    let active = true;
    let unlistenResize: (() => void) | undefined;
    const syncMaximizedState = () => {
      void appWindow.isMaximized()
        .then((maximized) => {
          if (active) setIsMaximized(maximized);
        })
        .catch((reason: unknown) => {
          if (active) setError(String(reason));
        });
    };

    syncMaximizedState();
    void appWindow.onResized(syncMaximizedState)
      .then((unlisten) => {
        if (active) unlistenResize = unlisten;
        else unlisten();
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason));
      });

    return () => {
      active = false;
      unlistenResize?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;

    let active = true;
    void getVersion()
      .then((version) => {
        if (active) setAppVersion(version);
      })
      .catch((reason: unknown) => {
        if (active) setAboutStatus(`Could not read the app version: ${String(reason)}`);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.setProperty("--adaptive-accent", adaptiveAccent);
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme, adaptiveAccent]);

  useEffect(() => {
    try {
      window.localStorage.setItem(RECENT_MEDIA_STORAGE_KEY, JSON.stringify(recentMedia));
    } catch (reason) {
      setError(`Could not save recent media: ${String(reason)}`);
    }
  }, [recentMedia]);

  useEffect(() => {
    if (!file || theme !== "adaptive") return;

    let cancelled = false;
    let timeout = 0;
    let lastError = "";
    setAdaptiveAccent("#72d6c6");
    setAdaptiveStatus("Sampling current artwork…");

    const sampleArtwork = async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const accent = await invoke<string | null>("get_adaptive_accent", { source: file });
          if (cancelled) return;
          if (accent) {
            setAdaptiveAccent(accent);
            setAdaptiveStatus("Accent sampled from the current artwork.");
            return;
          }
          setAdaptiveStatus("No colorful cover art found; using the default accent.");
          return;
        } catch (reason) {
          lastError = String(reason);
        }

        if (attempt < 3) {
          await new Promise<void>((resolve) => {
            timeout = window.setTimeout(resolve, 650);
          });
          if (cancelled) return;
        }
      }

      if (!cancelled) {
        setAdaptiveStatus(`Artwork color unavailable: ${lastError}`);
      }
    };

    void sampleArtwork();
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [file, theme, artworkCaptureVersion]);

  useEffect(() => {
    if (!file) return;

    const refresh = () => {
      void invoke<PlaybackState | null>("get_playback_state")
        .then((state) => {
          if (!state) return;
          setDuration(state.duration ?? 0);
          setPaused(state.paused);
          setVolume(state.volume);
          setMuted(state.muted);
          setMediaInfo({ title: state.title, artist: state.artist, album: state.album });
          if (!scrubbing) setPosition(state.position);
          setRecentMedia((items) => {
            const index = items.findIndex((item) => item.path === file);
            if (index < 0 || Math.abs(items[index].position - state.position) < 1) return items;
            return items.map((item, itemIndex) =>
              itemIndex === index ? { ...item, position: state.position } : item,
            );
          });

          if (pendingResume.current !== null && matchesMediaPath(state.path, file) && !file.startsWith("https://") && (state.duration ?? 0) > 0) {
            const resumeAt = Math.min(pendingResume.current, Math.max(0, (state.duration ?? 0) - 1));
            pendingResume.current = null;
            if (resumeAt > 0) {
              void invoke("seek", { seconds: resumeAt })
                .then(() => setPosition(resumeAt))
                .catch((reason: unknown) => setError(String(reason)));
            }
          }

          if (!state.ended) {
            handledEndIndex.current = null;
          } else if (handledEndIndex.current !== queueIndex) {
            handledEndIndex.current = queueIndex;
            if (repeatMode === "all" && queue.length > 0) {
              void openQueuedMedia(queueIndex + 1 < queue.length ? queueIndex + 1 : 0);
            } else {
              setPosition(0);
              setRecentMedia((items) => items.map((item) =>
                item.path === file && item.position !== 0 ? { ...item, position: 0 } : item,
              ));
            }
          }
        })
        .catch((reason: unknown) => setError(String(reason)));
    };

    refresh();
    const timer = window.setInterval(refresh, 500);
    return () => window.clearInterval(timer);
  }, [file, scrubbing, queue, queueIndex, repeatMode]);

  useEffect(() => {
    if (!file || !/\.(mp3|flac|wav|m4a|aac|ogg)$/i.test(file)) {
      setAudioArtwork(null);
      return;
    }

    let cancelled = false;
    let timeout = 0;
    const loadArtwork = async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const artwork = await invoke<string | null>("get_audio_artwork");
          if (cancelled) return;
          if (artwork) {
            setAudioArtwork(artwork);
            return;
          }
          if (attempt === 3) setAudioArtwork(null);
        } catch (reason) {
          if (attempt === 3 && !cancelled) setError(`Could not load audio artwork: ${String(reason)}`);
        }
        await new Promise<void>((resolve) => {
          timeout = window.setTimeout(resolve, 600);
        });
      }
    };

    void loadArtwork();
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [file, artworkCaptureVersion]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (settingsOpen) return;
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === "Escape" && libraryPanel) {
        setLibraryPanel(null);
      } else if (event.code === "Space") {
        event.preventDefault();
        void togglePlayback();
      } else if (event.code === "ArrowLeft" || event.code === "ArrowRight") {
        event.preventDefault();
        void seekTo(position + (event.code === "ArrowLeft" ? -10 : 10));
      } else if (event.code === "ArrowUp" || event.code === "ArrowDown") {
        event.preventDefault();
        void changeVolume(volume + (event.code === "ArrowUp" ? 5 : -5));
      } else if (event.key.toLowerCase() === "m") {
        void toggleMute();
      } else if (event.key.toLowerCase() === "f") {
        void toggleFullscreen();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [position, duration, volume, settingsOpen, libraryPanel]);

  async function playMedia(path: string, resumePosition = 0) {
    setError(null);
    setMediaLoading(true);
    try {
      if (path.startsWith("https://")) {
        await invoke("open_youtube", { url: path });
      } else {
        await invoke("open_media", { path });
      }
      setFile(path);
      setPosition(0);
      setDuration(0);
      setPaused(false);
      setMediaInfo({ title: null, artist: null, album: null });
      setAudioArtwork(null);
      pendingResume.current = resumePosition > 0 ? resumePosition : null;
      setArtworkCaptureVersion((version) => version + 1);
      setRecentMedia((items) => [
        { path, position: resumePosition, playedAt: Date.now() },
        ...items.filter((item) => item.path !== path),
      ].slice(0, MAX_RECENT_MEDIA));
    } catch (reason) {
      setError(String(reason));
      throw reason;
    } finally {
      setMediaLoading(false);
    }
  }

  async function openFile() {
    try {
      const selected = await open({
        multiple: false,
        filters: [{
          name: "Media",
          extensions: ["mp4", "mkv", "avi", "mov", "webm", "mp3", "flac", "wav", "m4a", "aac", "ogg"],
        }],
      });
      if (typeof selected !== "string") return;
      await playMedia(selected);
      setQueue([selected]);
      setQueueIndex(0);
      setLibraryPanel(null);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function enqueueMedia() {
    try {
      const selected = await open({
        multiple: true,
        filters: [{
          name: "Media",
          extensions: ["mp4", "mkv", "avi", "mov", "webm", "mp3", "flac", "wav", "m4a", "aac", "ogg"],
        }],
      });
      const paths = Array.isArray(selected) ? selected : selected ? [selected] : [];
      if (paths.length === 0) return;
      if (!file) {
        setQueue(paths);
        setQueueIndex(0);
        await playMedia(paths[0]);
      } else {
        setQueue((items) => [...items, ...paths]);
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function openQueuedMedia(index: number) {
    const path = queue[index];
    if (!path) return;
    try {
      await playMedia(path);
      setQueueIndex(index);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function openRecentMedia(item: RecentMedia) {
    setQueue([item.path]);
    setQueueIndex(0);
    setLibraryPanel(null);
    try {
      await playMedia(item.path, item.path.startsWith("https://") ? 0 : item.position);
    } catch (reason) {
      setError(String(reason));
    }
  }

  function removeQueuedMedia(index: number) {
    if (index === queueIndex) return;
    setQueue((items) => items.filter((_, itemIndex) => itemIndex !== index));
    if (index < queueIndex) setQueueIndex((current) => current - 1);
  }

  function moveQueuedMedia(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= queue.length) return;
    setQueue((items) => {
      const next = [...items];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setQueueIndex((current) => current === index ? target : current === target ? index : current);
  }

  function playNext() {
    if (queueIndex + 1 < queue.length) {
      void openQueuedMedia(queueIndex + 1);
    } else if (repeatMode === "all" && queue.length > 0) {
      void openQueuedMedia(0);
    }
  }

  function playPrevious() {
    if (position > 3) {
      void seekTo(0);
    } else if (queueIndex > 0) {
      void openQueuedMedia(queueIndex - 1);
    } else if (repeatMode === "all" && queue.length > 0) {
      void openQueuedMedia(queue.length - 1);
    }
  }

  async function togglePlayback() {
    try {
      await invoke("toggle_playback");
      const state = await invoke<PlaybackState | null>("get_playback_state");
      if (state) setPaused(state.paused);
      else setPaused((current) => !current);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function cyclePlaybackSpeed() {
    const currentIndex = PLAYBACK_SPEEDS.indexOf(playbackSpeed);
    const nextSpeed = PLAYBACK_SPEEDS[(currentIndex + 1) % PLAYBACK_SPEEDS.length];
    try {
      await invoke("set_playback_speed", { speed: nextSpeed });
      setPlaybackSpeed(nextSpeed);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function cycleRepeatMode() {
    const modes: RepeatMode[] = ["off", "all", "one"];
    const nextMode = modes[(modes.indexOf(repeatMode) + 1) % modes.length];
    try {
      await invoke("set_repeat_one", { repeat: nextMode === "one" });
      setRepeatMode(nextMode);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function loadSubtitles() {
    setError(null);
    try {
      const selected = await open({
        multiple: false,
        filters: [{
          name: "Subtitles",
          extensions: ["srt", "ass", "ssa", "vtt", "sub", "idx"],
        }],
      });
      if (typeof selected !== "string") return;
      await invoke("load_subtitle", { path: selected });
    } catch (reason) {
      setError(String(reason));
    }
  }

  function showStreamDialog() {
    setError(null);
    setStreamError(null);
    setStreamDialogOpen(true);
  }

  async function openYoutubeStream(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStreamError(null);

    let url: URL;
    try {
      url = new URL(streamUrl.trim());
    } catch {
      setStreamError("Enter a valid HTTPS YouTube video URL.");
      return;
    }

    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      (host !== "youtu.be" && host !== "youtube.com" && !host.endsWith(".youtube.com"))
    ) {
      setStreamError("Enter a valid HTTPS YouTube video URL.");
      return;
    }

    setStreaming(true);
    setMediaLoading(true);
    try {
      await invoke("open_youtube", { url: url.href });
      setFile(url.href);
      setPosition(0);
      setDuration(0);
      setPaused(false);
      setQueue([url.href]);
      setQueueIndex(0);
      setMediaInfo({ title: null, artist: null, album: null });
      setAudioArtwork(null);
      pendingResume.current = null;
      setRecentMedia((items) => [
        { path: url.href, position: 0, playedAt: Date.now() },
        ...items.filter((item) => item.path !== url.href),
      ].slice(0, MAX_RECENT_MEDIA));
      setArtworkCaptureVersion((version) => version + 1);
      setStreamDialogOpen(false);
      setStreamUrl("");
    } catch (reason) {
      setStreamError(String(reason));
    } finally {
      setStreaming(false);
      setMediaLoading(false);
    }
  }

  async function seekTo(seconds: number) {
    const bounded = Math.max(0, Math.min(seconds, duration || seconds));
    try {
      await invoke("seek", { seconds: bounded });
      setPosition(bounded);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function changeVolume(nextVolume: number) {
    const bounded = Math.max(0, Math.min(100, nextVolume));
    setVolume(bounded);
    try {
      await invoke("set_volume", { volume: bounded });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleMute() {
    try {
      await invoke("toggle_mute");
      setMuted((current) => !current);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleFullscreen() {
    try {
      if (appWindow) {
        await appWindow.setFullscreen(!(await appWindow.isFullscreen()));
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function copyAboutInfo() {
    try {
      await navigator.clipboard.writeText(`TM Player ${appVersion}\nWindows · libmpv`);
      setAboutStatus("Version information copied.");
    } catch (reason) {
      setAboutStatus(`Could not copy version information: ${String(reason)}`);
    }
  }

  const progress = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const isAudioFile = Boolean(file && /\.(mp3|flac|wav|m4a|aac|ogg)$/i.test(file));
  const audioPlaying = isAudioFile && !paused;
  const visibleSettingsSections = SETTINGS_SECTIONS.filter((section) =>
    section.label.toLowerCase().includes(settingsSearch.trim().toLowerCase()),
  );
  const title = file?.startsWith("https://")
    ? "YouTube stream"
    : file?.split(/[\\/]/).pop() ?? "Choose a video or audio file";
  const displayTitle = mediaInfo.title || title;

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-group" data-tauri-drag-region>
          <span className="brand-mark" aria-hidden="true">TM</span>
          <span className="brand-name">TM Player</span>
        </div>
        <button className="nav-tab active" onClick={openFile}>
          <span className="library-glyph">▤</span>
          Library
        </button>
        <button className="nav-tab" onClick={showStreamDialog}>
          <span className="stream-glyph" aria-hidden="true">▶</span>
          YouTube
        </button>
        <div className="breadcrumb" data-tauri-drag-region>
          <Icon name="chevron" size={13} />
          <span>Media</span>
          <Icon name="chevron" size={13} />
          <strong>{file ? displayTitle : "No media selected"}</strong>
        </div>
        <div
          className="window-drag-region"
          onMouseDown={(event) => {
            if (event.button !== 0 || !appWindow) return;
            void appWindow.startDragging().catch((reason: unknown) => setError(String(reason)));
          }}
          aria-hidden="true"
        />
        <div className="window-actions">
          <button className="header-action" onClick={() => void toggleFullscreen()} title="Fullscreen">
            <Icon name="fullscreen" size={14} />
          </button>
          <button
            className={`header-action ${settingsOpen ? "selected" : ""}`}
            onClick={() => setSettingsOpen((open) => !open)}
            title="Theme and keyboard settings"
            aria-label="Theme and keyboard settings"
          >
            <Icon name="settings" size={15} />
          </button>
          <span className="window-divider" />
          <button className="window-button" onClick={() => { if (appWindow) void appWindow.minimize(); }} title="Minimize">
            <Icon name="minimize" size={13} />
          </button>
          <button
            className="window-button"
            onClick={() => { if (appWindow) void appWindow.toggleMaximize(); }}
            title={isMaximized ? "Restore Down" : "Maximize"}
            aria-label={isMaximized ? "Restore Down" : "Maximize"}
          >
            <Icon name={isMaximized ? "restore" : "maximize"} size={12} />
          </button>
          <button className="window-button close-button" onClick={() => { if (appWindow) void appWindow.close(); }} title="Close">
            <Icon name="close" size={13} />
          </button>
        </div>
      </header>

      <section className={`player-stage${isAudioFile ? " audio-stage" : ""}`}>
        {audioPlaying && (
          <div className="audio-visualizer" aria-hidden="true">
            <div className="audio-visualizer-grid">
              {Array.from({ length: 25 }, (_, index) => (
                <span
                  key={index}
                  className="audio-visualizer-tile"
                  style={{ "--tile-index": index } as CSSProperties}
                />
              ))}
            </div>
          </div>
        )}
        {isAudioFile && (
          <div className={`audio-now-playing${audioArtwork ? " has-artwork" : ""}`}>
            {audioArtwork && <img className="audio-cover-art" src={audioArtwork} alt="" />}
            <div className="audio-track-info">
              <strong>{displayTitle}</strong>
              {(mediaInfo.artist || mediaInfo.album) && (
                <span>{[mediaInfo.artist, mediaInfo.album].filter(Boolean).join(" · ")}</span>
              )}
            </div>
          </div>
        )}
        {!file && !mediaLoading && (
          <div className="welcome">
            <div className="welcome-mark" aria-hidden="true">TM</div>
            <p className="eyebrow">YOUR MEDIA, YOUR WAY</p>
            <h1>Ready when you are.</h1>
            <p className="welcome-subtitle">Open a video or audio file to start watching.</p>
            <button className="open-button" onClick={openFile}>
              <Icon name="plus" size={16} />
              Open media
            </button>
          </div>
        )}
        {mediaLoading && (
          <div className="media-loading" role="status">
            <span className="media-loading-spinner" aria-hidden="true" />
            <span>Opening media…</span>
          </div>
        )}
        {error && <div className="error-toast" role="alert">{error}</div>}
        {streamDialogOpen && (
          <div
            className="stream-dialog-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !streaming) setStreamDialogOpen(false);
            }}
          >
            <form
              className="stream-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="stream-dialog-title"
              onSubmit={(event) => void openYoutubeStream(event)}
            >
              <div className="panel-heading">
                <strong id="stream-dialog-title">Play a YouTube video</strong>
                <button
                  type="button"
                  onClick={() => setStreamDialogOpen(false)}
                  aria-label="Close YouTube stream dialog"
                  disabled={streaming}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <label htmlFor="youtube-stream-url">YouTube URL</label>
              <input
                id="youtube-stream-url"
                type="url"
                autoComplete="url"
                autoFocus
                required
                placeholder="https://www.youtube.com/watch?v=..."
                value={streamUrl}
                onChange={(event) => setStreamUrl(event.currentTarget.value)}
              />
              <p className="stream-help">Public YouTube video and Shorts links are supported.</p>
              {streamError && <p className="stream-error" role="alert">{streamError}</p>}
              <div className="stream-actions">
                <button
                  className="stream-cancel"
                  type="button"
                  onClick={() => setStreamDialogOpen(false)}
                  disabled={streaming}
                >
                  Cancel
                </button>
                <button className="open-button stream-submit" type="submit" disabled={streaming}>
                  {streaming ? "Resolving..." : "Play stream"}
                </button>
              </div>
            </form>
          </div>
        )}

        {libraryPanel && (
          <div
            className="library-panel-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setLibraryPanel(null);
            }}
          >
            <section className="library-panel" role="dialog" aria-modal="true" aria-label={libraryPanel === "queue" ? "Playback queue" : "Recent media"}>
              <header className="library-panel-heading">
                <strong>{libraryPanel === "queue" ? "Playback queue" : "Recent media"}</strong>
                <button onClick={() => setLibraryPanel(null)} aria-label="Close panel">
                  <Icon name="close" size={14} />
                </button>
              </header>
              {libraryPanel === "queue" ? (
                <>
                  <button className="library-panel-action" onClick={() => void enqueueMedia()}>
                    <Icon name="plus" size={14} /> Add media to queue
                  </button>
                  {queue.length === 0 ? (
                    <p className="library-panel-empty">The queue is empty.</p>
                  ) : (
                    <ol className="library-items">
                      {queue.map((path, index) => (
                        <li key={`${path}-${index}`} className={index === queueIndex ? "current" : ""}>
                          <button className="library-item-main" onClick={() => void openQueuedMedia(index)}>
                            <span>{mediaName(path)}</span>
                            {index === queueIndex && <small>Playing</small>}
                          </button>
                          <div className="library-item-actions">
                            <button onClick={() => moveQueuedMedia(index, -1)} disabled={index === 0} aria-label={`Move ${mediaName(path)} up`}>↑</button>
                            <button onClick={() => moveQueuedMedia(index, 1)} disabled={index === queue.length - 1} aria-label={`Move ${mediaName(path)} down`}>↓</button>
                            <button onClick={() => removeQueuedMedia(index)} disabled={index === queueIndex} aria-label={`Remove ${mediaName(path)}`}>×</button>
                          </div>
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              ) : (
                <>
                  <div className="library-panel-toolbar">
                    <button className="library-panel-action" onClick={() => void openFile()}>
                      <Icon name="plus" size={14} /> Open media
                    </button>
                    <button className="library-text-action" onClick={() => setRecentMedia([])} disabled={recentMedia.length === 0}>
                      Clear history
                    </button>
                  </div>
                  {recentMedia.length === 0 ? (
                    <p className="library-panel-empty">Recently played media will appear here.</p>
                  ) : (
                    <ol className="library-items recent-items">
                      {recentMedia.map((item) => (
                        <li key={item.path} className={item.path === file ? "current" : ""}>
                          <button className="library-item-main" onClick={() => void openRecentMedia(item)}>
                            <span>{mediaName(item.path)}</span>
                            <small>
                              {item.path.startsWith("https://")
                                ? "Online video"
                                : item.position > 0
                                  ? `Resume at ${formatTime(item.position)}`
                                  : new Date(item.playedAt).toLocaleDateString()}
                            </small>
                          </button>
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              )}
            </section>
          </div>
        )}

        {settingsOpen && (
          <section className="settings-screen" role="dialog" aria-label="Settings">
            <header className="settings-titlebar">
              <strong>Settings</strong>
              <button
                className="settings-close-button"
                onClick={() => setSettingsOpen(false)}
                aria-label="Close settings"
              >
                <Icon name="close" size={14} />
              </button>
            </header>
            <div className="settings-layout">
              <nav className="settings-sidebar" aria-label="Settings sections">
                <label className="settings-search">
                  <span aria-hidden="true">⌕</span>
                  <input
                    type="search"
                    placeholder="Search settings"
                    value={settingsSearch}
                    onChange={(event) => setSettingsSearch(event.currentTarget.value)}
                    aria-label="Search settings"
                  />
                </label>
                <div className="settings-navigation">
                  {visibleSettingsSections.map((section) => (
                    <button
                      key={section.id}
                      className={`settings-nav-item ${settingsSection === section.id ? "selected" : ""}`}
                      onClick={() => setSettingsSection(section.id)}
                    >
                      {section.label}
                    </button>
                  ))}
                  {visibleSettingsSections.length === 0 && (
                    <p className="settings-empty-search">No matching settings.</p>
                  )}
                </div>
                <span className="settings-sidebar-version">TM Player {appVersion}</span>
              </nav>

              <div className="settings-content">
                {settingsSection === "appearance" && (
                  <section aria-labelledby="appearance-heading">
                    <h2 id="appearance-heading">Appearance</h2>
                    <p className="settings-description">Choose the look and feel of TM Player.</p>
                    <div className="theme-options settings-theme-options" role="group" aria-label="Color theme">
                      {THEME_OPTIONS.map((option) => (
                        <button
                          key={option.value}
                          className={`theme-option ${theme === option.value ? "selected" : ""}`}
                          aria-pressed={theme === option.value}
                          onClick={() => setTheme(option.value)}
                        >
                          <span className={`theme-swatch ${option.swatch}`} aria-hidden="true" />
                          <span>{option.label}</span>
                        </button>
                      ))}
                    </div>
                    {theme === "adaptive" && (
                      <p className="adaptive-status" role="status">
                        {file ? adaptiveStatus || "Sampling current artwork…" : "Open media to sample its artwork."}
                      </p>
                    )}
                  </section>
                )}

                {settingsSection === "shortcuts" && (
                  <section aria-labelledby="shortcuts-heading">
                    <h2 id="shortcuts-heading">Keyboard shortcuts</h2>
                    <p className="settings-description">Control playback without leaving the player.</p>
                    <div className="settings-detail-list">
                      <div className="settings-detail-row"><span>Play / pause</span><kbd>Space</kbd></div>
                      <div className="settings-detail-row"><span>Seek 10 seconds</span><kbd>← / →</kbd></div>
                      <div className="settings-detail-row"><span>Volume</span><kbd>↑ / ↓</kbd></div>
                      <div className="settings-detail-row"><span>Mute / fullscreen</span><kbd>M / F</kbd></div>
                    </div>
                  </section>
                )}

                {settingsSection === "about" && (
                  <section className="about-page" aria-labelledby="about-heading">
                    <h2 id="about-heading">About</h2>
                    <div className="about-product">
                      <span className="about-logo" aria-hidden="true">TM</span>
                      <div className="about-product-info">
                        <h3>TM Player</h3>
                        <div className="about-version-row">
                          <span>Version {appVersion}</span>
                          <button className="about-secondary-button" onClick={() => void copyAboutInfo()}>
                            Copy version info
                          </button>
                        </div>
                        <p>Windows · libmpv media engine</p>
                      </div>
                    </div>

                    <div className="settings-section-heading">Diagnostics</div>
                    <div className="about-diagnostic-row">
                      <div>
                        <strong>Application version</strong>
                        <p>TM Player {appVersion} · Windows · libmpv</p>
                      </div>
                      <button className="about-secondary-button" onClick={() => void copyAboutInfo()}>
                        Copy diagnostics
                      </button>
                    </div>
                    {aboutStatus && <p className="about-copy-status" role="status">{aboutStatus}</p>}

                    <div className="about-credit">
                      <p>Made By Tanim</p>
                      <p>© 2026 Tanim</p>
                    </div>
                  </section>
                )}
              </div>
            </div>
            <footer className="settings-footer">
              <span>Saved automatically</span>
              <button className="settings-done-button" onClick={() => setSettingsOpen(false)}>Done</button>
            </footer>
          </section>
        )}

        <section className={`control-dock ${file ? "media-active" : ""}`} aria-label="Playback controls">
          <div className="transport-controls">
            <button className="icon-button" disabled={!file} onClick={playPrevious} title="Previous track" aria-label="Previous track">
              <Icon name="skip-back" size={14} />
            </button>
            <button className="icon-button seek-button" disabled={!file} onClick={() => void seekTo(position - 10)} title="Back 10 seconds">
              <Icon name="rewind" size={15} /><small>10</small>
            </button>
            <button
              className="play-button"
              disabled={!file}
              onClick={() => void togglePlayback()}
              title={paused ? "Play" : "Pause"}
              aria-label={paused ? "Play" : "Pause"}
            >
              <Icon name={paused ? "play" : "pause"} size={18} />
            </button>
            <button className="icon-button seek-button" disabled={!file} onClick={() => void seekTo(position + 10)} title="Forward 10 seconds">
              <Icon name="forward" size={15} /><small>10</small>
            </button>
            <button className="icon-button" disabled={!file} onClick={playNext} title="Next track" aria-label="Next track">
              <Icon name="skip-forward" size={14} />
            </button>
          </div>

          <div className="time-display">
            <span>{formatTime(position)}</span>
            <span className="time-total">/ {formatTime(duration)}</span>
          </div>

          <div className="timeline-track">
            <input
              className="seek-slider"
              aria-label="Seek through media"
              type="range"
              min="0"
              max={duration || 0}
              step="0.1"
              value={duration ? Math.min(position, duration) : 0}
              disabled={!file || duration <= 0}
              style={{ "--progress": `${progress}%` } as CSSProperties}
              onPointerDown={() => setScrubbing(true)}
              onPointerUp={() => {
                setScrubbing(false);
                void seekTo(position);
              }}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                setPosition(next);
                if (!scrubbing) void seekTo(next);
              }}
            />
          </div>

          <div className="audio-controls">
            <button className="icon-button library-control" onClick={() => setLibraryPanel("queue")} title="Playback queue" aria-label={`Playback queue, ${queue.length} items`}>
              <Icon name="queue" size={15} />
            </button>
            <button className="icon-button library-control" onClick={() => void enqueueMedia()} title="Add media to queue" aria-label="Add media to queue">
              <Icon name="plus" size={15} />
            </button>
            <button className="icon-button library-control" onClick={() => setLibraryPanel("recent")} title="Recent media" aria-label="Recent media">
              <Icon name="history" size={15} />
            </button>
            <button className="utility-control" disabled={!file} onClick={() => void cyclePlaybackSpeed()} title="Playback speed" aria-label={`Playback speed ${playbackSpeed} times`}>
              {playbackSpeed}×
            </button>
            <button className={`utility-control repeat-${repeatMode}`} disabled={!file} onClick={() => void cycleRepeatMode()} title={`Repeat ${repeatMode}`} aria-label={`Repeat ${repeatMode}`}>
              {repeatMode === "all" ? "All" : repeatMode === "one" ? "One" : "↻"}
            </button>
            <button
              className="icon-button"
              disabled={!file}
              onClick={() => void loadSubtitles()}
              title="Load subtitles"
              aria-label="Load subtitles"
            >
              <Icon name="subtitles" size={16} />
            </button>
            <button className="icon-button" onClick={() => void toggleMute()} title={muted ? "Unmute" : "Mute"}>
              <Icon name={muted || volume === 0 ? "mute" : "volume"} size={15} />
            </button>
            <input
              className="volume-slider"
              aria-label="Volume"
              type="range"
              min="0"
              max="100"
              value={muted ? 0 : volume}
              onChange={(event) => void changeVolume(Number(event.currentTarget.value))}
            />
            <button className="icon-button fullscreen-button" onClick={() => void toggleFullscreen()} title="Fullscreen">
              <Icon name="fullscreen" size={15} />
            </button>
            <button className="icon-button open-small" onClick={openFile} title="Open media">
              <Icon name="plus" size={16} />
            </button>
          </div>
        </section>
      </section>
    </main>
  );
}
