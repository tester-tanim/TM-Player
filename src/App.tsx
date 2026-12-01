import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

type PlaybackState = {
  position: number;
  duration: number;
  paused: boolean;
  volume: number;
  muted: boolean;
};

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
const UPDATE_CHECK_STORAGE_KEY = "tm-player-auto-update-check";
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
  | "chevron";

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
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [paused, setPaused] = useState(true);
  const [volume, setVolume] = useState(70);
  const [muted, setMuted] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("about");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [theme, setTheme] = useState<Theme>(() => {
    const storedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(storedTheme) ? storedTheme : "nothing";
  });
  const [appVersion, setAppVersion] = useState("0.1.0");
  const [aboutStatus, setAboutStatus] = useState("");
  const [updateStatus, setUpdateStatus] = useState("");
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [autoUpdateCheck, setAutoUpdateCheck] = useState(
    () => window.localStorage.getItem(UPDATE_CHECK_STORAGE_KEY) !== "false",
  );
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

  async function checkForUpdates() {
    if (!isTauri()) {
      setUpdateStatus("Updates are available in the installed desktop app.");
      return;
    }

    setUpdateChecking(true);
    setUpdateStatus("Checking for updates…");
    try {
      const update = await check();
      if (update) {
        setAvailableUpdate(update);
        setUpdateStatus(`Version ${update.version} is available`);
      } else {
        setAvailableUpdate(null);
        setUpdateStatus(`Up to date · checked ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
      }
    } catch (reason) {
      setAvailableUpdate(null);
      setUpdateStatus(`Could not check for updates: ${String(reason)}`);
    } finally {
      setUpdateChecking(false);
    }
  }

  async function installAvailableUpdate() {
    if (!availableUpdate) return;

    setUpdateInstalling(true);
    setUpdateStatus(`Downloading TM Player ${availableUpdate.version}…`);
    try {
      await availableUpdate.downloadAndInstall();
      setUpdateStatus("Update installed. Restarting…");
      await relaunch();
    } catch (reason) {
      setUpdateStatus(`Could not install the update: ${String(reason)}`);
      setUpdateInstalling(false);
    }
  }

  useEffect(() => {
    if (!isTauri() || !autoUpdateCheck) return;

    void checkForUpdates();
    const timer = window.setInterval(() => {
      void checkForUpdates();
    }, 6 * 60 * 60 * 1000);

    return () => window.clearInterval(timer);
  }, [autoUpdateCheck]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.style.setProperty("--adaptive-accent", adaptiveAccent);
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme, adaptiveAccent]);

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
      void invoke<PlaybackState>("get_playback_state")
        .then((state) => {
          setDuration(state.duration);
          setPaused(state.paused);
          setVolume(state.volume);
          setMuted(state.muted);
          if (!scrubbing) setPosition(state.position);
        })
        .catch((reason: unknown) => setError(String(reason)));
    };

    refresh();
    const timer = window.setInterval(refresh, 500);
    return () => window.clearInterval(timer);
  }, [file, scrubbing]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (settingsOpen) return;
      if (event.target instanceof HTMLInputElement) return;
      if (event.code === "Space") {
        event.preventDefault();
        void invoke("toggle_playback").catch((reason: unknown) => setError(String(reason)));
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
  }, [position, duration, volume, settingsOpen]);

  async function openFile() {
    setError(null);
    try {
      const selected = await open({
        multiple: false,
        filters: [{
          name: "Media",
          extensions: ["mp4", "mkv", "avi", "mov", "webm", "mp3", "flac", "wav", "m4a", "aac", "ogg"],
        }],
      });
      if (typeof selected !== "string") return;
      await invoke("open_media", { path: selected });
      setFile(selected);
      setPosition(0);
      setDuration(0);
      setArtworkCaptureVersion((version) => version + 1);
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
    try {
      await invoke("open_youtube", { url: url.href });
      setFile(url.href);
      setPosition(0);
      setDuration(0);
      setArtworkCaptureVersion((version) => version + 1);
      setStreamDialogOpen(false);
      setStreamUrl("");
    } catch (reason) {
      setStreamError(String(reason));
    } finally {
      setStreaming(false);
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

  function setAutoUpdateChecks(enabled: boolean) {
    setAutoUpdateCheck(enabled);
    window.localStorage.setItem(UPDATE_CHECK_STORAGE_KEY, String(enabled));
    if (enabled) void checkForUpdates();
  }

  const progress = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const visibleSettingsSections = SETTINGS_SECTIONS.filter((section) =>
    section.label.toLowerCase().includes(settingsSearch.trim().toLowerCase()),
  );
  const title = file?.startsWith("https://")
    ? "YouTube stream"
    : file?.split(/[\\/]/).pop() ?? "Choose a video or audio file";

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
          <strong>{file ? title : "No media selected"}</strong>
        </div>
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

      <section className="player-stage">
        {!file && (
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

        {settingsOpen && (
          <section className="settings-screen" role="dialog" aria-modal="true" aria-label="Settings">
            <header className="settings-titlebar" data-tauri-drag-region>
              <strong>Settings</strong>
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

                    <div className="settings-section-heading">Updates</div>
                    <div className="about-update-row">
                      <span
                        className={`update-status-indicator ${availableUpdate ? "available" : ""}`}
                        aria-hidden="true"
                      >
                        {availableUpdate ? "↓" : "✓"}
                      </span>
                      <span className="about-update-status" role="status">
                        {updateStatus || "No update check has been performed"}
                      </span>
                      <button
                        className="about-secondary-button"
                        disabled={updateChecking || updateInstalling}
                        onClick={() => void (availableUpdate ? installAvailableUpdate() : checkForUpdates())}
                      >
                        {updateInstalling
                          ? "Installing..."
                          : updateChecking
                            ? "Checking..."
                            : availableUpdate
                              ? "Download and install"
                              : "Check for updates"}
                      </button>
                    </div>
                    <div className="about-auto-update">
                      <div>
                        <strong>Check for updates automatically</strong>
                        <p>At startup and every 6 hours, TM Player checks its public release feed. No media or usage data is sent.</p>
                      </div>
                      <button
                        className={`settings-toggle ${autoUpdateCheck ? "on" : ""}`}
                        type="button"
                        role="switch"
                        aria-checked={autoUpdateCheck}
                        aria-label="Check for updates automatically"
                        onClick={() => setAutoUpdateChecks(!autoUpdateCheck)}
                      >
                        <span />
                      </button>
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
              <span>Changes apply once and are saved automatically.</span>
              <button className="settings-done-button" onClick={() => setSettingsOpen(false)}>Done</button>
            </footer>
          </section>
        )}

        <section className="control-dock" aria-label="Playback controls">
          <div className="transport-controls">
            <button className="icon-button seek-button" disabled={!file} onClick={() => void seekTo(position - 10)} title="Back 10 seconds">
              <Icon name="rewind" size={15} /><small>10</small>
            </button>
            <button
              className="play-button"
              disabled={!file}
              onClick={() => void invoke("toggle_playback").catch((reason: unknown) => setError(String(reason)))}
              title={paused ? "Play" : "Pause"}
              aria-label={paused ? "Play" : "Pause"}
            >
              <Icon name={paused ? "play" : "pause"} size={18} />
            </button>
            <button className="icon-button seek-button" disabled={!file} onClick={() => void seekTo(position + 10)} title="Forward 10 seconds">
              <Icon name="forward" size={15} /><small>10</small>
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
