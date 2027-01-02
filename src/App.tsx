import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { RadialSpectrum } from "./RadialSpectrum";

type MediaTrack = {
  id: number;
  track_type: "audio" | "sub" | string;
  title: string | null;
  lang: string | null;
  codec: string | null;
  selected: boolean;
};

type PlaylistEntry = { url: string; title: string | null };

type StreamOpenResult = {
  opened: boolean;
  title: string | null;
  accent: string | null;
  /** The link was a web page, so the title and accent come from yt-dlp. */
  resolved_page: boolean;
  /** The entries, when the link turned out to be a playlist. */
  playlist: PlaylistEntry[];
};

type QueueInfo = { items: string[]; index: number };
type AudioDevice = { name: string; description: string };

type PlaybackState = {
  position: number;
  duration: number | null;
  paused: boolean;
  volume: number;
  muted: boolean;
  ended: boolean;
  error: string | null;
  has_visual: boolean;
  live: boolean;
  speed: number;
  tracks: MediaTrack[];
  title: string | null;
  artist: string | null;
  album: string | null;
};

type DockPopover = "speed" | "tracks" | "tools" | null;
type AbLoop = { a: number | null; b: number | null };
type SidePanel = "video" | "subs" | "chapters" | null;
type Chapter = { time: number; title: string };
type VideoAdjust = { brightness: number; contrast: number; saturation: number; gamma: number; rotate: number; zoom: number; aspect: string };
type SubStyle = { scale: number; pos: number; color: string };
const DEFAULT_VIDEO: VideoAdjust = { brightness: 0, contrast: 0, saturation: 0, gamma: 0, rotate: 0, zoom: 0, aspect: "auto" };
const DEFAULT_SUBS: SubStyle = { scale: 1, pos: 100, color: "#FFFFFF" };
const SUB_STYLE_KEY = "tm-player-sub-style";
const PLAYLISTS_KEY = "tm-player-playlists";
const LIBRARY_KEY = "tm-player-library-folders";
type LyricLine = { time: number; text: string };

function parseLrc(raw: string): LyricLine[] {
  const lines: LyricLine[] = [];
  let offset = 0;
  for (const row of raw.split(/\r?\n/)) {
    const offsetMatch = row.match(/^\[offset:\s*(-?\d+)\]/i);
    if (offsetMatch) {
      offset = Number(offsetMatch[1]) / 1000;
      continue;
    }
    const stamps = [...row.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (stamps.length === 0) continue;
    const text = row.replace(/\[[^\]]*\]/g, "").trim();
    for (const stamp of stamps) {
      const fraction = stamp[3] ? Number(`0.${stamp[3]}`) : 0;
      lines.push({ time: Number(stamp[1]) * 60 + Number(stamp[2]) + fraction - offset, text });
    }
  }
  return lines.sort((a, b) => a.time - b.time);
}

type SavedPlaylist = { name: string; items: string[] };
type LibraryFilter = "all" | "video" | "music";
const ASPECTS = ["auto", "16:9", "4:3", "21:9", "1:1"];
const SUB_COLORS = ["#FFFFFF", "#FFE066", "#7CF5FF", "#9DFF8A", "#FF9AD5"];
const SLEEP_OPTIONS = [15, 30, 60];

const MEDIA_EXTENSIONS = [
  "mp4",
  "mkv",
  "avi",
  "mov",
  "webm",
  "m4v",
  "wmv",
  "flv",
  "ts",
  "mp3",
  "flac",
  "wav",
  "m4a",
  "aac",
  "ogg",
  "opus",
  "wma",
];
const AUDIO_EXTENSIONS_RE = /\.(mp3|flac|wav|m4a|aac|ogg|opus|wma)$/i;
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const HUD_HIDE_DELAY_MS = 2200;

type RepeatMode = "off" | "all" | "one";
type RecentItem = { path: string; at: number };
/** Duration is missing for videos last watched before it was saved. */
type UnfinishedVideo = { path: string; position: number; duration?: number };

const RECENTS_KEY = "tm-player-recents";
const RESUME_KEY = "tm-player-resume";
const DURATIONS_KEY = "tm-player-durations";
const MAX_CONTINUE = 3;
/** Past this share of a video only the credits are left. */
const FINISHED_SHARE = 0.95;
const SHUFFLE_KEY = "tm-player-shuffle";
const REPEAT_KEY = "tm-player-repeat";
const MAX_RECENTS = 8;
const STREAM_NAMES_KEY = "tm-player-stream-names";
const MAX_STREAM_NAMES = 2000;
/** Dead links to pass over in a row before giving up. */
const MAX_STREAM_TRIES = 5;
const OSD_DURATION_MS = 1100;
// Above 100 the sound is amplified. Keep in step with MAX_VOLUME in media.rs.
const MAX_VOLUME = 200;
const NIGHT_KEY = "tm-player-night-mode";
const VOLUME_KEY = "tm-player-volume";
const AUDIO_DEVICE_KEY = "tm-player-audio-device";
const HELPER_ASKED_KEY = "tm-player-youtube-asked";
const HELPER_MESSAGE = "Downloading YouTube support (about 19 MB)…";
const EQ_KEY = "tm-player-eq";
const EQ_BANDS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const EQ_PRESETS: { name: string; gains: number[] }[] = [
  { name: "Flat", gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { name: "Bass boost", gains: [7, 6, 4, 2, 0, 0, 0, 0, 0, 0] },
  { name: "Treble boost", gains: [0, 0, 0, 0, 0, 1, 3, 5, 6, 7] },
  { name: "Vocal", gains: [-3, -2, 0, 3, 5, 5, 3, 1, 0, -2] },
  { name: "Rock", gains: [5, 4, 2, -1, -2, 0, 2, 4, 5, 5] },
  { name: "Pop", gains: [-1, 2, 4, 5, 3, 0, -1, -1, 2, 3] },
  { name: "Classical", gains: [4, 3, 2, 1, -1, -1, 0, 2, 3, 4] },
];

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage errors in restricted WebView environments.
  }
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function fileStem(path: string): string {
  return fileName(path).replace(/\.[^.]+$/, "");
}

/** A network link rather than a file on this computer. */
function isStreamUrl(path: string): boolean {
  return /^[a-z][a-z0-9+.-]+:\/\//i.test(path);
}

