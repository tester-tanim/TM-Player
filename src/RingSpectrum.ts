/**
 * An audio-reactive ring of stacked dashes for a <canvas>. No dependencies.
 *
 * The loudness of each spoke comes from setSource(). libmpv plays the sound, so there is
 * no <audio> element for the Web Audio API to listen to.
 */
export type RingOptions = {
  /** Dashes around the ring. */
  spokes: number;
  /** Ring radius, as a fraction of the canvas' short side. */
  radius: number;
  /** Longest spike, in the same unit. */
  length: number;
  /** 0.5 calmer, 1.5 wilder. */
  sensitivity: number;
  /** Higher means only strong peaks stick out. */
  sharpness: number;
  /** Left and right symmetric. */
  mirror: boolean;
  /** Radians per second, 0 keeps the ring still. */
  rotate: number;
  /** [turn, colour]: turn 0 is 12 o'clock, going clockwise. */
  colors: [number, string][];
};

/** The loudness, 0 to 1, of spoke `i` out of `count`. */
export type LevelSource = (i: number, count: number, seconds: number) => number;

const DEFAULTS: RingOptions = {
  spokes: 80,
  radius: 0.32,
  length: 0.16,
  sensitivity: 1,
  sharpness: 2.2,
  mirror: false,
  rotate: 0,
  colors: [
    [0, "#b5a800"],
    [0.25, "#9be22a"],
    [0.5, "#55f54a"],
    [0.75, "#2bff88"],
    [0.98, "#00e58f"],
    [1, "#b5a800"],
  ],
};

export class RingSpectrum {
  private readonly canvas: HTMLCanvasElement;
  private readonly g: CanvasRenderingContext2D | null;
  private readonly opt: RingOptions;
  private readonly levels: Float32Array;
  private readonly observer: ResizeObserver;
  private source: LevelSource | null = null;
  private paint: CanvasGradient | string = "";
  private width = 0;
  private height = 0;
  private angle = 0;
  private last = performance.now();
  private request = 0;

  constructor(canvas: HTMLCanvasElement, options: Partial<RingOptions> = {}) {
    this.canvas = canvas;
    this.g = canvas.getContext("2d");
    this.opt = { ...DEFAULTS, ...options };
    this.levels = new Float32Array(this.opt.spokes);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    this.request = requestAnimationFrame(this.frame);
  }

  /** Sets where the levels come from. Pass null to let the ring come to rest. */
  setSource(source: LevelSource | null) {
    this.source = source;
  }

  destroy() {
    cancelAnimationFrame(this.request);
    this.observer.disconnect();
  }

  private resize() {
    const g = this.g;
    if (!g) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    this.width = width;
    this.height = height;
    this.canvas.width = Math.max(1, Math.round(width * dpr));
    this.canvas.height = Math.max(1, Math.round(height * dpr));
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (g.createConicGradient) {
      const gradient = g.createConicGradient(-Math.PI / 2, width / 2, height / 2);
      for (const [at, color] of this.opt.colors) gradient.addColorStop(at, color);
      this.paint = gradient;
    } else {
      this.paint = this.opt.colors[3][1];
    }
  }

  private readonly frame = (now: number) => {
    this.request = requestAnimationFrame(this.frame);
    const g = this.g;
    if (!g) return;
    const dt = Math.min(Math.max(0, now - this.last) / 1000, 0.05);
    this.last = now;
    const o = this.opt;
    const n = o.spokes;

    const size = Math.min(this.width, this.height);
    const cx = this.width / 2;
    const cy = this.height / 2;
    const R = size * o.radius;
    const step = size * 0.0075; // distance between stacked dashes
    const thick = Math.max(1, step * 0.55);
    const wide = ((2 * Math.PI * R) / n) * 0.34; // dash width along the ring
    this.angle += o.rotate * dt;

    g.clearRect(0, 0, this.width, this.height);
    if (size <= 0) return;
    g.fillStyle = this.paint;
    g.beginPath();
    for (let i = 0; i < n; i += 1) {
      const half = n / 2;
      const j = o.mirror ? (i <= half ? i : n - i) : i;
      const count = o.mirror ? half + 1 : n;
      let v = this.source ? this.source(j, count, now / 1000) : 0;
      v = Math.min(1, Math.pow(Math.max(0, v), o.sharpness) * o.sensitivity);

      // fast attack, slower release
      const k = v > this.levels[i] ? 30 : 8;
      this.levels[i] += (v - this.levels[i]) * (1 - Math.exp(-k * dt));

      // spoke 0 at the top, running counter-clockwise
      const a = -Math.PI / 2 - (i / n) * Math.PI * 2 + this.angle;
      const ux = Math.cos(a);
      const uy = Math.sin(a);
      const tx = -uy;
      const ty = ux;
      const stack = 1 + Math.round(this.levels[i] * ((size * o.length) / step));
      for (let s = 0; s < stack; s += 1) {
        const r = R + s * step;
        const w = s === 0 ? wide * 0.75 : wide;
        const h = s === 0 ? thick * 0.7 : thick;
        const x = cx + ux * r;
        const y = cy + uy * r;
        const ax = (tx * w) / 2;
        const ay = (ty * w) / 2;
        const bx = (ux * h) / 2;
        const by = (uy * h) / 2;
        g.moveTo(x - ax - bx, y - ay - by);
        g.lineTo(x + ax - bx, y + ay - by);
        g.lineTo(x + ax + bx, y + ay + by);
        g.lineTo(x - ax + bx, y - ay + by);
        g.closePath();
      }
    }
    g.fill();
  };
}
