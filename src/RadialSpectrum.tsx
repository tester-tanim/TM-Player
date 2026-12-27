import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";
import { RingSpectrum } from "./RingSpectrum";

// Keep BANDS, CHUNK_SECONDS and the two frequencies in step with spectrum.rs.
const BANDS = 180;
const CHUNK_SECONDS = 20;
/** Start analysing the next stretch this long before the current one runs out. */
const PREFETCH_SECONDS = 8;
const CACHED_CHUNKS = 4;
const LOWEST_HZ = 40;
const HIGHEST_HZ = 11000;

const mel = (hz: number) => 2595 * Math.log10(1 + hz / 700);
/** Which of the analysed bands, spaced on the mel scale, a frequency falls in. */
const bandOf = (hz: number) => ((mel(hz) - mel(LOWEST_HZ)) / (mel(HIGHEST_HZ) - mel(LOWEST_HZ))) * BANDS;

type Chunk = { fps: number; levels: Uint8Array };

type Props = {
  path: string;
  /** Playback position in seconds, as last reported by the player. */
  position: number;
  playing: boolean;
  speed: number;
  /** Cover art for the middle of the ring. */
  artwork: string | null;
  /** Draws the ring in shades of red instead of its usual colours. */
  red: boolean;
};

const RED_RING: [number, string][] = [
  [0, "#ff1f2d"],
  [0.25, "#d71920"],
  [0.5, "#8f0d14"],
  [0.75, "#d71920"],
  [1, "#ff1f2d"],
];

/** Circular frequency spectrum of the song that is playing. */
export function RadialSpectrum({ path, position, playing, speed, artwork, red }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // The player reports its position twice a second; frames in between are estimated.
  const clockRef = useRef({ position, at: performance.now() });
  const playbackRef = useRef({ playing, speed });

  useEffect(() => {
    clockRef.current = { position, at: performance.now() };
    playbackRef.current = { playing, speed };
  }, [position, playing, speed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const chunks = new Map<number, Chunk>();
    const pending = new Set<number>();
    let alive = true;
    let frameAt = -1;
    let chunk: Chunk | undefined;
    let first = 0;

    const load = (index: number) => {
      if (!isTauri() || path.includes("://") || chunks.has(index) || pending.has(index)) return;
      pending.add(index);
      void invoke<{ fps: number; frames: string }>("get_spectrum", { path, start: index * CHUNK_SECONDS })
        .then(({ fps, frames }) => ({ fps, levels: Uint8Array.from(atob(frames), (char) => char.charCodeAt(0)) }))
        // An empty chunk leaves the ring at rest instead of asking again every frame.
        .catch(() => ({ fps: 1, levels: new Uint8Array() }))
        .then((loaded) => {
          pending.delete(index);
          if (!alive) return;
          chunks.set(index, loaded);
          while (chunks.size > CACHED_CHUNKS) chunks.delete(chunks.keys().next().value!);
        });
    };

    // Finds the analysed moment that matches what is being heard at `now`.
    const seek = (now: number) => {
      const { playing: isPlaying, speed: rate } = playbackRef.current;
      const sinceReport = isPlaying ? Math.min(1.5, Math.max(0, (now - clockRef.current.at) / 1000)) : 0;
      const time = Math.max(0, clockRef.current.position + sinceReport * rate);
      const index = Math.floor(time / CHUNK_SECONDS);
      const offset = time - index * CHUNK_SECONDS;
      load(index);
      if (offset > CHUNK_SECONDS - PREFETCH_SECONDS) load(index + 1);
      chunk = chunks.get(index);
      first = chunk ? Math.floor(offset * chunk.fps) * BANDS : 0;
    };

    const ring = new RingSpectrum(canvas, red ? { colors: RED_RING } : {});
    ring.setSource((spoke, count, seconds) => {
      if (seconds !== frameAt) {
        frameAt = seconds;
        seek(seconds * 1000);
      }
      // Paused music leaves the ring at rest.
      if (!playbackRef.current.playing || !chunk || first + BANDS > chunk.levels.length) return 0;
      // Spokes are spaced evenly in pitch, from the lowest frequency to the highest.
      const hz = (turn: number) => LOWEST_HZ * (HIGHEST_HZ / LOWEST_HZ) ** turn;
      const from = Math.min(BANDS - 1, Math.floor(bandOf(hz(spoke / count))));
      const to = Math.min(BANDS, Math.max(from + 1, Math.ceil(bandOf(hz((spoke + 1) / count)))));
      let peak = 0;
      for (let band = from; band < to; band += 1) peak = Math.max(peak, chunk.levels[first + band]);
      return peak / 255;
    });

    return () => {
      alive = false;
      ring.destroy();
    };
  }, [path, red]);

  return (
    <div className="radial-spectrum" aria-hidden="true">
      <canvas ref={canvasRef} />
      {artwork && <img className="ring-cover" src={artwork} alt="" draggable={false} />}
    </div>
  );
}
