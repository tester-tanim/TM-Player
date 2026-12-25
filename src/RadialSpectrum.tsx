import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";

// Keep BARS and CHUNK_SECONDS in step with BANDS and CHUNK_SECONDS in spectrum.rs.
const BARS = 180;
const CHUNK_SECONDS = 20;
/** Start analysing the next stretch this long before the current one runs out. */
const PREFETCH_SECONDS = 8;
const CACHED_CHUNKS = 4;
// Neighbouring bars take bands far apart, which gives the ring its spiky, even look.
const BAND_FOR_BAR = Array.from({ length: BARS }, (_, bar) => (bar * 67) % BARS);

type Chunk = { fps: number; levels: Uint8Array };

type Props = {
  path: string;
  /** Playback position in seconds, as last reported by the player. */
  position: number;
  playing: boolean;
  speed: number;
  /** Cover art for the middle of the ring. */
  artwork: string | null;
};

/** Circular frequency spectrum of the song that is playing. */
export function RadialSpectrum({ path, position, playing, speed, artwork }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // The player reports its position twice a second; frames in between are estimated.
  const clockRef = useRef({ position, at: performance.now() });
  const playbackRef = useRef({ playing, speed });
  const coverRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    clockRef.current = { position, at: performance.now() };
    playbackRef.current = { playing, speed };
  }, [position, playing, speed]);

  useEffect(() => {
    coverRef.current = null;
    if (!artwork) return;
    const image = new Image();
    image.onload = () => {
      coverRef.current = image;
    };
    image.src = artwork;
    return () => {
      image.onload = null;
    };
  }, [artwork]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    const chunks = new Map<number, Chunk>();
    const pending = new Set<number>();
    const shown = new Float32Array(BARS);
    let alive = true;
    let frameRequest = 0;
    let previous = performance.now();

    const load = (index: number) => {
      if (!isTauri() || path.startsWith("https://") || chunks.has(index) || pending.has(index)) return;
      pending.add(index);
      void invoke<{ fps: number; frames: string }>("get_spectrum", { path, start: index * CHUNK_SECONDS })
        .then(({ fps, frames }) => ({ fps, levels: Uint8Array.from(atob(frames), (char) => char.charCodeAt(0)) }))
        // An empty chunk leaves the ring at rest instead of asking again every frame.
        .catch(() => ({ fps: 1, levels: new Uint8Array() }))
        .then((chunk) => {
          pending.delete(index);
          if (!alive) return;
          chunks.set(index, chunk);
          while (chunks.size > CACHED_CHUNKS) chunks.delete(chunks.keys().next().value!);
        });
    };

    const draw = (now: number) => {
      const elapsed = Math.min(0.1, Math.max(0, (now - previous) / 1000));
      previous = now;
      const { playing: isPlaying, speed: rate } = playbackRef.current;
      const sinceReport = isPlaying ? Math.min(1.5, Math.max(0, (now - clockRef.current.at) / 1000)) : 0;
      const time = Math.max(0, clockRef.current.position + sinceReport * rate);

      const index = Math.floor(time / CHUNK_SECONDS);
      const offset = time - index * CHUNK_SECONDS;
      load(index);
      if (offset > CHUNK_SECONDS - PREFETCH_SECONDS) load(index + 1);
      const chunk = chunks.get(index);
      const first = chunk ? Math.floor(offset * chunk.fps) * BARS : 0;
      const ready = chunk !== undefined && first + BARS <= chunk.levels.length;

      const scale = window.devicePixelRatio || 1;
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);

      const radius = Math.min(width, height) / 2;
      const inner = radius * 0.48;
      const longest = radius - inner - 2;
      context.translate(width / 2, height / 2);
      if (longest > 0) {
        context.lineWidth = Math.max(1.4, radius * 0.0095);
        for (let bar = 0; bar < BARS; bar += 1) {
          const level = ready ? (chunk.levels[first + BAND_FOR_BAR[bar]] / 255) ** 1.6 : 0;
          // Jump up quickly, fall back gently.
          const ease = 1 - Math.exp(-elapsed * (level > shown[bar] ? 34 : 10));
          shown[bar] += (level - shown[bar]) * ease;

          const angle = (bar / BARS) * Math.PI * 2;
          const x = Math.cos(angle);
          const y = Math.sin(angle);
          const outer = inner + 3 + shown[bar] * (longest - 3);
          // Hue follows the angle: red on the right, then yellow, green, cyan, blue, violet.
          context.strokeStyle = `hsl(${(bar / BARS) * 360} 90% 52%)`;
          context.beginPath();
          context.moveTo(x * inner, y * inner);
          context.lineTo(x * outer, y * outer);
          context.stroke();
        }

        context.fillStyle = "#000203";
        context.beginPath();
        context.arc(0, 0, Math.max(0, inner - 3), 0, Math.PI * 2);
        context.fill();

        const cover = coverRef.current;
        if (cover) {
          const size = inner * 0.86;
          const crop = Math.min(cover.naturalWidth, cover.naturalHeight);
          context.save();
          context.beginPath();
          context.arc(0, 0, size, 0, Math.PI * 2);
          context.clip();
          context.drawImage(
            cover,
            (cover.naturalWidth - crop) / 2,
            (cover.naturalHeight - crop) / 2,
            crop,
            crop,
            -size,
            -size,
            size * 2,
            size * 2,
          );
          context.restore();
        }
      }
      frameRequest = window.requestAnimationFrame(draw);
    };

    frameRequest = window.requestAnimationFrame(draw);
    return () => {
      alive = false;
      window.cancelAnimationFrame(frameRequest);
    };
  }, [path]);

  return (
    <div className="radial-spectrum" aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  );
}