/** Links with a user name or password in them are not written to disk. */
function hasCredentials(path: string): boolean {
  return /:\/\/[^/?#@]+@/.test(path);
}

/** A short name for a link that has none: the file it points at, or else the site. */
function urlLabel(link: string): string {
  try {
    const url = new URL(link);
    const last = url.pathname.split("/").pop() ?? "";
    return /\.[a-z0-9]{2,5}$/i.test(last) ? decodeURIComponent(last) : url.host || link;
  } catch {
    return link;
  }
}

function displayName(path: string, streamNames: Record<string, string>): string {
  return isStreamUrl(path) ? streamNames[path] ?? urlLabel(path) : fileStem(path);
}

/** The volume of last time. A boost is not carried over, so nothing starts out louder than 100%. */
function savedVolume(): number {
  const volume = readJson<number>(VOLUME_KEY, 70);
  return Number.isFinite(volume) ? Math.max(0, Math.min(100, volume)) : 70;
}

/** The "earlier / later" control under the audio and subtitle tracks. */
function DelayRow({ what, value, onChange }: { what: string; value: number; onChange: (next: number) => void }) {
  return (
    <div className="sub-delay-row">
      <span>Delay</span>
      <button onClick={() => onChange(value - 0.1)} aria-label={`${what} earlier`}>−</button>
      <output>{value > 0 ? "+" : ""}{value.toFixed(1)}s</output>
      <button onClick={() => onChange(value + 0.1)} aria-label={`${what} later`}>+</button>
      <button className="sub-delay-reset" onClick={() => onChange(0)} disabled={value === 0}>Reset</button>
    </div>
  );
}

function isAudioPath(path: string): boolean {
  return AUDIO_EXTENSIONS_RE.test(path);
}

/** Videos stopped part-way, the last watched first. */
function readUnfinished(): UnfinishedVideo[] {
  const durations = readJson<Record<string, number>>(DURATIONS_KEY, {});
  return Object.entries(readJson<Record<string, number>>(RESUME_KEY, {}))
    .map(([path, position]) => ({ path, position, duration: durations[path] }))
    .filter(
      ({ path, position, duration }) =>
        !isStreamUrl(path) && !isAudioPath(path) && (!duration || position < duration * FINISHED_SHARE),
    )
    .reverse();
}

function isSupportedMediaPath(path: string): boolean {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA_EXTENSIONS.includes(extension);
}

function formatSpeed(speed: number): string {
  const rounded = Math.round(speed * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded}×`;
}

function formatTrackLabel(track: MediaTrack): string {
  const parts: string[] = [];
  if (track.title) parts.push(track.title);
  if (track.lang && (!track.title || !track.title.toLowerCase().includes(track.lang.toLowerCase()))) {
    parts.push(track.lang.toUpperCase());
  }
  if (parts.length === 0) {
    parts.push(track.track_type === "sub" ? `Subtitle ${track.id}` : `Audio ${track.id}`);
  }
  if (track.codec) parts.push(`(${track.codec})`);
  return parts.join(" ");
}

function trapFocusInContainer(event: KeyboardEvent, container: HTMLElement | null) {
  if (!container) return;
  const focusable = Array.from(
    container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  );
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

type Theme =
  | "nothing"
  | "redblack"
  | "material"
  | "charcoal"
  | "glass"
  | "synthwave"
  | "light"
  | "adaptive";

type SettingsSection = "appearance" | "audio" | "youtube" | "remote" | "shortcuts" | "updates" | "about";
type RemoteInfo = { url: string; pin: string; port: number };
type UpdateStatus = "idle" | "checking" | "available" | "downloading" | "ready" | "uptodate" | "error";

const THEME_STORAGE_KEY = "tm-player-theme";
const SETTINGS_SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "audio", label: "Audio & equalizer" },
  { id: "youtube", label: "YouTube support" },
  { id: "remote", label: "Phone remote" },
  { id: "shortcuts", label: "Keyboard shortcuts" },
  { id: "updates", label: "Updates" },
  { id: "about", label: "About" },
];
const THEME_OPTIONS: { value: Theme; label: string; swatch: string }[] = [
  { value: "nothing", label: "Nothing Signature", swatch: "nothing-swatch" },
  { value: "redblack", label: "Nothing Red & Black", swatch: "redblack-swatch" },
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

function readStoredTheme(): Theme {
  try {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(storedTheme) ? storedTheme : "nothing";
  } catch {
    return "nothing";
  }
}

function writeStoredTheme(theme: Theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors in restricted WebView environments.
  }
}

function accentContrastColor(hex: string): string {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return "#0f171a";
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  return luminance > 0.35 ? "#0f171a" : "#ffffff";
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
  | "tracks"
  | "next"
  | "prev"
  | "queue"
  | "shuffle"
  | "repeat"
  | "repeat-one"
  | "trash"
  | "music"
  | "video"
  | "clock"
  | "camera"
  | "folder"
  | "more"
  | "loop"
  | "moon"
  | "pin"
  | "mini"
  | "bookmark"
  | "search";

function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  const paths: Record<IconName, ReactNode> = {
    play: <path d="m8 5 11 7-11 7z" fill="currentColor" stroke="none" />,
    pause: <path d="M8 5h3v14H8zm6 0h3v14h-3z" fill="currentColor" stroke="none" />,
    rewind: <><path d="M3 11a9 9 0 1 1 2.6 6.4" /><path d="M3 4v7h7" /></>,
    forward: <><path d="M21 11a9 9 0 1 0-2.6 6.4" /><path d="M21 4v7h-7" /></>,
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
    tracks: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 11h4m2 0h4M7 15h6" /></>,
    next: <><path d="m6 5 9 7-9 7z" fill="currentColor" /><path d="M19 5v14" /></>,
    prev: <><path d="m18 5-9 7 9 7z" fill="currentColor" /><path d="M5 5v14" /></>,
    queue: <><path d="M4 6h12M4 12h12M4 18h7" /><path d="m17 14 5 3.5-5 3.5z" fill="currentColor" /></>,
    shuffle: <><path d="M3 7h3c5 0 5 10 10 10h5M3 17h3c1.8 0 3-1 4-2.2M14 9.2C15 8 16.200 7 18 7h3" /><path d="m18 4 3 3-3 3m0 4 3 3-3 3" /></>,
    repeat: <><path d="M4 11V9a3 3 0 0 1 3-3h13m0 0-3-3m3 3-3 3M20 13v2a3 3 0 0 1-3 3H4m0 0 3 3m-3-3 3-3" /></>,
    "repeat-one": <><path d="M4 11V9a3 3 0 0 1 3-3h13m0 0-3-3m3 3-3 3M20 13v2a3 3 0 0 1-3 3H4m0 0 3 3m-3-3 3-3" /><path d="M11 10.500 12.500 9.500v5" /></>,
    trash: <><path d="M4 7h16M10 11v6m4-6v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3" /></>,
    music: <><path d="M9 18V5l11-2v13" /><circle cx="6" cy="18" r="3" /><circle cx="17" cy="16" r="3" /></>,
    video: <><rect x="3" y="5" width="14" height="14" rx="2" /><path d="m17 10 4-2.500v9L17 14" /></>,
    more: <><circle cx="5" cy="12" r="1.600" fill="currentColor" /><circle cx="12" cy="12" r="1.600" fill="currentColor" /><circle cx="19" cy="12" r="1.600" fill="currentColor" /></>,
    loop: <><path d="M17 2l4 4-4 4" /><path d="M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4" /><path d="M21 13v2a3 3 0 0 1-3 3H3" /></>,
    moon: <path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z" />,
    pin: <><path d="M12 17v5" /><path d="M9 3h6l-1 6 3 3v2H7v-2l3-3z" /></>,
    mini: <><rect x="3" y="4" width="18" height="16" rx="2" /><rect x="11" y="12" width="8" height="6" rx="1" fill="currentColor" /></>,
    bookmark: <path d="M6 3h12v18l-6-4-6 4z" />,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.500-3.500" /></>,
    folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
    camera: <><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" /><circle cx="12" cy="13" r="3.500" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  };

  return (
    <svg
      className={className}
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
  const [mediaTitle, setMediaTitle] = useState<string | null>(null);
  const [streamNames, setStreamNames] = useState<Record<string, string>>(() =>
    readJson<Record<string, string>>(STREAM_NAMES_KEY, {}),
  );
  // Read by timers that outlive the render they were set up in.
  const streamNamesRef = useRef(streamNames);
  streamNamesRef.current = streamNames;
  const liveRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(true);
  const [ended, setEnded] = useState(false);
  const [endedError, setEndedError] = useState(false);
  const [hasVisual, setHasVisual] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [tracks, setTracks] = useState<MediaTrack[]>([]);
  const [volume, setVolume] = useState(savedVolume);
  const [muted, setMuted] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const [dockHovered, setDockHovered] = useState(false);
  const [activePopover, setActivePopover] = useState<DockPopover>(null);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("appearance");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [theme, setTheme] = useState<Theme>(readStoredTheme);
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
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [queue, setQueue] = useState<string[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [queueOpen, setQueueOpen] = useState(false);
  const [shuffle, setShuffle] = useState<boolean>(() => readJson(SHUFFLE_KEY, false));
  const [repeat, setRepeat] = useState<RepeatMode>(() => readJson<RepeatMode>(REPEAT_KEY, "off"));
  const [unfinished, setUnfinished] = useState<UnfinishedVideo[]>(readUnfinished);
  const [recents, setRecents] = useState<RecentItem[]>(() => readJson<RecentItem[]>(RECENTS_KEY, []));
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [updateNotes, setUpdateNotes] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState(0);
  const [updateMessage, setUpdateMessage] = useState("");
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const pendingUpdateRef = useRef<Update | null>(null);
  const [playlists, setPlaylists] = useState<SavedPlaylist[]>(() => readJson<SavedPlaylist[]>(PLAYLISTS_KEY, []));
  const [playlistsView, setPlaylistsView] = useState(false);
  const [playlistName, setPlaylistName] = useState("");
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryFolders, setLibraryFolders] = useState<string[]>(() => readJson<string[]>(LIBRARY_KEY, []));
  const [libraryItems, setLibraryItems] = useState<string[]>([]);
  const [libraryScanning, setLibraryScanning] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState("");
  const [libraryFilter, setLibraryFilter] = useState<LibraryFilter>("all");
  const [libraryLimit, setLibraryLimit] = useState(120);
  const libraryOpenRef = useRef(false);
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [remoteError, setRemoteError] = useState("");
  const remoteActiveRef = useRef(false);
  const [seekCount, setSeekCount] = useState(0);
  const [lyrics, setLyrics] = useState<LyricLine[]>([]);
  const [showLyrics, setShowLyrics] = useState(true);
  const [sidePanel, setSidePanel] = useState<SidePanel>(null);
  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [videoAdjust, setVideoAdjust] = useState<VideoAdjust>(DEFAULT_VIDEO);
  const [subStyle, setSubStyle] = useState<SubStyle>(() => ({ ...DEFAULT_SUBS, ...readJson<Partial<SubStyle>>(SUB_STYLE_KEY, {}) }));
  const chaptersRef = useRef<Chapter[]>([]);
  const [abLoop, setAbLoop] = useState<AbLoop>({ a: null, b: null });
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepAfterTrack, setSleepAfterTrack] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [miniMode, setMiniMode] = useState(false);
  const abLoopRef = useRef<AbLoop>({ a: null, b: null });
  const sleepTimerRef = useRef(0);
  const sleepAfterTrackRef = useRef(false);
  const miniRestoreRef = useRef<{ maximized: boolean; width: number; height: number; onTop: boolean } | null>(null);
  const [subDelay, setSubDelay] = useState(0);
  const [audioDelay, setAudioDelay] = useState(0);
  const [audioDevice, setAudioDevice] = useState<string>(() => readJson(AUDIO_DEVICE_KEY, "auto"));
  const [audioDevices, setAudioDevices] = useState<AudioDevice[]>([]);
  const [helperDownloading, setHelperDownloading] = useState(false);
  const [helperInstalled, setHelperInstalled] = useState<boolean | null>(null);
  const [helperInstalling, setHelperInstalling] = useState(false);
  const [helperError, setHelperError] = useState("");
  const [helperAsked, setHelperAsked] = useState<boolean>(() => readJson(HELPER_ASKED_KEY, false));
  const [helperPromptReady, setHelperPromptReady] = useState(false);
  const [mediaInfo, setMediaInfo] = useState<{ title: string | null; artist: string | null; album: string | null }>({
    title: null,
    artist: null,
    album: null,
  });
  const [artwork, setArtwork] = useState<string | null>(null);
  const [eqGains, setEqGains] = useState<number[]>(() => {
    const stored = readJson<number[]>(EQ_KEY, []);
    return Array.isArray(stored) && stored.length === 10 ? stored : EQ_PRESETS[0].gains;
  });
  const [nightMode, setNightMode] = useState<boolean>(() => readJson(NIGHT_KEY, false));
  const [osd, setOsd] = useState<{ text: string; key: number } | null>(null);
  const [hoverSeek, setHoverSeek] = useState<{ left: number; time: number } | null>(null);
  const queueRef = useRef<string[]>([]);
  const queueIndexRef = useRef(-1);
  const shuffleRef = useRef(shuffle);
  const repeatRef = useRef(repeat);
  const speedRef = useRef(1);
  const queueOpenRef = useRef(false);
  const sidePanelRef = useRef<SidePanel>(null);
  const mediaInfoRef = useRef<{ title: string | null }>({ title: null });
  const hasVisualRef = useRef(true);
  const subDelayRef = useRef(0);
  const audioDelayRef = useRef(0);
  const helperPromptRef = useRef(false);
  const helperInstallingRef = useRef(false);
  const osdTimerRef = useRef(0);
  const osdKeyRef = useRef(0);
  const pendingResumeRef = useRef<number | null>(null);
  const lastResumeSaveRef = useRef(0);
  const onEndedRef = useRef<() => void>(() => {});
  const externalControlRef = useRef<(cmd: string, value: number | null) => void>(() => {});
  const activeLoadsRef = useRef(0);
  const loadRequestRef = useRef(0);
  const controlRevisionRef = useRef(0);
  const scrubbingRef = useRef(false);
  const pendingSeekRef = useRef(0);
  const positionRef = useRef(position);
  const durationRef = useRef(duration);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const endedRef = useRef(ended);
  const pausedRef = useRef(paused);
  const fileRef = useRef(file);
  const holdHudRef = useRef(true);
  const lastPointerRef = useRef({ x: -1, y: -1 });
  const streamingRef = useRef(streaming);
  const themeRef = useRef(theme);
  const accentPreloadedForRef = useRef<string | null>(null);
  const hudTimerRef = useRef(0);
  const stageClickTimerRef = useRef(0);
  const activePopoverRef = useRef<DockPopover>(null);
  const settingsDialogRef = useRef<HTMLElement | null>(null);
  const streamDialogRef = useRef<HTMLFormElement | null>(null);
  const dockRef = useRef<HTMLElement | null>(null);
  const lastFocusBeforeModalRef = useRef<HTMLElement | null>(null);

  positionRef.current = position;
  durationRef.current = duration;
  volumeRef.current = volume;
  mutedRef.current = muted;
  endedRef.current = ended;
  pausedRef.current = paused;
  fileRef.current = file;
  // In fullscreen only mouse movement keeps the controls up: not a pause, nor a pointer resting on them.
  const holdHud = !file || ended || Boolean(activePopover) || scrubbing || (!isFullscreen && (paused || dockHovered));
  holdHudRef.current = holdHud;
  streamingRef.current = streaming;
  themeRef.current = theme;
  activePopoverRef.current = activePopover;
  queueRef.current = queue;
  queueIndexRef.current = queueIndex;
  shuffleRef.current = shuffle;
  repeatRef.current = repeat;
  speedRef.current = speed;
  queueOpenRef.current = queueOpen;
  sidePanelRef.current = sidePanel;
  abLoopRef.current = abLoop;
  chaptersRef.current = chapters;
  mediaInfoRef.current = mediaInfo;
  libraryOpenRef.current = libraryOpen;
  sleepAfterTrackRef.current = sleepAfterTrack;
  hasVisualRef.current = hasVisual;
  subDelayRef.current = subDelay;
  audioDelayRef.current = audioDelay;

  useEffect(() => writeJson(SHUFFLE_KEY, shuffle), [shuffle]);
  useEffect(() => writeJson(REPEAT_KEY, repeat), [repeat]);
  useEffect(() => {
    writeJson(EQ_KEY, eqGains);
    if (!isTauri()) return;
    const timer = window.setTimeout(() => {
      void invoke("set_equalizer", { gains: eqGains }).catch((reason: unknown) => setError(String(reason)));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [eqGains]);

  useEffect(() => {
    writeJson(NIGHT_KEY, nightMode);
    if (!isTauri()) return;
    void invoke("set_night_mode", { enabled: nightMode }).catch((reason: unknown) => setError(String(reason)));
  }, [nightMode]);

  // Waits a moment before asking, so a file opened from Explorer is not covered.
  useEffect(() => {
    if (!isTauri()) return;
    void invoke<boolean>("helper_installed")
      .then(setHelperInstalled)
      .catch((reason: unknown) => setError(String(reason)));
    const timer = window.setTimeout(() => setHelperPromptReady(true), 800);
    return () => window.clearTimeout(timer);
  }, []);

  // Downloading yt-dlp takes a while.
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let active = true;
    void listen<boolean>("helper-download", (event) => setHelperDownloading(event.payload)).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // The player starts at its own volume until told the saved one.
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("set_volume", { volume: volumeRef.current }).catch((reason: unknown) => setError(String(reason)));
  }, []);

  useEffect(() => {
    writeJson(AUDIO_DEVICE_KEY, audioDevice);
    if (!isTauri()) return;
    void invoke("set_audio_device", { name: audioDevice }).catch((reason: unknown) => setError(String(reason)));
  }, [audioDevice]);

  // Looked up each time the page is shown, as headphones come and go.
  useEffect(() => {
    if (!isTauri() || !settingsOpen || settingsSection !== "audio") return;
    void invoke<AudioDevice[]>("list_audio_devices")
      .then(setAudioDevices)
      .catch((reason: unknown) => setError(String(reason)));
  }, [settingsOpen, settingsSection]);

  useEffect(() => {
    if (!isTauri()) return;
    const timer = window.setTimeout(() => {
      void invoke("set_video_adjust", { ...videoAdjust }).catch((reason: unknown) => setError(String(reason)));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [videoAdjust]);

  useEffect(() => {
    writeJson(SUB_STYLE_KEY, subStyle);
    if (!isTauri()) return;
    const timer = window.setTimeout(() => {
      void invoke("set_subtitle_style", { scale: subStyle.scale, position: subStyle.pos, color: subStyle.color })
        .catch((reason: unknown) => setError(String(reason)));
    }, 120);
    return () => window.clearTimeout(timer);
  }, [subStyle]);

  useEffect(() => {
    setChapters([]);
    if (!file || isStreamUrl(file)) return;
    let cancelled = false;
    let timeout = 0;
    const fetchChapters = async (attempt: number) => {
      try {
        const list = await invoke<Chapter[]>("get_chapters");
        if (cancelled) return;
        if (list.length > 0) setChapters(list);
        else if (attempt < 3) timeout = window.setTimeout(() => void fetchChapters(attempt + 1), 800);
      } catch {
        if (!cancelled && attempt < 3) timeout = window.setTimeout(() => void fetchChapters(attempt + 1), 800);
      }
    };
    timeout = window.setTimeout(() => void fetchChapters(0), 600);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [file]);

  function jumpChapter(direction: 1 | -1) {
    const list = chaptersRef.current;
    if (list.length === 0) return false;
    const now = positionRef.current;
    const target =
      direction > 0
        ? list.find((chapter) => chapter.time > now + 0.5)
        : [...list].reverse().find((chapter) => chapter.time < now - 2);
    void seekTo(target ? target.time : direction > 0 ? now : 0);
    if (target) flashOsd(target.title);
    return true;
  }

  useEffect(() => {
    setLyrics([]);
    if (!file || isStreamUrl(file)) return;
    let cancelled = false;
    void invoke<string | null>("get_lyrics", { path: file })
      .then((raw) => {
        if (!cancelled && raw) setLyrics(parseLrc(raw));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [file]);

  remoteActiveRef.current = remote !== null;

  async function toggleRemote() {
    setRemoteError("");
    try {
      if (remote) {
        await invoke("remote_stop");
        setRemote(null);
      } else {
        setRemote(await invoke<RemoteInfo>("remote_start"));
      }
    } catch (reason) {
      setRemoteError(String(reason));
    }
  }

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let active = true;
    void listen<{ cmd: string; value: number | null }>("remote-command", (event) => {
      externalControlRef.current(event.payload.cmd, event.payload.value);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    void invoke<RemoteInfo | null>("remote_status").then((info) => {
      if (active && info) setRemote(info);
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!remote) return;
    const push = () => {
      const current = fileRef.current;
      const info = mediaInfoRef.current;
      void invoke("remote_set_state", {
        json: JSON.stringify({
          title: current ? info.title || displayName(current, streamNamesRef.current) : null,
          position: positionRef.current,
          duration: durationRef.current,
          paused: pausedRef.current,
          volume: volumeRef.current,
          muted: mutedRef.current,
          queueIndex: queueIndexRef.current,
          queueLength: queueRef.current.length,
        }),
      }).catch(() => {});
    };
    push();
    const timer = window.setInterval(push, 700);
    return () => window.clearInterval(timer);
  }, [remote]);

  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    let active = true;
    void listen<{ cmd: string; value: number | null }>("media-key", (event) => {
      externalControlRef.current(event.payload.cmd, event.payload.value);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  // Keeps the Windows "now playing" card and its timeline in step with the player.
  useEffect(() => {
    if (!isTauri() || !file) return;
    const isStream = isStreamUrl(file);
    const tag = mediaInfo.title !== fileName(file) ? mediaInfo.title : null;
    const push = () =>
      void invoke("update_media_session", {
        nowPlaying: {
          title: isStream
            ? mediaTitle || mediaInfo.title || displayName(file, streamNamesRef.current)
            : tag || fileStem(file),
          artist: mediaInfo.artist ?? "",
          album: mediaInfo.album ?? "",
          duration,
          position: positionRef.current,
          playing: !paused && !ended,
        },
      }).catch((reason: unknown) => console.warn(reason));
    push();
    const timer = window.setInterval(push, 5000);
    return () => window.clearInterval(timer);
  }, [file, mediaTitle, mediaInfo, duration, paused, ended, seekCount]);

  function savePlaylist() {
    const name = playlistName.trim();
    if (!name || queueRef.current.length === 0) return;
    const next = [{ name, items: queueRef.current }, ...playlists.filter((item) => item.name !== name)];
    setPlaylists(next);
    writeJson(PLAYLISTS_KEY, next);
    setPlaylistName("");
    flashOsd(`Saved playlist “${name}”`);
  }

  function deletePlaylist(name: string) {
    const next = playlists.filter((item) => item.name !== name);
    setPlaylists(next);
    writeJson(PLAYLISTS_KEY, next);
  }

  async function loadPlaylist(playlist: SavedPlaylist) {
    if (playlist.items.length === 0) return;
    setPlaylistsView(false);
    await openMediaPath(playlist.items[0], { items: playlist.items, index: 0 });
  }

  async function scanLibrary(folders = libraryFolders) {
    if (folders.length === 0) {
      setLibraryItems([]);
      return;
    }
    setLibraryScanning(true);
    try {
      const results = await Promise.all(
        folders.map((folder) => invoke<string[]>("list_media_folder", { path: folder, recursive: true }).catch(() => [])),
      );
      const merged = Array.from(new Set(results.flat())).sort((a, b) => fileName(a).toLowerCase().localeCompare(fileName(b).toLowerCase()));
      setLibraryItems(merged);
    } finally {
      setLibraryScanning(false);
    }
  }

  async function addLibraryFolder() {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (typeof selected !== "string" || libraryFolders.includes(selected)) return;
      const next = [...libraryFolders, selected];
      setLibraryFolders(next);
      writeJson(LIBRARY_KEY, next);
      await scanLibrary(next);
    } catch (reason) {
      setError(String(reason));
    }
  }

  function removeLibraryFolder(folder: string) {
    const next = libraryFolders.filter((item) => item !== folder);
    setLibraryFolders(next);
    writeJson(LIBRARY_KEY, next);
    void scanLibrary(next);
  }

  function toggleLibrary() {
    setLibraryOpen((open) => {
      if (!open) void scanLibrary();
      return !open;
    });
    setSettingsOpen(false);
    setLibraryLimit(120);
  }

  function openSidePanel(panel: Exclude<SidePanel, null>) {
    setSidePanel((current) => (current === panel ? null : panel));
    setQueueOpen(false);
    setActivePopover(null);
  }

  async function cycleAbLoop() {
    if (!fileRef.current || endedRef.current) return;
    const current = abLoopRef.current;
    let next: AbLoop;
    if (current.a === null) {
      next = { a: positionRef.current, b: null };
      flashOsd(`Loop start A ${formatTime(next.a!)}`);
    } else if (current.b === null) {
      if (positionRef.current <= current.a + 0.5) {
        flashOsd("Pick point B later in the media");
        return;
      }
      next = { a: current.a, b: positionRef.current };
      flashOsd(`Looping ${formatTime(next.a!)} → ${formatTime(next.b!)}`);
    } else {
      next = { a: null, b: null };
      flashOsd("A-B loop off");
    }
    setAbLoop(next);
    try {
      await invoke("set_ab_loop", next.a !== null && next.b !== null ? next : { a: null, b: null });
    } catch (reason) {
      setError(String(reason));
    }
  }

  function setSleepTimer(minutes: number | null, afterTrack = false) {
    window.clearTimeout(sleepTimerRef.current);
    setSleepAfterTrack(afterTrack);
    if (minutes === null) {
      setSleepEndsAt(null);
      flashOsd(afterTrack ? "Sleep: stop after this track" : "Sleep timer off");
      return;
    }
    setSleepEndsAt(Date.now() + minutes * 60_000);
    flashOsd(`Sleep timer: ${minutes} min`);
    sleepTimerRef.current = window.setTimeout(() => {
      setSleepEndsAt(null);
      if (!pausedRef.current) void invoke("toggle_playback").catch(() => {});
      flashOsd("Sleep timer: paused");
    }, minutes * 60_000);
  }

  async function toggleAlwaysOnTop(next = !alwaysOnTop) {
    try {
      await appWindow?.setAlwaysOnTop(next);
      setAlwaysOnTop(next);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleMiniMode() {
    if (!appWindow) return;
    try {
      if (!miniMode) {
        const maximized = await appWindow.isMaximized();
        const scale = await appWindow.scaleFactor();
        const size = await appWindow.innerSize();
        miniRestoreRef.current = {
          maximized,
          width: size.width / scale,
          height: size.height / scale,
          onTop: alwaysOnTop,
        };
        if (await appWindow.isFullscreen()) await appWindow.setFullscreen(false);
        if (maximized) await appWindow.unmaximize();
        await appWindow.setMinSize(new LogicalSize(320, 200));
        await appWindow.setSize(new LogicalSize(460, 300));
        await appWindow.setAlwaysOnTop(true);
        setAlwaysOnTop(true);
        setMiniMode(true);
        setActivePopover(null);
        setQueueOpen(false);
      } else {
        const restore = miniRestoreRef.current;
        setMiniMode(false);
        await appWindow.setAlwaysOnTop(restore?.onTop ?? false);
        setAlwaysOnTop(restore?.onTop ?? false);
        await appWindow.setMinSize(new LogicalSize(720, 480));
        if (restore?.maximized) {
          await appWindow.maximize();
        } else if (restore) {
          await appWindow.setSize(new LogicalSize(restore.width, restore.height));
        }
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    if (abLoopRef.current.a !== null || abLoopRef.current.b !== null) {
      setAbLoop({ a: null, b: null });
      void invoke("set_ab_loop", { a: null, b: null }).catch(() => {});
    }
  }, [file]);

  async function changeAudioDelay(next: number) {
    const bounded = Math.max(-60, Math.min(60, Math.round(next * 10) / 10));
    audioDelayRef.current = bounded;
    setAudioDelay(bounded);
    try {
      await invoke("set_audio_delay", { seconds: bounded });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function stepFrame(back: boolean) {
    if (!fileRef.current || endedRef.current || !hasVisualRef.current) return;
    controlRevisionRef.current += 1;
    pausedRef.current = true;
    setPaused(true);
    flashOsd(back ? "Previous frame" : "Next frame");
    try {
      await invoke("frame_step", { back });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function changeSubDelay(next: number) {
    const bounded = Math.max(-60, Math.min(60, Math.round(next * 10) / 10));
    setSubDelay(bounded);
    try {
      await invoke("set_subtitle_delay", { seconds: bounded });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function checkForUpdates(silent: boolean) {
    if (!isTauri()) return;
    setUpdateStatus((current) => (current === "downloading" || current === "ready" ? current : "checking"));
    try {
      const update = await check();
      if (update) {
        pendingUpdateRef.current = update;
        setUpdateVersion(update.version);
        setUpdateNotes(update.body ?? null);
        setUpdateBannerDismissed(false);
        setUpdateStatus("available");
        setUpdateMessage("");
      } else {
        setUpdateStatus("uptodate");
        setUpdateMessage("You're on the latest version.");
      }
    } catch (reason) {
      setUpdateStatus(silent ? "idle" : "error");
      setUpdateMessage(silent ? "" : `Could not check for updates: ${String(reason)}`);
    }
  }

  async function installUpdate() {
    const update = pendingUpdateRef.current;
    if (!update) return;
    setUpdateStatus("downloading");
    setUpdateProgress(0);
    let total = 0;
    let received = 0;
    try {
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          received += event.data.chunkLength;
          if (total > 0) setUpdateProgress(Math.min(100, (received / total) * 100));
        } else if (event.event === "Finished") {
          setUpdateProgress(100);
        }
      });
      setUpdateStatus("ready");
      await relaunch();
    } catch (reason) {
      setUpdateStatus("error");
      setUpdateMessage(`Update failed: ${String(reason)}`);
    }
  }

  useEffect(() => {
    if (!isTauri() || import.meta.env.DEV) return;
    const first = window.setTimeout(() => void checkForUpdates(true), 5000);
    const repeat = window.setInterval(() => void checkForUpdates(true), 6 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(repeat);
    };
  }, []);

  async function loadSubtitleFile() {
    setActivePopover(null);
    try {
      const selected = await open({
        multiple: false,
        filters: [{ name: "Subtitles", extensions: ["srt", "ass", "ssa", "vtt", "sub"] }],
      });
      if (typeof selected !== "string") return;
      await invoke("load_subtitle", { path: selected });
      flashOsd("Subtitles loaded");
    } catch (reason) {
      setError(String(reason));
    }
  }

  useEffect(() => {
    setArtwork(null);
    setMediaInfo({ title: null, artist: null, album: null });
    if (!file || hasVisual || isStreamUrl(file)) return;
    let cancelled = false;
    let timeout = 0;
    const fetchArtwork = async (attempt: number) => {
      try {
        const url = await invoke<string | null>("get_audio_artwork");
        if (cancelled) return;
        if (url) setArtwork(url);
        // The track list may not have been ready yet.
        else if (attempt < 3) timeout = window.setTimeout(() => void fetchArtwork(attempt + 1), 650);
      } catch {
        if (!cancelled && attempt < 3) timeout = window.setTimeout(() => void fetchArtwork(attempt + 1), 650);
      }
    };
    timeout = window.setTimeout(() => void fetchArtwork(0), 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [file, hasVisual]);

  async function captureScreenshot() {
    if (!fileRef.current || !hasVisualRef.current) {
      flashOsd("Nothing to capture");
      return;
    }
    try {
      await invoke<string>("take_screenshot");
      flashOsd("Screenshot saved to Pictures/TM Player");
    } catch (reason) {
      setError(String(reason));
    }
  }

  function flashOsd(text: string) {
    window.clearTimeout(osdTimerRef.current);
    osdKeyRef.current += 1;
    setOsd({ text, key: osdKeyRef.current });
    osdTimerRef.current = window.setTimeout(() => setOsd(null), OSD_DURATION_MS);
  }

  function nameStreams(entries: PlaylistEntry[]) {
    setStreamNames((current) => {
      const next = { ...current };
      for (const { url, title } of entries) {
        if (title && !hasCredentials(url)) next[url] = title;
      }
      const keys = Object.keys(next);
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_STREAM_NAMES))) delete next[key];
      writeJson(STREAM_NAMES_KEY, next);
      return next;
    });
  }

  function rememberRecent(path: string) {
    if (hasCredentials(path)) return;
    setRecents((current) => {
      const next = [{ path, at: Date.now() }, ...current.filter((item) => item.path !== path)].slice(0, MAX_RECENTS);
      writeJson(RECENTS_KEY, next);
      return next;
    });
  }

  function clearRecents() {
    setRecents([]);
    writeJson(RECENTS_KEY, []);
  }

  function saveResume(path: string, seconds: number | null, duration?: number) {
    const map = readJson<Record<string, number>>(RESUME_KEY, {});
    const durations = readJson<Record<string, number>>(DURATIONS_KEY, {});
    // Removed first so that the entry moves to the end: the newest are last.
    delete map[path];
    if (seconds !== null) {
      map[path] = Math.floor(seconds);
      if (duration) durations[path] = Math.floor(duration);
    }
    const keys = Object.keys(map);
    if (keys.length > 200) delete map[keys[0]];
    for (const key of Object.keys(durations)) if (!(key in map)) delete durations[key];
    writeJson(RESUME_KEY, map);
    writeJson(DURATIONS_KEY, durations);
  }

  function forgetUnfinished(path: string) {
    saveResume(path, null);
    setUnfinished(readUnfinished());
  }

  function pickNextIndex(auto: boolean): number {
    const items = queueRef.current;
    const current = queueIndexRef.current;
    if (items.length === 0) return -1;
    if (shuffleRef.current && items.length > 1) {
      let candidate = current;
      while (candidate === current) candidate = Math.floor(Math.random() * items.length);
      return candidate;
    }
    const next = current + 1;
    if (next < items.length) return next;
    return !auto || repeatRef.current === "all" ? 0 : -1;
  }

  async function playNext() {
    const next = pickNextIndex(false);
    if (next < 0 || queueRef.current.length < 2) {
      flashOsd("End of queue");
      return;
    }
    await playFromQueue(next, 1);
  }

  async function playPrevious() {
    const items = queueRef.current;
    // A live stream has no start to go back to.
    if (!liveRef.current && (positionRef.current > 3 || items.length < 2)) {
      await seekTo(0);
      flashOsd("Restart");
      return;
    }
    if (items.length < 2) {
      flashOsd("Live stream");
      return;
    }
    const prev = queueIndexRef.current > 0 ? queueIndexRef.current - 1 : items.length - 1;
    await playFromQueue(prev, -1);
  }

  // Plays the queue entry at `index`. Dead links are passed over, as channel lists often have some.
  async function playFromQueue(index: number, step: 1 | -1) {
    const items = queueRef.current;
    for (let tries = 0; tries < MAX_STREAM_TRIES; tries += 1) {
      const at = index + step * tries;
      if (at < 0 || at >= items.length) return;
      try {
        await loadMedia(items[at], { items, index: at });
        return;
      } catch (reason) {
        setError(String(reason));
        if (!isStreamUrl(items[at])) return;
      }
    }
  }

  function handleMediaEnded() {
    const current = fileRef.current;
    if (current) saveResume(current, null);
    if (sleepAfterTrackRef.current) {
      setSleepAfterTrack(false);
      flashOsd("Sleep timer: stopped after this track");
      return;
    }
    if (repeatRef.current === "one") {
      void replayCurrentMedia();
      return;
    }
    const next = pickNextIndex(true);
    if (next >= 0 && queueRef.current.length > 1) {
      void playFromQueue(next, 1);
    }
  }
  onEndedRef.current = handleMediaEnded;
  // Reassigned every render so outside controls act on current state, not the first render's.
  externalControlRef.current = (cmd, value) => {
    if (cmd === "toggle") void togglePlayOrReplay();
    else if (cmd === "play") void setPlaying(true);
    else if (cmd === "pause") void setPlaying(false);
    else if (cmd === "next") void playNext();
    else if (cmd === "prev") void playPrevious();
    else if (cmd === "seek" && value !== null && !endedRef.current) void seekTo(value);
    else if (cmd === "seekby" && value !== null && !endedRef.current) void seekTo(positionRef.current + value);
    else if (cmd === "volume" && value !== null) void changeVolume(value);
    else if (cmd === "mute") void toggleMute();
    else if (cmd === "fullscreen") void toggleFullscreen();
    else if (cmd === "shuffle") toggleShuffle();
  };

  function removeFromQueue(index: number) {
    const items = queueRef.current;
    if (index < 0 || index >= items.length || index === queueIndexRef.current) return;
    setQueue(items.filter((_, i) => i !== index));
    if (index < queueIndexRef.current) setQueueIndex(queueIndexRef.current - 1);
  }

  function clearUpcoming() {
    const current = queueIndexRef.current;
    setQueue(current >= 0 ? [queueRef.current[current]] : []);
    setQueueIndex(current >= 0 ? 0 : -1);
  }

  async function addToQueue() {
    try {
      const selected = await open({ multiple: true, filters: [{ name: "Media", extensions: MEDIA_EXTENSIONS }] });
      if (!Array.isArray(selected) || selected.length === 0) return;
      if (!fileRef.current) {
        await openMediaPath(selected[0], { items: selected, index: 0 });
      } else {
        setQueue((current) => [...current, ...selected.filter((path) => !current.includes(path))]);
        flashOsd(`Added ${selected.length} to queue`);
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  function cycleRepeat() {
    const next: RepeatMode = repeatRef.current === "off" ? "all" : repeatRef.current === "all" ? "one" : "off";
    setRepeat(next);
    flashOsd(`Repeat: ${next === "off" ? "off" : next === "all" ? "queue" : "this track"}`);
  }

  function toggleShuffle() {
    const next = !shuffleRef.current;
    setShuffle(next);
    flashOsd(next ? "Shuffle on" : "Shuffle off");
  }

  function stepSpeed(direction: 1 | -1) {
    const current = speedRef.current;
    const idx = SPEED_OPTIONS.findIndex((option) => option >= current - 0.01);
    const base = idx < 0 ? SPEED_OPTIONS.length - 1 : idx;
    const target = SPEED_OPTIONS[Math.max(0, Math.min(SPEED_OPTIONS.length - 1, base + direction))];
    void changeSpeed(target);
    flashOsd(`Speed ${formatSpeed(target)}`);
  }

  useEffect(() => {
    if (!appWindow) return;

    let active = true;
    let unlistenResize: (() => void) | undefined;
    const syncWindowState = () => {
      void appWindow.isFullscreen()
        .then((fullscreen) => {
          if (active) setIsFullscreen(fullscreen);
        })
        .catch((reason: unknown) => {
          if (active) setError(String(reason));
        });
      void appWindow.isMaximized()
        .then((maximized) => {
          if (active) setIsMaximized(maximized);
        })
        .catch((reason: unknown) => {
          if (active) setError(String(reason));
        });
    };

    syncWindowState();
    void appWindow.onResized(syncWindowState)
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

    void invoke<string | null>("take_initial_file")
      .then((initialPath) => {
        if (active && initialPath) {
          void playWithSiblings(initialPath);
        }
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason));
      });

    let unlistenExternal: (() => void) | undefined;
    void listen<string>("open-external", (event) => {
      if (active) void playWithSiblings(event.payload);
    }).then((unlisten) => {
      if (active) unlistenExternal = unlisten;
      else unlisten();
    });

    let unlistenDrop: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (!active) return;
        const payload = event.payload;
        if (payload.type === "enter") {
          setDraggingFiles(true);
        } else if (payload.type === "leave") {
          setDraggingFiles(false);
        } else if (payload.type === "drop") {
          setDraggingFiles(false);
          const candidates = payload.paths.filter(isSupportedMediaPath);
          if (candidates.length > 0) {
            void openMediaPath(candidates[0], { items: candidates, index: 0 });
          } else if (payload.paths.length > 0) {
            void invoke<string[]>("list_media_folder", { path: payload.paths[0], recursive: false })
              .then((files) => {
                if (files.length > 0 && !/\.[a-z0-9]{1,5}$/i.test(payload.paths[0])) {
                  void openMediaPath(files[0], { items: files, index: 0 });
                } else {
                  setError("Unsupported file type. Drop a supported video or audio file or a folder.");
                }
              })
              .catch(() => setError("Unsupported file type. Drop a supported video or audio file or a folder."));
          }
        }
      })
      .then((unlisten) => {
        if (active) unlistenDrop = unlisten;
        else unlisten();
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason));
      });

    return () => {
      active = false;
      unlistenDrop?.();
      unlistenExternal?.();
      window.clearTimeout(stageClickTimerRef.current);
      window.clearTimeout(hudTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (settingsOpen) {
      if (!lastFocusBeforeModalRef.current && document.activeElement instanceof HTMLElement) {
        lastFocusBeforeModalRef.current = document.activeElement;
      }
      settingsDialogRef.current?.querySelector<HTMLElement>("button, input")?.focus();
    } else if (streamDialogOpen) {
      if (!lastFocusBeforeModalRef.current && document.activeElement instanceof HTMLElement) {
        lastFocusBeforeModalRef.current = document.activeElement;
      }
    } else if (lastFocusBeforeModalRef.current) {
      lastFocusBeforeModalRef.current.focus();
      lastFocusBeforeModalRef.current = null;
    }
  }, [settingsOpen, streamDialogOpen]);

  useEffect(() => {
    if (!activePopover) return;
    const onPointerDown = (event: PointerEvent) => {
      if (dockRef.current && event.target instanceof Node && !dockRef.current.contains(event.target)) {
        setActivePopover(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [activePopover]);

  useEffect(() => {
    if (holdHud) {
      window.clearTimeout(hudTimerRef.current);
      setHudVisible(true);
      return;
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudVisible(false);
    }, HUD_HIDE_DELAY_MS);
    return () => window.clearTimeout(hudTimerRef.current);
  }, [holdHud, file, paused, isFullscreen]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.setProperty("--adaptive-accent", adaptiveAccent);
    root.style.setProperty("--adaptive-contrast", accentContrastColor(adaptiveAccent));
    writeStoredTheme(theme);
  }, [theme, adaptiveAccent]);

  useEffect(() => {
    if (!file || theme !== "adaptive") return;
    if (accentPreloadedForRef.current === file) {
      accentPreloadedForRef.current = null;
      return;
    }

    let cancelled = false;
    let timeout = 0;
    let lastError = "";
    const isRemoteStream = isStreamUrl(file);
    const maxAttempts = isRemoteStream ? 1 : 4;
    setAdaptiveAccent("#72d6c6");
    setAdaptiveStatus("Sampling current artwork…");

    const sampleArtwork = async () => {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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

        if (attempt < maxAttempts - 1) {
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

    let active = true;
    let timer = 0;

    const refresh = async () => {
      const revisionAtStart = controlRevisionRef.current;
      try {
        const state = await invoke<PlaybackState | null>("get_playback_state");
        if (!active) return;
        if (state) {
          if (state.error) {
            setError(state.error);
          }
          if (revisionAtStart === controlRevisionRef.current) {
            const justEnded = state.ended && !endedRef.current && !state.error;
            if (state.duration && pendingResumeRef.current !== null) {
              const resumeAt = pendingResumeRef.current;
              pendingResumeRef.current = null;
              if (resumeAt < state.duration - 5) {
                void invoke("seek", { seconds: resumeAt }).catch(() => {});
                flashOsd(`Resumed at ${formatTime(resumeAt)}`);
              }
            } else if (
              !state.ended &&
              !isStreamUrl(file) &&
              state.duration &&
              state.duration > 60 &&
              state.position > 10 &&
              Date.now() - lastResumeSaveRef.current > 4000
            ) {
              lastResumeSaveRef.current = Date.now();
              saveResume(file, state.position, state.duration);
            }
            if (justEnded) window.setTimeout(() => onEndedRef.current(), 0);
            setDuration(state.duration ?? 0);
            setPaused(state.paused);
            setEnded(state.ended);
            endedRef.current = state.ended;
            setHasVisual(state.has_visual);
            liveRef.current = state.live;
            setSpeed(state.speed);
            setTracks(state.tracks);
            setMediaInfo((current) =>
              current.title === state.title && current.artist === state.artist && current.album === state.album
                ? current
                : { title: state.title, artist: state.artist, album: state.album },
            );
            if (state.error) {
              setEndedError(true);
            } else if (!state.ended) {
              setEndedError(false);
            }
            setVolume(state.volume);
            volumeRef.current = state.volume;
            setMuted(state.muted);
            mutedRef.current = state.muted;
            if (!scrubbingRef.current) {
              const nextPosition = state.ended && state.duration == null ? 0 : state.position;
              setPosition(nextPosition);
              positionRef.current = nextPosition;
            }
          }
        }
      } catch (reason: unknown) {
        if (active) setError(String(reason));
      } finally {
        if (active) {
          timer = window.setTimeout(() => void refresh(), 500);
        }
      }
    };

    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [file]);

  useEffect(() => {
    if (!scrubbing) return;

    const finishScrubbing = () => {
      if (!scrubbingRef.current) return;
      scrubbingRef.current = false;
      setScrubbing(false);
      void seekTo(pendingSeekRef.current);
    };

    window.addEventListener("pointerup", finishScrubbing);
    window.addEventListener("pointercancel", finishScrubbing);
    return () => {
      window.removeEventListener("pointerup", finishScrubbing);
      window.removeEventListener("pointercancel", finishScrubbing);
    };
  }, [scrubbing]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        if (streamDialogOpen) {
          trapFocusInContainer(event, streamDialogRef.current);
          return;
        }
        if (settingsOpen) {
          trapFocusInContainer(event, settingsDialogRef.current);
          return;
        }
      }
      if (event.key === "Escape") {
        if (helperPromptRef.current) {
          event.preventDefault();
          if (!helperInstallingRef.current) answerHelperPrompt();
        } else if (streamDialogOpen && !streamingRef.current) {
          event.preventDefault();
          setStreamDialogOpen(false);
        } else if (settingsOpen) {
          event.preventDefault();
          setSettingsOpen(false);
        } else if (libraryOpenRef.current) {
          event.preventDefault();
          setLibraryOpen(false);
        } else if (sidePanelRef.current) {
          event.preventDefault();
          setSidePanel(null);
        } else if (queueOpenRef.current) {
          event.preventDefault();
          setQueueOpen(false);
        } else if (activePopoverRef.current) {
          event.preventDefault();
          setActivePopover(null);
        } else {
          // Nothing is open over the player, so Esc leaves fullscreen.
          void exitFullscreen();
        }
        return;
      }
      if (settingsOpen || streamDialogOpen || libraryOpenRef.current || helperPromptRef.current) return;
      revealHud();
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }

      if (event.code === "Space") {
        if (
          target instanceof HTMLButtonElement ||
          (target instanceof HTMLElement && target.getAttribute("role") === "button")
        ) {
          return;
        }
        if (!file || event.repeat) return;
        event.preventDefault();
        void togglePlayOrReplay();
      } else if (event.code === "ArrowLeft" || event.code === "ArrowRight") {
        if (!file || endedRef.current) return;
        event.preventDefault();
        if (event.shiftKey && jumpChapter(event.code === "ArrowLeft" ? -1 : 1)) return;
        const delta = event.code === "ArrowLeft" ? -10 : 10;
        void seekTo(positionRef.current + delta);
        flashOsd(`${delta > 0 ? "+" : "−"}10s`);
      } else if (event.code === "ArrowUp" || event.code === "ArrowDown") {
        event.preventDefault();
        const next = Math.max(0, Math.min(MAX_VOLUME, volumeRef.current + (event.code === "ArrowUp" ? 5 : -5)));
        void changeVolume(next);
        flashOsd(`Volume ${Math.round(next)}%`);
      } else if (event.key === "," || event.key === ".") {
        void stepFrame(event.key === ",");
      } else if (event.repeat) {
        return;
      } else if (event.key.toLowerCase() === "j" || event.key.toLowerCase() === "k") {
        if (!fileRef.current) return;
        const next = audioDelayRef.current + (event.key.toLowerCase() === "j" ? -0.1 : 0.1);
        void changeAudioDelay(next);
        flashOsd(`Audio delay ${Math.round(next * 10) / 10}s`);
      } else if (event.key.toLowerCase() === "m") {
        flashOsd(mutedRef.current ? "Unmuted" : "Muted");
        void toggleMute();
      } else if (event.key.toLowerCase() === "f") {
        void toggleFullscreen();
      } else if (event.key.toLowerCase() === "n") {
        if (fileRef.current) void playNext();
      } else if (event.key.toLowerCase() === "p") {
        if (fileRef.current) void playPrevious();
      } else if (event.key === "]") {
        if (fileRef.current) stepSpeed(1);
      } else if (event.key === "[") {
        if (fileRef.current) stepSpeed(-1);
      } else if (event.key.toLowerCase() === "q") {
        setSidePanel(null);
        setQueueOpen((open) => !open);
      } else if (event.key.toLowerCase() === "s") {
        toggleShuffle();
      } else if (event.key.toLowerCase() === "r") {
        cycleRepeat();
      } else if (event.key.toLowerCase() === "l") {
        void cycleAbLoop();
      } else if (event.key.toLowerCase() === "c") {
        void captureScreenshot();
      } else if (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "x") {
        if (!fileRef.current) return;
        const next = subDelayRef.current + (event.key.toLowerCase() === "z" ? -0.1 : 0.1);
        void changeSubDelay(next);
        flashOsd(`Subtitle delay ${Math.round(next * 10) / 10}s`);
      } else if (event.key === "?") {
        setSettingsSection("shortcuts");
        setSettingsOpen(true);
      } else if (/^[0-9]$/.test(event.key)) {
        if (!fileRef.current || endedRef.current || durationRef.current <= 0) return;
        void seekTo((durationRef.current * Number(event.key)) / 10);
        flashOsd(`${Number(event.key) * 10}%`);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [file, settingsOpen, streamDialogOpen]);

  function revealHud() {
    setHudVisible(true);
    window.clearTimeout(hudTimerRef.current);
    if (!holdHudRef.current) {
      hudTimerRef.current = window.setTimeout(() => {
        setHudVisible(false);
      }, HUD_HIDE_DELAY_MS);
    }
  }

  function revealHudOnMove(event: { screenX: number; screenY: number }) {
    // Windows also reports a move when only what is under the pointer changed.
    const last = lastPointerRef.current;
    if (last.x === event.screenX && last.y === event.screenY) return;
    lastPointerRef.current = { x: event.screenX, y: event.screenY };
    revealHud();
  }

  function beginMediaLoad() {
    activeLoadsRef.current += 1;
    setMediaLoading(true);
  }

  function endMediaLoad() {
    activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1);
    setMediaLoading(activeLoadsRef.current > 0);
  }

  function applyPageAccent(url: string, accent: string | null) {
    accentPreloadedForRef.current = url;
    setAdaptiveAccent(accent ?? "#72d6c6");
    setAdaptiveStatus(
      accent ? "Accent sampled from the current artwork." : "No colorful cover art found; using the default accent.",
    );
  }

  // Opens a file or a network link. Throws if it cannot; false if a newer request replaced this one.
  async function loadMedia(selected: string, queueInfo?: QueueInfo, depth = 0): Promise<boolean> {
    setError(null);
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    const isStream = isStreamUrl(selected);
    const fetchAccent = isStream && themeRef.current === "adaptive";
    let playlist: PlaylistEntry[] = [];
    beginMediaLoad();
    try {
      const stream = isStream
        ? await invoke<StreamOpenResult>("open_stream", { url: selected, fetchAccent, bypassCache: false })
        : null;
      const opened = stream ? stream.opened : await invoke<boolean>("open_media", { path: selected });
      if (loadRequestRef.current !== requestId) return false;
      if (!opened) {
        playlist = stream?.playlist ?? [];
        if (playlist.length === 0) return false;
      } else {
        controlRevisionRef.current += 1;
        if (queueInfo) {
          setQueue(queueInfo.items);
          setQueueIndex(queueInfo.index);
        } else {
          const existing = queueRef.current.indexOf(selected);
          if (existing >= 0) {
            setQueueIndex(existing);
          } else {
            setQueue([selected]);
            setQueueIndex(0);
          }
        }
        rememberRecent(selected);
        if (subDelayRef.current !== 0) void changeSubDelay(0);
        if (audioDelayRef.current !== 0) void changeAudioDelay(0);
        pendingResumeRef.current = readJson<Record<string, number>>(RESUME_KEY, {})[selected] ?? null;
        lastResumeSaveRef.current = Date.now();
        accentPreloadedForRef.current = null;
        if (stream?.resolved_page && fetchAccent) applyPageAccent(selected, stream.accent);
        if (stream?.title) nameStreams([{ url: selected, title: stream.title }]);
        setFile(selected);
        setMediaTitle(stream?.title ?? null);
        // Radio and other sound-only streams are recognised once they are playing.
        setHasVisual(isStream || !AUDIO_EXTENSIONS_RE.test(selected));
        liveRef.current = false;
        setTracks([]);
        setActivePopover(null);
        setPosition(0);
        positionRef.current = 0;
        setDuration(0);
        durationRef.current = 0;
        setPaused(false);
        setEnded(false);
        endedRef.current = false;
        setEndedError(false);
        setArtworkCaptureVersion((version) => version + 1);
        return true;
      }
    } catch (reason) {
      if (loadRequestRef.current !== requestId) return false;
      throw reason;
    } finally {
      endMediaLoad();
    }
    return openPlaylistLink(selected, playlist, depth);
  }

  // A playlist link fills the queue, then plays its first entry that works.
  async function openPlaylistLink(source: string, entries: PlaylistEntry[], depth: number): Promise<boolean> {
    if (depth >= 3) throw "This playlist only leads to more playlists.";
    nameStreams(entries);
    rememberRecent(source);
    const items = entries.map((entry) => entry.url);
    setQueue(items);
    setQueueIndex(-1);
    queueRef.current = items;
    queueIndexRef.current = -1;
    let failure: unknown;
    for (let index = 0; index < Math.min(items.length, MAX_STREAM_TRIES); index += 1) {
      try {
        return await loadMedia(items[index], { items, index }, depth + 1);
      } catch (reason) {
        failure = reason;
      }
    }
    throw failure;
  }

  async function openMediaPath(selected: string, queueInfo?: QueueInfo) {
    try {
      await loadMedia(selected, queueInfo);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function playWithSiblings(path: string) {
    try {
      const siblings = await invoke<string[]>("list_media_folder", { path, recursive: false });
      const index = siblings.findIndex((item) => item.toLowerCase() === path.toLowerCase());
      if (index >= 0 && siblings.length > 1) {
        await openMediaPath(path, { items: siblings, index });
        return;
      }
    } catch {
      // Fall back to playing just the one file.
    }
    await openMediaPath(path);
  }

  async function openFolder() {
    setError(null);
    try {
      const selected = await open({ directory: true, multiple: false });
      if (typeof selected !== "string") return;
      const files = await invoke<string[]>("list_media_folder", { path: selected, recursive: false });
      if (files.length === 0) {
        setError("No supported media files found in that folder.");
        return;
      }
      await openMediaPath(files[0], { items: files, index: 0 });
      flashOsd(`Queued ${files.length} files`);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function openFile() {
    setError(null);
    try {
      const selected = await open({
        multiple: true,
        filters: [{
          name: "Media",
          extensions: MEDIA_EXTENSIONS,
        }],
      });
      if (!Array.isArray(selected) || selected.length === 0) return;
      await openMediaPath(selected[0], { items: selected, index: 0 });
    } catch (reason) {
      setError(String(reason));
    }
  }

  function showStreamDialog() {
    setError(null);
    setStreamError(null);
    setStreamDialogOpen(true);
  }

  async function submitStream(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (streamingRef.current) return;
    setStreamError(null);

    const link = streamUrl.trim();
    if (!isStreamUrl(link)) {
      setStreamError("Enter a full link, such as https://..., rtsp://... or rtmp://...");
      return;
    }

    streamingRef.current = true;
    setStreaming(true);
    try {
      if (await loadMedia(link)) {
        setStreamDialogOpen(false);
        setStreamUrl("");
      }
    } catch (reason) {
      setStreamError(String(reason));
    } finally {
      streamingRef.current = false;
      setStreaming(false);
    }
  }

  async function replayCurrentMedia() {
    if (!file) return;
    setError(null);
    const target = file;
    const isRemote = isStreamUrl(target);
    const fetchAccent = isRemote && themeRef.current === "adaptive";
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    beginMediaLoad();
    try {
      let opened = false;
      if (isRemote) {
        const result = await invoke<StreamOpenResult>("open_stream", {
          url: target,
          fetchAccent,
          bypassCache: endedError,
        });
        opened = result.opened;
        if (opened && loadRequestRef.current === requestId) {
          if (result.title) setMediaTitle(result.title);
          if (fetchAccent && result.resolved_page) applyPageAccent(target, result.accent);
        }
      } else {
        opened = await invoke<boolean>("open_media", { path: target });
      }
      if (!opened || loadRequestRef.current !== requestId) return;
      controlRevisionRef.current += 1;
      setHasVisual(isRemote || !AUDIO_EXTENSIONS_RE.test(target));
      setTracks([]);
      setActivePopover(null);
      setPosition(0);
      positionRef.current = 0;
      setDuration(0);
      durationRef.current = 0;
      setPaused(false);
      setEnded(false);
      endedRef.current = false;
      setEndedError(false);
      setArtworkCaptureVersion((version) => version + 1);
    } catch (reason) {
      if (loadRequestRef.current === requestId) {
        setError(String(reason));
        setEnded(true);
        endedRef.current = true;
        setEndedError(true);
      }
    } finally {
      endMediaLoad();
    }
  }

  async function changeSpeed(nextSpeed: number) {
    controlRevisionRef.current += 1;
    setSpeed(nextSpeed);
    setActivePopover(null);
    try {
      await invoke("set_speed", { speed: nextSpeed });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function selectAudioTrack(trackId: number) {
    controlRevisionRef.current += 1;
    setTracks((current) =>
      current.map((track) =>
        track.track_type === "audio" ? { ...track, selected: track.id === trackId } : track,
      ),
    );
    setActivePopover(null);
    try {
      await invoke("set_audio_track", { trackId });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function selectSubtitleTrack(trackId: number | null) {
    controlRevisionRef.current += 1;
    setTracks((current) =>
      current.map((track) =>
        track.track_type === "sub"
          ? { ...track, selected: trackId !== null && track.id === trackId }
          : track,
      ),
    );
    setActivePopover(null);
    try {
      await invoke("set_subtitle_track", { trackId });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function togglePlayOrReplay() {
    if (endedRef.current) {
      await replayCurrentMedia();
      return;
    }
    try {
      await invoke("toggle_playback");
    } catch (reason) {
      setError(String(reason));
    }
  }

  // Media keys send "play" or "pause" rather than a toggle, so repeating one must do nothing.
  async function setPlaying(play: boolean) {
    if (!fileRef.current) return;
    if (endedRef.current) {
      if (play) await replayCurrentMedia();
      return;
    }
    controlRevisionRef.current += 1;
    pausedRef.current = !play;
    setPaused(!play);
    try {
      await invoke("set_paused", { paused: !play });
    } catch (reason) {
      setError(String(reason));
    }
  }

  function toggleNightMode() {
    setNightMode(!nightMode);
    flashOsd(nightMode ? "Night mode off" : "Night mode on");
  }

  async function seekTo(seconds: number) {
    const maxDuration = durationRef.current;
    const bounded = Math.max(0, Math.min(seconds, maxDuration || seconds));
    controlRevisionRef.current += 1;
    positionRef.current = bounded;
    setPosition(bounded);
    setSeekCount((count) => count + 1);
    try {
      await invoke("seek", { seconds: bounded });
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function changeVolume(nextVolume: number) {
    const bounded = Math.max(0, Math.min(MAX_VOLUME, nextVolume));
    writeJson(VOLUME_KEY, bounded);
    const shouldUnmute = bounded > 0 && mutedRef.current;
    controlRevisionRef.current += 1;
    volumeRef.current = bounded;
    setVolume(bounded);
    if (shouldUnmute) {
      mutedRef.current = false;
      setMuted(false);
    }
    try {
      await invoke("set_volume", { volume: bounded });
      if (shouldUnmute) {
        await invoke("set_muted", { muted: false });
      }
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function toggleMute() {
    const nextMuted = !mutedRef.current;
    controlRevisionRef.current += 1;
    mutedRef.current = nextMuted;
    setMuted(nextMuted);
    try {
      await invoke("toggle_mute");
    } catch (reason) {
      controlRevisionRef.current += 1;
      mutedRef.current = !nextMuted;
      setMuted(!nextMuted);
      setError(String(reason));
    }
  }

  /** The first-run question is asked once. */
  function answerHelperPrompt() {
    setHelperAsked(true);
    writeJson(HELPER_ASKED_KEY, true);
  }

  async function installHelper() {
    helperInstallingRef.current = true;
    setHelperInstalling(true);
    setHelperError("");
    try {
      await invoke("install_helper");
      setHelperInstalled(true);
      answerHelperPrompt();
    } catch (reason) {
      setHelperError(String(reason));
    } finally {
      helperInstallingRef.current = false;
      setHelperInstalling(false);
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

  /** Unlike F, this never goes into fullscreen. */
  async function exitFullscreen() {
    try {
      if (appWindow) {
        if (await appWindow.isFullscreen()) await appWindow.setFullscreen(false);
      } else if (document.fullscreenElement) {
        await document.exitFullscreen();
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
  const showAudioBackdrop = Boolean(file && !ended && !hasVisual && !mediaLoading);

  const audioTracks = tracks.filter((track) => track.track_type === "audio");
  const subtitleTracks = tracks.filter((track) => track.track_type === "sub");
  const hasSelectableTracks = audioTracks.length > 0 || subtitleTracks.length > 0;
  const showDock = holdHud || hudVisible;
  // Full-page screens need the top bar above them, so it only floats over the video itself.
  const floatingTopbar = isFullscreen && Boolean(file) && !settingsOpen && !libraryOpen;
  const showHelperPrompt =
    helperPromptReady && helperInstalled === false && !helperAsked &&
    !file && !mediaLoading && !settingsOpen && !streamDialogOpen && !libraryOpen;
  helperPromptRef.current = showHelperPrompt;

  const continueItems = unfinished.slice(0, MAX_CONTINUE);
  const recentItems = recents
    .filter((item) => !continueItems.some(({ path }) => path === item.path))
    .slice(0, continueItems.length > 0 ? 3 : 6);

  const visibleSettingsSections = SETTINGS_SECTIONS.filter((section) =>
    section.label.toLowerCase().includes(settingsSearch.trim().toLowerCase()),
  );
  const title = !file
    ? "Choose a video or audio file"
    : isStreamUrl(file)
      ? mediaTitle ?? streamNames[file] ?? mediaInfo.title ?? urlLabel(file)
      : fileName(file);

  return (
    <main
      className={`app-shell ${miniMode ? "mini" : ""} ${floatingTopbar ? "fullscreen" : ""} ${showDock ? "" : "controls-hidden"}`}
      onPointerMove={revealHudOnMove}
      onPointerDown={revealHud}
      onMouseDown={(event) => {
        // A clicked button would keep the focus, and Space would press it again instead of pausing.
        if (event.target instanceof Element && event.target.closest(".topbar button, .control-dock button")) {
          event.preventDefault();
        }
      }}
    >
      <header className="topbar">
        <div className="brand-group" data-tauri-drag-region>
          <img className="brand-mark" src="/favicon.svg" alt="" draggable={false} />
          <span className="brand-name">TM Player</span>
        </div>
        <button className={`nav-tab ${libraryOpen ? "active" : ""}`} onClick={toggleLibrary}>
          <span className="library-glyph">▤</span>
          Library
        </button>
        <button className="nav-tab" onClick={showStreamDialog}>
          <span className="stream-glyph" aria-hidden="true">▶</span>
          Network stream
        </button>
        <div className="breadcrumb" data-tauri-drag-region>
          <strong>{file ? title : "No media selected"}</strong>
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
          <button
            className="window-button"
            onClick={() => { if (appWindow) void appWindow.minimize().catch((reason: unknown) => setError(String(reason))); }}
            title="Minimize"
          >
            <Icon name="minimize" size={13} />
          </button>
          <button
            className="window-button"
            onClick={() => { if (appWindow) void appWindow.toggleMaximize().catch((reason: unknown) => setError(String(reason))); }}
            title={isMaximized ? "Restore Down" : "Maximize"}
            aria-label={isMaximized ? "Restore Down" : "Maximize"}
          >
            <Icon name={isMaximized ? "restore" : "maximize"} size={12} />
          </button>
          <button
            className="window-button close-button"
            onClick={() => { if (appWindow) void appWindow.close().catch((reason: unknown) => setError(String(reason))); }}
            title="Close"
          >
            <Icon name="close" size={13} />
          </button>
        </div>
      </header>

      <section
        className={`player-stage ${showDock ? "hud-active" : "hud-hidden"}`}
        onWheel={(event) => {
          if (settingsOpen || streamDialogOpen) return;
          if (event.target instanceof Element && event.target.closest(".dock-popover")) return;
          if (Math.abs(event.deltaY) < 1) return;
          revealHud();
          const next = Math.max(0, Math.min(MAX_VOLUME, volumeRef.current + (event.deltaY < 0 ? 5 : -5)));
          void changeVolume(next);
          flashOsd(`Volume ${Math.round(next)}%`);
        }}
      >
        {showAudioBackdrop && (
          <div className="audio-backdrop" aria-hidden="true" />
        )}
        {showAudioBackdrop && file && (
          <div className="audio-card">
            <RadialSpectrum path={file} position={position} playing={!paused} speed={speed} artwork={artwork} red={theme === "redblack"} />
            <div className="audio-meta">
              <strong>{mediaInfo.title || title}</strong>
              {mediaInfo.artist && <span>{mediaInfo.artist}</span>}
              {mediaInfo.album && <small>{mediaInfo.album}</small>}
              {showLyrics && lyrics.length > 0 && (() => {
                let current = -1;
                for (let i = 0; i < lyrics.length && lyrics[i].time <= position; i += 1) current = i;
                const from = Math.max(0, current - 1);
                return (
                  <div className="lyrics" aria-live="off">
                    {lyrics.slice(from, from + 5).map((line, offset) => (
                      <p key={from + offset} className={from + offset === current ? "current" : ""}>{line.text || "♪"}</p>
                    ))}
                  </div>
                );
              })()}
            </div>
          </div>
        )}
        {file && !ended && !mediaLoading && (
          <div
            className="stage-hit-area"
            onClick={() => {
              if (settingsOpen || streamDialogOpen || activePopoverRef.current) return;
              window.clearTimeout(stageClickTimerRef.current);
              stageClickTimerRef.current = window.setTimeout(() => {
                void togglePlayOrReplay();
              }, 220);
            }}
            onDoubleClick={() => {
              if (settingsOpen || streamDialogOpen) return;
              window.clearTimeout(stageClickTimerRef.current);
              void toggleFullscreen();
            }}
            aria-hidden="true"
          />
        )}
        {!file && !mediaLoading && (
          <div className={`welcome ${continueItems.length > 0 ? "has-continue" : ""}`}>
            <div className="welcome-orbs" aria-hidden="true"><span /><span /><span /></div>
            <img className="welcome-mark" src="/favicon.svg" alt="" draggable={false} />
            <p className="eyebrow">YOUR MEDIA, YOUR WAY</p>
            <h1>Ready when you are.</h1>
            <p className="welcome-subtitle">Open files or a whole folder, drop them in, or play a network stream.</p>
            <div className="welcome-actions">
              <button className="open-button" onClick={openFile}>
                <Icon name="plus" size={16} />
                Open media
              </button>
              <button className="welcome-secondary-button" onClick={() => void openFolder()}>
                <Icon name="folder" size={15} />
                Open folder
              </button>
              <button className="welcome-secondary-button" onClick={showStreamDialog}>
                <Icon name="video" size={15} />
                Network stream
              </button>
            </div>
            {continueItems.length > 0 && (
              <div className="recents">
                <div className="recents-heading">
                  <span><Icon name="play" size={12} /> Continue watching</span>
                </div>
                <div className="recents-grid">
                  {continueItems.map(({ path, position: stoppedAt, duration: length }) => (
                    <div key={path} className="continue-card">
                      <button className="recent-card" onClick={() => void openMediaPath(path)} title={path}>
                        <span className="recent-icon"><Icon name="play" size={15} /></span>
                        <span className="recent-text">
                          <strong>{displayName(path, streamNames)}</strong>
                          <small>{length ? `${formatTime(length - stoppedAt)} left` : `Stopped at ${formatTime(stoppedAt)}`}</small>
                        </span>
                        {length && (
                          <span className="continue-bar" aria-hidden="true">
                            <i style={{ width: `${(stoppedAt / length) * 100}%` }} />
                          </span>
                        )}
                      </button>
                      <button
                        className="queue-remove"
                        onClick={() => forgetUnfinished(path)}
                        title="Remove from Continue watching"
                        aria-label={`Remove ${displayName(path, streamNames)} from Continue watching`}
                      >
                        <Icon name="close" size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {recentItems.length > 0 && (
              <div className={`recents ${continueItems.length > 0 ? "after-continue" : ""}`}>
                <div className="recents-heading">
                  <span><Icon name="clock" size={12} /> Recently played</span>
                  <button onClick={clearRecents}>Clear</button>
                </div>
                <div className="recents-grid">
                  {recentItems.map((item) => (
                    <button
                      key={item.path}
                      className="recent-card"
                      onClick={() => void openMediaPath(item.path)}
                      title={item.path}
                    >
                      <span className="recent-icon">
                        <Icon name={isAudioPath(item.path) ? "music" : "video"} size={15} />
                      </span>
                      <span className="recent-text">
                        <strong>{displayName(item.path, streamNames)}</strong>
                        <small>{isStreamUrl(item.path) ? "STREAM" : fileName(item.path).split(".").pop()?.toUpperCase()}</small>
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <p className="welcome-hint">TM Player v{appVersion} · Press <kbd>?</kbd> for keyboard shortcuts</p>
          </div>
        )}
        {file && ended && !mediaLoading && (
          <div className="welcome media-ended">
            <img className="welcome-mark" src="/favicon.svg" alt="" draggable={false} />
            <p className="eyebrow">{endedError ? "PLAYBACK ERROR" : "PLAYBACK FINISHED"}</p>
            <h1>{endedError ? "Couldn't play this media." : "Finished playing."}</h1>
            <p className="welcome-subtitle welcome-media-title">{title}</p>
            <div className="welcome-actions">
              <button className="open-button" onClick={() => void replayCurrentMedia()}>
                <Icon name="play" size={15} />
                Replay
              </button>
              <button className="welcome-secondary-button" onClick={openFile}>
                <Icon name="plus" size={15} />
                Open media
              </button>
            </div>
          </div>
        )}
        {mediaLoading && (
          <div className="media-loading" role="status">
            <span className="media-loading-spinner" aria-hidden="true" />
            <span>{helperDownloading ? HELPER_MESSAGE : "Opening media…"}</span>
          </div>
        )}
        {miniMode && (
          <div className="mini-bar" data-tauri-drag-region>
            <span data-tauri-drag-region>{title}</span>
            <button className="icon-button" onClick={() => void toggleMiniMode()} title="Exit mini player" aria-label="Exit mini player">
              <Icon name="restore" size={13} />
            </button>
          </div>
        )}
        {error && <div className="error-toast" role="alert">{error}</div>}
        {(updateStatus === "available" || updateStatus === "downloading") && !updateBannerDismissed && (
          <div className="update-banner" role="status">
            <strong>
              {updateStatus === "downloading" ? `Downloading update… ${Math.round(updateProgress)}%` : `TM Player ${updateVersion} is available`}
            </strong>
            {updateStatus === "downloading" ? (
              <span className="update-bar"><i style={{ width: `${updateProgress}%` }} /></span>
            ) : (
              <>
                <button className="update-install" onClick={() => void installUpdate()}>Update &amp; restart</button>
                <button className="update-later" onClick={() => setUpdateBannerDismissed(true)}>Later</button>
              </>
            )}
          </div>
        )}
        {osd && file && (
          <div key={osd.key} className="osd" role="status" aria-live="polite">{osd.text}</div>
        )}
        {file && !ended && (
          <div className={`now-playing ${showDock ? "visible" : ""}`} aria-hidden="true">
            <Icon name={hasVisual ? "video" : "music"} size={13} />
            <span>{mediaInfo.title ? `${mediaInfo.artist ? `${mediaInfo.artist} — ` : ""}${mediaInfo.title}` : title}</span>
            {queue.length > 1 && <small>{queueIndex + 1} / {queue.length}</small>}
          </div>
        )}
        {sidePanel && (
          <aside className="queue-panel side-panel" aria-label="Player panel">
            <div className="queue-header">
              <strong>{sidePanel === "video" ? "Video" : sidePanel === "subs" ? "Subtitle style" : "Chapters"}</strong>
              <div className="queue-header-actions">
                {sidePanel === "video" && (
                  <button className="about-secondary-button" onClick={() => setVideoAdjust(DEFAULT_VIDEO)}>Reset</button>
                )}
                {sidePanel === "subs" && (
                  <button className="about-secondary-button" onClick={() => setSubStyle(DEFAULT_SUBS)}>Reset</button>
                )}
                <button className="icon-button" onClick={() => setSidePanel(null)} title="Close" aria-label="Close panel">
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>
            <div className="side-panel-body">
              {sidePanel === "video" && (
                <>
                  {(["brightness", "contrast", "saturation", "gamma"] as const).map((key) => (
                    <label key={key} className="slider-row">
                      <span>{key[0].toUpperCase() + key.slice(1)}</span>
                      <input
                        type="range"
                        min="-100"
                        max="100"
                        value={videoAdjust[key]}
                        onChange={(event) => {
                          const value = Number(event.currentTarget.value);
                          setVideoAdjust((current) => ({ ...current, [key]: value }));
                        }}
                      />
                      <output>{videoAdjust[key]}</output>
                    </label>
                  ))}
                  <label className="slider-row">
                    <span>Zoom</span>
                    <input
                      type="range"
                      min="-1"
                      max="2"
                      step="0.05"
                      value={videoAdjust.zoom}
                      onChange={(event) => {
                        const value = Number(event.currentTarget.value);
                        setVideoAdjust((current) => ({ ...current, zoom: value }));
                      }}
                    />
                    <output>{videoAdjust.zoom.toFixed(2)}</output>
                  </label>
                  <div className="panel-label">Aspect ratio</div>
                  <div className="chip-row flush">
                    {ASPECTS.map((aspect) => (
                      <button
                        key={aspect}
                        className={`eq-preset ${videoAdjust.aspect === aspect ? "selected" : ""}`}
                        onClick={() => setVideoAdjust((current) => ({ ...current, aspect }))}
                      >
                        {aspect === "auto" ? "Auto" : aspect}
                      </button>
                    ))}
                  </div>
                  <div className="panel-label">Rotate</div>
                  <div className="chip-row flush">
                    {[0, 90, 180, 270].map((rotate) => (
                      <button
                        key={rotate}
                        className={`eq-preset ${videoAdjust.rotate === rotate ? "selected" : ""}`}
                        onClick={() => setVideoAdjust((current) => ({ ...current, rotate }))}
                      >
                        {rotate}°
                      </button>
                    ))}
                  </div>
                </>
              )}
              {sidePanel === "subs" && (
                <>
                  <label className="slider-row">
                    <span>Size</span>
                    <input
                      type="range"
                      min="0.5"
                      max="2.5"
                      step="0.05"
                      value={subStyle.scale}
                      onChange={(event) => {
                        const value = Number(event.currentTarget.value);
                        setSubStyle((current) => ({ ...current, scale: value }));
                      }}
                    />
                    <output>{subStyle.scale.toFixed(2)}×</output>
                  </label>
                  <label className="slider-row">
                    <span>Position</span>
                    <input
                      type="range"
                      min="40"
                      max="100"
                      value={subStyle.pos}
                      onChange={(event) => {
                        const value = Number(event.currentTarget.value);
                        setSubStyle((current) => ({ ...current, pos: value }));
                      }}
                    />
                    <output>{subStyle.pos}</output>
                  </label>
                  <div className="panel-label">Color</div>
                  <div className="chip-row flush">
                    {SUB_COLORS.map((color) => (
                      <button
                        key={color}
                        className={`color-dot ${subStyle.color === color ? "selected" : ""}`}
                        style={{ background: color }}
                        aria-label={`Subtitle color ${color}`}
                        onClick={() => setSubStyle((current) => ({ ...current, color }))}
                      />
                    ))}
                  </div>
                  <p className="panel-note">Applies to text subtitles such as SRT. Styled ASS subtitles keep their own look.</p>
                </>
              )}
              {sidePanel === "chapters" && (
                <ol className="queue-list flush">
                  {chapters.map((chapter, index) => {
                    const next = chapters[index + 1]?.time ?? Infinity;
                    const current = position >= chapter.time && position < next;
                    return (
                      <li key={`${chapter.time}-${index}`} className={current ? "current" : ""}>
                        <button className="queue-item" onClick={() => void seekTo(chapter.time)}>
                          <span className="queue-index">{index + 1}</span>
                          <span className="queue-name">{chapter.title}</span>
                          <small className="chapter-time">{formatTime(chapter.time)}</small>
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </aside>
        )}
        {queueOpen && (
          <aside className="queue-panel" aria-label="Play queue">
            <div className="queue-header">
              <strong>Up next</strong>
              <span className="queue-count">{queue.length}</span>
              <div className="queue-header-actions">
                <button
                  className={`icon-button ${shuffle ? "selected" : ""}`}
                  onClick={toggleShuffle}
                  title="Shuffle (S)"
                  aria-pressed={shuffle}
                >
                  <Icon name="shuffle" size={14} />
                </button>
                <button
                  className={`icon-button ${repeat !== "off" ? "selected" : ""}`}
                  onClick={cycleRepeat}
                  title={`Repeat: ${repeat} (R)`}
                >
                  <Icon name={repeat === "one" ? "repeat-one" : "repeat"} size={14} />
                </button>
                <button
                  className={`icon-button ${playlistsView ? "selected" : ""}`}
                  onClick={() => setPlaylistsView((view) => !view)}
                  title="Saved playlists"
                  aria-pressed={playlistsView}
                >
                  <Icon name="bookmark" size={14} />
                </button>
                <button className="icon-button" onClick={() => void openFolder()} title="Open folder as playlist">
                  <Icon name="folder" size={14} />
                </button>
                <button className="icon-button" onClick={() => void addToQueue()} title="Add files">
                  <Icon name="plus" size={14} />
                </button>
                <button className="icon-button" onClick={clearUpcoming} title="Clear upcoming" disabled={queue.length < 2}>
                  <Icon name="trash" size={14} />
                </button>
                <button className="icon-button" onClick={() => setQueueOpen(false)} title="Close (Q)">
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>
            {playlistsView && (
              <div className="playlists-view">
                <form
                  className="playlist-save"
                  onSubmit={(event) => {
                    event.preventDefault();
                    savePlaylist();
                  }}
                >
                  <input
                    value={playlistName}
                    onChange={(event) => setPlaylistName(event.currentTarget.value)}
                    placeholder="Name this queue…"
                    aria-label="Playlist name"
                  />
                  <button className="open-button" type="submit" disabled={!playlistName.trim() || queue.length === 0}>Save</button>
                </form>
                {playlists.length === 0 && <p className="queue-empty">No saved playlists yet. Build a queue, name it and save it.</p>}
                <ul className="playlist-list">
                  {playlists.map((playlist) => (
                    <li key={playlist.name}>
                      <button className="queue-item" onClick={() => void loadPlaylist(playlist)}>
                        <span className="queue-name">{playlist.name}</span>
                        <small className="chapter-time">{playlist.items.length} files</small>
                      </button>
                      <button className="queue-remove" style={{ opacity: 1 }} onClick={() => deletePlaylist(playlist.name)} aria-label={`Delete ${playlist.name}`}>
                        <Icon name="trash" size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <ol className="queue-list" hidden={playlistsView}>
              {queue.length === 0 && <li className="queue-empty">Nothing queued. Open or drop several files to build a playlist.</li>}
              {queue.map((item, index) => (
                <li key={`${item}-${index}`} className={index === queueIndex ? "current" : ""}>
                  <button
                    className="queue-item"
                    onClick={() => void openMediaPath(item, { items: queue, index })}
                    title={item}
                  >
                    <span className="queue-index">
                      {index === queueIndex && !paused ? (
                        <span className="eq" aria-hidden="true"><i /><i /><i /></span>
                      ) : (
                        index + 1
                      )}
                    </span>
                    <span className="queue-name">{displayName(item, streamNames)}</span>
                  </button>
                  {index !== queueIndex && (
                    <button className="queue-remove" onClick={() => removeFromQueue(index)} aria-label="Remove from queue">
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </li>
              ))}
            </ol>
          </aside>
        )}
        {draggingFiles && (
          <div className="drop-overlay" role="status">
            <strong>Drop media to play</strong>
            <span>Video and audio files are supported.</span>
          </div>
        )}
        {streamDialogOpen && (
          <div
            className="stream-dialog-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget && !streaming) setStreamDialogOpen(false);
            }}
          >
            <form
              ref={streamDialogRef}
              className="stream-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="stream-dialog-title"
              onSubmit={(event) => void submitStream(event)}
            >
              <div className="panel-heading">
                <strong id="stream-dialog-title">Network stream</strong>
                <button
                  type="button"
                  onClick={() => setStreamDialogOpen(false)}
                  aria-label="Close network stream dialog"
                  disabled={streaming}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <label htmlFor="stream-url">Link</label>
              <input
                id="stream-url"
                type="text"
                inputMode="url"
                spellCheck={false}
                autoComplete="url"
                autoFocus
                required
                disabled={streaming}
                placeholder="https://...  or  rtsp://..."
                value={streamUrl}
                onChange={(event) => setStreamUrl(event.currentTarget.value)}
              />
              <p className="stream-help" role="status">
                {helperDownloading
                  ? HELPER_MESSAGE
                  : "Video and audio links, internet radio, live streams, playlists (.m3u, .pls), RTSP, RTMP, and pages from YouTube and other video sites."}
              </p>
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
                  {streaming ? "Opening..." : "Play stream"}
                </button>
              </div>
            </form>
          </div>
        )}

        {showHelperPrompt && (
          <div className="stream-dialog-overlay">
            <div className="stream-dialog" role="dialog" aria-modal="true" aria-labelledby="helper-prompt-title">
              <div className="panel-heading">
                <strong id="helper-prompt-title">Add YouTube support?</strong>
              </div>
              <p className="stream-help" role="status">
                {helperInstalling
                  ? HELPER_MESSAGE
                  : "To play YouTube and other video web pages, TM Player needs yt-dlp, a free add-on of about 19 MB. Your own files and direct links work without it. You can also add it later in Settings → YouTube support."}
              </p>
              {helperError && <p className="stream-error" role="alert">{helperError}</p>}
              <div className="stream-actions">
                <button className="stream-cancel" type="button" onClick={answerHelperPrompt} disabled={helperInstalling}>
                  Not now
                </button>
                <button className="open-button stream-submit" type="button" onClick={() => void installHelper()} disabled={helperInstalling}>
                  {helperInstalling ? "Installing…" : "Install"}
                </button>
              </div>
            </div>
          </div>
        )}

        {libraryOpen && (
          <section className="library-screen" aria-label="Media library">
            <header className="library-header">
              <strong>Library</strong>
              <label className="library-search">
                <Icon name="search" size={13} />
                <input
                  type="search"
                  placeholder="Search your media"
                  value={libraryQuery}
                  onChange={(event) => {
                    setLibraryQuery(event.currentTarget.value);
                    setLibraryLimit(120);
                  }}
                  aria-label="Search library"
                />
              </label>
              <div className="chip-row flush">
                {(["all", "video", "music"] as const).map((kind) => (
                  <button
                    key={kind}
                    className={`eq-preset ${libraryFilter === kind ? "selected" : ""}`}
                    onClick={() => {
                      setLibraryFilter(kind);
                      setLibraryLimit(120);
                    }}
                  >
                    {kind === "all" ? "All" : kind === "video" ? "Videos" : "Music"}
                  </button>
                ))}
              </div>
              <button className="about-secondary-button" onClick={() => void addLibraryFolder()}>Add folder</button>
              <button className="about-secondary-button" onClick={() => void scanLibrary()} disabled={libraryScanning}>
                {libraryScanning ? "Scanning…" : "Rescan"}
              </button>
              <button className="icon-button" onClick={() => setLibraryOpen(false)} aria-label="Close library">
                <Icon name="close" size={14} />
              </button>
            </header>
            {(() => {
              const query = libraryQuery.trim().toLowerCase();
              const filtered = libraryItems.filter(
                (item) =>
                  (libraryFilter === "all" || (libraryFilter === "music") === isAudioPath(item)) &&
                  (!query || item.toLowerCase().includes(query)),
              );
              return (
                <div className="library-body">
                  {libraryFolders.length > 0 && (
                    <div className="library-folders">
                      {libraryFolders.map((folder) => (
                        <span key={folder} className="library-folder" title={folder}>
                          {fileName(folder) || folder}
                          <button onClick={() => removeLibraryFolder(folder)} aria-label={`Remove ${folder}`}>×</button>
                        </span>
                      ))}
                    </div>
                  )}
                  {libraryFolders.length === 0 ? (
                    <div className="library-empty">
                      <Icon name="folder" size={30} />
                      <p>Add the folders where you keep your videos and music.</p>
                      <button className="open-button" onClick={() => void addLibraryFolder()}>
                        <Icon name="plus" size={15} /> Add folder
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="library-actions">
                        <span>{filtered.length} items</span>
                        <button
                          className="about-secondary-button"
                          disabled={filtered.length === 0}
                          onClick={() => {
                            setLibraryOpen(false);
                            void openMediaPath(filtered[0], { items: filtered, index: 0 });
                          }}
                        >
                          Play all
                        </button>
                        <button
                          className="about-secondary-button"
                          disabled={filtered.length === 0}
                          onClick={() => {
                            const mixed = [...filtered].sort(() => Math.random() - 0.5);
                            setLibraryOpen(false);
                            void openMediaPath(mixed[0], { items: mixed, index: 0 });
                          }}
                        >
                          Shuffle
                        </button>
                      </div>
                      <div className="library-grid">
                        {filtered.slice(0, libraryLimit).map((item) => (
                          <button
                            key={item}
                            className="library-card"
                            title={item}
                            onClick={() => {
                              setLibraryOpen(false);
                              void openMediaPath(item, { items: filtered, index: filtered.indexOf(item) });
                            }}
                          >
                            <span className="library-thumb">
                              <Icon name={isAudioPath(item) ? "music" : "video"} size={22} />
                            </span>
                            <strong>{fileStem(item)}</strong>
                            <small>{fileName(item).split(".").pop()?.toUpperCase()}</small>
                          </button>
                        ))}
                      </div>
                      {filtered.length > libraryLimit && (
                        <button className="about-secondary-button library-more" onClick={() => setLibraryLimit((limit) => limit + 240)}>
                          Show more ({filtered.length - libraryLimit} left)
                        </button>
                      )}
                      {filtered.length === 0 && !libraryScanning && <p className="queue-empty">Nothing matches.</p>}
                    </>
                  )}
                </div>
              );
            })()}
          </section>
        )}

        {settingsOpen && (
          <section ref={settingsDialogRef} className="settings-screen" role="dialog" aria-modal="true" aria-label="Settings">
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
                    placeholder="Search"
                    value={settingsSearch}
                    onChange={(event) => {
                      const query = event.currentTarget.value;
                      setSettingsSearch(query);
                      const matches = SETTINGS_SECTIONS.filter((section) =>
                        section.label.toLowerCase().includes(query.trim().toLowerCase()),
                      );
                      if (matches.length > 0 && !matches.some((section) => section.id === settingsSection)) {
                        setSettingsSection(matches[0].id);
                      }
                    }}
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

                {settingsSection === "audio" && (
                  <section aria-labelledby="audio-heading">
                    <h2 id="audio-heading">Audio &amp; equalizer</h2>
                    <p className="settings-description">Choose where the sound goes and shape it. Changes apply instantly.</p>
                    <div className="audio-cards">
                      <label className="output-box">
                        <strong>Sound output</strong>
                        <select value={audioDevice} onChange={(event) => setAudioDevice(event.currentTarget.value)}>
                          {audioDevices.map((device) => (
                            <option key={device.name} value={device.name}>
                              {device.name === "auto" ? "System default" : device.description}
                            </option>
                          ))}
                          {!audioDevices.some((device) => device.name === audioDevice) && (
                            <option value={audioDevice}>
                              {audioDevice === "auto" ? "System default" : "Not connected (using the default)"}
                            </option>
                          )}
                        </select>
                      </label>
                      <div className="about-diagnostic-row night-mode-row">
                        <div>
                          <strong>Night mode</strong>
                          <p>Turns loud parts down and quiet parts up, so dialogue stays clear at low volume.</p>
                        </div>
                        <button className="about-secondary-button" aria-pressed={nightMode} onClick={toggleNightMode}>
                          {nightMode ? "Turn off" : "Turn on"}
                        </button>
                      </div>
                    </div>
                    <div className="eq-presets" role="group" aria-label="Equalizer presets">
                      {EQ_PRESETS.map((preset) => (
                        <button
                          key={preset.name}
                          className={`eq-preset ${preset.gains.every((gain, i) => gain === eqGains[i]) ? "selected" : ""}`}
                          onClick={() => setEqGains(preset.gains)}
                        >
                          {preset.name}
                        </button>
                      ))}
                    </div>
                    <div className="eq-bands">
                      {EQ_BANDS.map((label, index) => (
                        <label key={label} className="eq-band">
                          <span className="eq-gain">{eqGains[index] > 0 ? "+" : ""}{eqGains[index]}</span>
                          <input
                            type="range"
                            min="-12"
                            max="12"
                            step="1"
                            value={eqGains[index]}
                            aria-label={`${label} Hz`}
                            onChange={(event) => {
                              const value = Number(event.currentTarget.value);
                              setEqGains((current) => current.map((gain, i) => (i === index ? value : gain)));
                            }}
                          />
                          <span className="eq-label">{label}</span>
                        </label>
                      ))}
                    </div>
                  </section>
                )}

                {settingsSection === "remote" && (
                  <section aria-labelledby="remote-heading">
                    <h2 id="remote-heading">Phone remote</h2>
                    <p className="settings-description">
                      Control playback from a phone or tablet on the same Wi-Fi. It is off by default, needs a PIN, and stops when you quit TM Player.
                    </p>
                    <div className="about-diagnostic-row">
                      <div>
                        <strong>{remote ? "Remote is on" : "Remote is off"}</strong>
                        <p>
                          {remote
                            ? "Open the address below on your phone. Windows may ask to allow TM Player through the firewall; allow it for private networks only."
                            : "Turn it on to get an address and PIN."}
                        </p>
                      </div>
                      <button className="about-secondary-button" onClick={() => void toggleRemote()}>
                        {remote ? "Turn off" : "Turn on"}
                      </button>
                    </div>
                    {remote && (
                      <div className="remote-box">
                        <span>Address</span>
                        <code>{remote.url}?pin={remote.pin}</code>
                        <span>PIN</span>
                        <code className="remote-pin">{remote.pin}</code>
                        <button
                          className="about-secondary-button"
                          onClick={() => void navigator.clipboard.writeText(`${remote.url}?pin=${remote.pin}`).then(() => flashOsd("Link copied"))}
                        >
                          Copy link
                        </button>
                      </div>
                    )}
                    {remoteError && <p className="stream-error" role="alert">{remoteError}</p>}
                    <p className="panel-note">Anyone on your network who has the link and PIN can control playback. Don't enable this on public Wi-Fi.</p>
                  </section>
                )}

                {settingsSection === "shortcuts" && (
                  <section aria-labelledby="shortcuts-heading">
                    <h2 id="shortcuts-heading">Keyboard shortcuts</h2>
                    <p className="settings-description">Control playback without leaving the player.</p>
                    <div className="settings-detail-list shortcut-list">
                      <div className="settings-detail-row"><span>Play / pause</span><kbd>Space</kbd></div>
                      <div className="settings-detail-row"><span>Seek 10 seconds</span><kbd>← / →</kbd></div>
                      <div className="settings-detail-row"><span>Previous / next chapter</span><kbd>Shift + ← / →</kbd></div>
                      <div className="settings-detail-row"><span>Volume (up to 200%)</span><kbd>↑ / ↓</kbd></div>
                      <div className="settings-detail-row"><span>Mute / fullscreen</span><kbd>M / F</kbd></div>
                      <div className="settings-detail-row"><span>Close a menu, or leave fullscreen</span><kbd>Esc</kbd></div>
                      <div className="settings-detail-row"><span>Next / previous</span><kbd>N / P</kbd></div>
                      <div className="settings-detail-row"><span>Speed down / up</span><kbd>[ / ]</kbd></div>
                      <div className="settings-detail-row"><span>Jump to 0–90%</span><kbd>0 – 9</kbd></div>
                      <div className="settings-detail-row"><span>Queue panel</span><kbd>Q</kbd></div>
                      <div className="settings-detail-row"><span>Shuffle / repeat</span><kbd>S / R</kbd></div>
                      <div className="settings-detail-row"><span>A-B loop (set A, set B, clear)</span><kbd>L</kbd></div>
                      <div className="settings-detail-row"><span>Screenshot</span><kbd>C</kbd></div>
                      <div className="settings-detail-row"><span>Subtitle delay −/+ 0.1s</span><kbd>Z / X</kbd></div>
                      <div className="settings-detail-row"><span>Audio delay −/+ 0.1s</span><kbd>J / K</kbd></div>
                      <div className="settings-detail-row"><span>Previous / next frame</span><kbd>, / .</kbd></div>
                      <div className="settings-detail-row"><span>Play, pause, previous, next</span><kbd>Media keys</kbd></div>
                      <div className="settings-detail-row"><span>This list</span><kbd>?</kbd></div>
                    </div>
                  </section>
                )}

                {settingsSection === "youtube" && (
                  <section aria-labelledby="youtube-heading">
                    <h2 id="youtube-heading">YouTube support</h2>
                    <p className="settings-description">
                      Plays YouTube and other video web pages, using the free add-on yt-dlp. Your own files and direct links work without it.
                    </p>
                    <div className="about-diagnostic-row night-mode-row">
                      <div>
                        <strong>{helperInstalled ? "Installed" : "Not installed"}</strong>
                        <p role="status">
                          {helperInstalling || helperDownloading
                            ? HELPER_MESSAGE
                            : helperInstalled
                              ? "Web page links are ready to play. It updates itself when a page stops working."
                              : "A one-time download of about 19 MB."}
                        </p>
                      </div>
                      {!helperInstalled && (
                        <button className="about-secondary-button" onClick={() => void installHelper()} disabled={helperInstalling}>
                          {helperInstalling ? "Installing…" : "Install"}
                        </button>
                      )}
                    </div>
                    {helperError && <p className="stream-error" role="alert">{helperError}</p>}
                  </section>
                )}

                {settingsSection === "updates" && (
                  <section aria-labelledby="updates-heading">
                    <h2 id="updates-heading">Updates</h2>
                    <p className="settings-description">
                      TM Player checks GitHub for new versions on startup and every few hours. Updates are signed and verified.
                    </p>
                    <div className="about-diagnostic-row">
                      <div>
                        <strong>Current version {appVersion}</strong>
                        <p>
                          {updateStatus === "checking" && "Checking for updates…"}
                          {updateStatus === "available" && `Version ${updateVersion} is available.`}
                          {updateStatus === "downloading" && `Downloading… ${Math.round(updateProgress)}%`}
                          {updateStatus === "ready" && "Update installed. Restarting…"}
                          {(updateStatus === "uptodate" || updateStatus === "error") && updateMessage}
                          {updateStatus === "idle" && "Not checked yet."}
                        </p>
                      </div>
                      {updateStatus === "available" ? (
                        <button className="about-secondary-button" onClick={() => void installUpdate()}>Update &amp; restart</button>
                      ) : (
                        <button
                          className="about-secondary-button"
                          disabled={updateStatus === "checking" || updateStatus === "downloading"}
                          onClick={() => void checkForUpdates(false)}
                        >
                          Check for updates
                        </button>
                      )}
                    </div>
                    {updateStatus === "available" && updateNotes && <pre className="update-notes">{updateNotes}</pre>}
                  </section>
                )}

                {settingsSection === "about" && (
                  <section className="about-page" aria-labelledby="about-heading">
                    <h2 id="about-heading">About</h2>
                    <div className="about-product">
                      <img className="about-logo" src="/favicon.svg" alt="" draggable={false} />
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

        <section
          ref={dockRef}
          className={`control-dock ${showDock ? "hud-visible" : ""}`}
          aria-label="Playback controls"
          onPointerEnter={() => setDockHovered(true)}
          onPointerLeave={() => setDockHovered(false)}
        >
          {activePopover === "speed" && (
            <div className="dock-popover speed-popover" role="menu" aria-label="Playback speed">
              <div className="dock-popover-title">Playback speed</div>
              {SPEED_OPTIONS.map((option) => (
                <button
                  key={option}
                  className={`dock-popover-item ${Math.abs(speed - option) < 0.01 ? "selected" : ""}`}
                  role="menuitemradio"
                  aria-checked={Math.abs(speed - option) < 0.01}
                  onClick={() => void changeSpeed(option)}
                >
                  <span>{formatSpeed(option)}</span>
                  {option === 1 && <small>Normal</small>}
                </button>
              ))}
            </div>
          )}

          {activePopover === "tracks" && (
            <div className="dock-popover tracks-popover" role="menu" aria-label="Audio and subtitle tracks">
              <button className="dock-popover-item" onClick={() => void loadSubtitleFile()}>
                <span>Load subtitle file…</span>
              </button>
              {audioTracks.length > 0 && (
                <>
                  <div className="dock-popover-title">Audio</div>
                  {audioTracks.map((track) => (
                    <button
                      key={`audio-${track.id}`}
                      className={`dock-popover-item ${track.selected ? "selected" : ""}`}
                      role="menuitemradio"
                      aria-checked={track.selected}
                      onClick={() => void selectAudioTrack(track.id)}
                    >
                      <span>{formatTrackLabel(track)}</span>
                    </button>
                  ))}
                  <DelayRow what="Sound" value={audioDelay} onChange={(next) => void changeAudioDelay(next)} />
                </>
              )}
              {subtitleTracks.length > 0 && (
                <>
                  <div className="dock-popover-title">Subtitles</div>
                  <button
                    className={`dock-popover-item ${!subtitleTracks.some((track) => track.selected) ? "selected" : ""}`}
                    role="menuitemradio"
                    aria-checked={!subtitleTracks.some((track) => track.selected)}
                    onClick={() => void selectSubtitleTrack(null)}
                  >
                    <span>Off</span>
                  </button>
                  {subtitleTracks.map((track) => (
                    <button
                      key={`sub-${track.id}`}
                      className={`dock-popover-item ${track.selected ? "selected" : ""}`}
                      role="menuitemradio"
                      aria-checked={track.selected}
                      onClick={() => void selectSubtitleTrack(track.id)}
                    >
                      <span>{formatTrackLabel(track)}</span>
                    </button>
                  ))}
                  <DelayRow what="Subtitles" value={subDelay} onChange={(next) => void changeSubDelay(next)} />
                </>
              )}
            </div>
          )}
          {activePopover === "tools" && (
            <div className="dock-popover tools-popover" role="menu" aria-label="Player tools">
              <div className="dock-popover-title">Tools</div>
              <button className="dock-popover-item" onClick={() => void cycleAbLoop()}>
                <span>A-B loop</span>
                <small>
                  {abLoop.a === null ? "Set A (L)" : abLoop.b === null ? "Set B (L)" : "Clear (L)"}
                </small>
              </button>
              <button className="dock-popover-item" onClick={() => void toggleAlwaysOnTop()}>
                <span>Always on top</span>
                <small>{alwaysOnTop ? "On" : "Off"}</small>
              </button>
              <button className="dock-popover-item" onClick={() => void toggleMiniMode()}>
                <span>Mini player</span>
                <small>{miniMode ? "On" : "Off"}</small>
              </button>
              <button className="dock-popover-item" onClick={toggleNightMode}>
                <span>Night mode</span>
                <small>{nightMode ? "On" : "Off"}</small>
              </button>
              <button className="dock-popover-item" onClick={() => openSidePanel("video")}>
                <span>Video adjustments…</span>
              </button>
              <button className="dock-popover-item" onClick={() => openSidePanel("subs")}>
                <span>Subtitle style…</span>
              </button>
              {lyrics.length > 0 && (
                <button className="dock-popover-item" onClick={() => setShowLyrics((show) => !show)}>
                  <span>Synced lyrics</span>
                  <small>{showLyrics ? "On" : "Off"}</small>
                </button>
              )}
              {chapters.length > 0 && (
                <button className="dock-popover-item" onClick={() => openSidePanel("chapters")}>
                  <span>Chapters</span>
                  <small>{chapters.length}</small>
                </button>
              )}
              <div className="dock-popover-title">
                Sleep timer{sleepEndsAt ? ` · until ${new Date(sleepEndsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : sleepAfterTrack ? " · after this track" : ""}
              </div>
              <div className="chip-row">
                <button className={`eq-preset ${!sleepEndsAt && !sleepAfterTrack ? "selected" : ""}`} onClick={() => setSleepTimer(null)}>Off</button>
                {SLEEP_OPTIONS.map((minutes) => (
                  <button key={minutes} className="eq-preset" onClick={() => setSleepTimer(minutes)}>{minutes} min</button>
                ))}
                <button className={`eq-preset ${sleepAfterTrack ? "selected" : ""}`} onClick={() => setSleepTimer(null, true)}>End of track</button>
              </div>
            </div>
          )}
          <div className="transport-controls">
            <button className="icon-button" disabled={!file} onClick={() => void playPrevious()} title="Previous (P)" aria-label="Previous">
              <Icon name="prev" size={15} />
            </button>
            <button className="icon-button seek-button" disabled={!file || ended} onClick={() => void seekTo(positionRef.current - 10)} title="Back 10 seconds">
              <Icon name="rewind" size={19} /><small>10</small>
            </button>
            <button
              className="play-button"
              disabled={!file}
              onClick={() => void togglePlayOrReplay()}
              title={ended ? "Replay" : paused ? "Play" : "Pause"}
              aria-label={ended ? "Replay" : paused ? "Play" : "Pause"}
            >
              <Icon name={paused ? "play" : "pause"} size={18} className={paused ? "play-icon" : undefined} />
            </button>
            <button className="icon-button seek-button" disabled={!file || ended} onClick={() => void seekTo(positionRef.current + 10)} title="Forward 10 seconds">
              <Icon name="forward" size={19} /><small>10</small>
            </button>
            <button className="icon-button" disabled={!file || queue.length < 2} onClick={() => void playNext()} title="Next (N)" aria-label="Next">
              <Icon name="next" size={15} />
            </button>
          </div>

          <div className="time-display">
            <span>{formatTime(position)}</span>
            <span className="time-total">/ {formatTime(duration)}</span>
          </div>

          <div
            className="timeline-track"
            onPointerMove={(event) => {
              if (duration <= 0) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
              setHoverSeek({ left: fraction * 100, time: fraction * duration });
            }}
            onPointerLeave={() => setHoverSeek(null)}
          >
            {hoverSeek && duration > 0 && !ended && (
              <div className="seek-tooltip" style={{ left: `${hoverSeek.left}%` }}>
                {formatTime(hoverSeek.time)}
                {(() => {
                  const chapter = [...chapters].reverse().find((item) => item.time <= hoverSeek.time);
                  return chapter ? <small> · {chapter.title}</small> : null;
                })()}
              </div>
            )}
            {duration > 0 && chapters.length > 1 &&
              chapters.slice(1).map((chapter, index) => (
                <span key={index} className="chapter-tick" style={{ left: `${(chapter.time / duration) * 100}%` }} />
              ))}
            {abLoop.a !== null && duration > 0 && (
              <>
                {abLoop.b !== null && (
                  <span
                    className="ab-range"
                    style={{ left: `${(abLoop.a / duration) * 100}%`, width: `${((abLoop.b - abLoop.a) / duration) * 100}%` }}
                  />
                )}
                <span className="ab-marker" style={{ left: `${(abLoop.a / duration) * 100}%` }} title="A" />
                {abLoop.b !== null && (
                  <span className="ab-marker" style={{ left: `${(abLoop.b / duration) * 100}%` }} title="B" />
                )}
              </>
            )}
            <input
              className="seek-slider"
              aria-label="Seek through media"
              type="range"
              min="0"
              max={duration || 0}
              step="0.1"
              value={duration ? Math.min(position, duration) : 0}
              disabled={!file || ended || duration <= 0}
              style={{ "--progress": `${progress}%` } as CSSProperties}
              onPointerDown={(event) => {
                scrubbingRef.current = true;
                pendingSeekRef.current = Number(event.currentTarget.value);
                setScrubbing(true);
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }}
              onPointerUp={(event) => {
                if (!scrubbingRef.current) return;
                const targetValue = Number(event.currentTarget.value);
                scrubbingRef.current = false;
                setScrubbing(false);
                pendingSeekRef.current = targetValue;
                void seekTo(targetValue);
              }}
              onPointerCancel={() => {
                if (!scrubbingRef.current) return;
                scrubbingRef.current = false;
                setScrubbing(false);
                void seekTo(pendingSeekRef.current);
              }}
              onLostPointerCapture={() => {
                if (!scrubbingRef.current) return;
                scrubbingRef.current = false;
                setScrubbing(false);
                void seekTo(pendingSeekRef.current);
              }}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                pendingSeekRef.current = next;
                positionRef.current = next;
                setPosition(next);
                if (!scrubbingRef.current) void seekTo(next);
              }}
            />
          </div>

          <div className="audio-controls">
            <button className="icon-button" onClick={() => void toggleMute()} title={muted ? "Unmute" : "Mute"}>
              <Icon name={muted || volume === 0 ? "mute" : "volume"} size={15} />
            </button>
            <input
              className={`volume-slider ${!muted && volume > 100 ? "boosted" : ""}`}
              aria-label="Volume"
              title={`Volume ${Math.round(muted ? 0 : volume)}%${!muted && volume > 100 ? " (boost)" : ""}`}
              type="range"
              min="0"
              max={MAX_VOLUME}
              value={muted ? 0 : volume}
              onChange={(event) => void changeVolume(Number(event.currentTarget.value))}
            />
            <button
              className={`speed-button ${activePopover === "speed" ? "selected" : ""}`}
              disabled={!file || ended}
              onClick={() => setActivePopover((current) => (current === "speed" ? null : "speed"))}
              title="Playback speed"
              aria-label={`Playback speed ${formatSpeed(speed)}`}
              aria-expanded={activePopover === "speed"}
            >
              {formatSpeed(speed)}
            </button>
            <button
              className={`icon-button ${activePopover === "tracks" ? "selected" : ""}`}
              disabled={!file || ended}
              onClick={() => setActivePopover((current) => (current === "tracks" ? null : "tracks"))}
              title="Audio and subtitle tracks"
              aria-label="Audio and subtitle tracks"
              aria-expanded={activePopover === "tracks"}
            >
              <Icon name="tracks" size={15} />
            </button>
            <button
              className="icon-button"
              disabled={!file || ended || !hasVisual}
              onClick={() => void captureScreenshot()}
              title="Screenshot (C)"
              aria-label="Take screenshot"
            >
              <Icon name="camera" size={15} />
            </button>
            <button
              className={`icon-button ${activePopover === "tools" || abLoop.a !== null || sleepEndsAt || sleepAfterTrack || alwaysOnTop || nightMode ? "selected" : ""}`}
              onClick={() => setActivePopover((current) => (current === "tools" ? null : "tools"))}
              title="More tools"
              aria-label="More tools"
              aria-expanded={activePopover === "tools"}
            >
              <Icon name="more" size={15} />
            </button>
            <button
              className={`icon-button ${queueOpen ? "selected" : ""}`}
              onClick={() => { setSidePanel(null); setQueueOpen((open) => !open); }}
              title="Play queue (Q)"
              aria-label="Play queue"
              aria-pressed={queueOpen}
            >
              <Icon name="queue" size={15} />
              {queue.length > 1 && <span className="badge">{queue.length}</span>}
            </button>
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
