/**
 * Frame trace for hitches (unit 46, test hook `engine.trace`): over a whole flow (a played round, a run of
 * seeks, view or player switches, a round change) it keeps, for every rAF frame, the wall gap since the
 * previous frame, the engine tick's CPU ms split by profiler section (EngineProfile.ts, no GPU queries),
 * and the time spent inside the GL calls that stall a frame: shader compile / link and their first-use
 * queries, texture and buffer uploads, synchronous read-backs, and single draws over 2 ms (a draw that
 * waits for its program's link). Frames whose gap or tick passes `longMs` are returned in full; the rest
 * only count towards the percentiles. Off unless a trace runs: the GL wrappers are installed on `start`
 * and removed on `stop`.
 */
import { FrameProfiler } from './EngineProfile';

/** GL entry points timed per category. */
const GL_CATEGORIES: Record<string, string[]> = {
  shader: [
    'compileShader',
    'linkProgram',
    'getProgramParameter',
    'getShaderParameter',
    'getProgramInfoLog',
    'getShaderInfoLog',
    'getUniformLocation',
    'getActiveUniform',
    'getActiveAttrib',
    'getAttribLocation',
    'getUniformBlockIndex',
  ],
  texture: [
    'texImage2D',
    'texSubImage2D',
    'compressedTexImage2D',
    'compressedTexSubImage2D',
    'texStorage2D',
    'texImage3D',
    'texSubImage3D',
    'compressedTexImage3D',
    'compressedTexSubImage3D',
    'texStorage3D',
    'generateMipmap',
  ],
  buffer: ['bufferData', 'bufferSubData'],
  readback: ['readPixels', 'getBufferSubData', 'clientWaitSync', 'finish'],
  draw: ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced'],
};

/** A single draw slower than this counts as a stall (first use of a program still linking). */
const DRAW_STALL_MS = 2;

export interface TraceFrame {
  /** performance.now() of the rAF callback. */
  at: number;
  /** Wall ms since the previous frame's rAF. */
  gap: number;
  /** CPU ms of the engine tick (systems, camera, frame event, lighting, render). */
  tick: number;
  /** CPU ms per profiler section (≥ 0.5 ms only). */
  sections: Record<string, number>;
  /** ms inside GL calls by category (≥ 0.5 ms only); `draw` counts only draws over 2 ms. */
  gl: Record<string, number>;
  /** Programs three created during the frame. */
  programs: number;
  /** Net textures / geometries allocated during the frame. */
  textures: number;
  geometries: number;
  /** Bytes uploaded by bufferData / tex*Image (ArrayBufferView sources only). */
  uploadKB: number;
}

export interface TraceResult {
  frames: number;
  wallMs: number;
  gap: { p50: number; p90: number; p99: number; max: number };
  tick: { p50: number; p90: number; p99: number; max: number };
  /** Frames whose gap passed 50 / 100 / 250 ms. */
  over50: number;
  over100: number;
  over250: number;
  /** Frames whose gap or tick passed `longMs`, in full. */
  long: TraceFrame[];
  /** Mean CPU ms per frame by section over the whole trace. */
  sections: Record<string, number>;
  /** Mean ms per frame inside GL calls by category. */
  gl: Record<string, number>;
}

interface Counters {
  programs(): number;
  textures(): number;
  geometries(): number;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

function pct(v: number[], q: number): number {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return r1(s[Math.min(s.length - 1, Math.floor(s.length * q))]);
}

function bytesOf(args: unknown[]): number {
  for (const a of args) {
    if (ArrayBuffer.isView(a)) return a.byteLength;
  }
  return 0;
}

export class FrameTrace {
  readonly profiler: FrameProfiler;
  private gaps: number[] = [];
  private ticks: number[] = [];
  private long: TraceFrame[] = [];
  private lastAt = Number.NaN;
  private frameAt = 0;
  private c0 = { programs: 0, textures: 0, geometries: 0 };
  private gl: Record<string, number> = {};
  private glTotal: Record<string, number> = {};
  private upload = 0;
  private restore: (() => void)[] = [];
  private t0 = performance.now();
  private secTotal = new Map<string, number>();

  constructor(
    private readonly ctx: WebGL2RenderingContext,
    private readonly counters: Counters,
    private readonly longMs = 50,
  ) {
    this.profiler = new FrameProfiler(ctx, { gpu: false });
  }

  start(): void {
    this.profiler.start();
    const gl = this.ctx as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const [cat, names] of Object.entries(GL_CATEGORIES)) {
      for (const name of names) {
        const fn = gl[name];
        if (typeof fn !== 'function' || Object.hasOwn(gl, name)) continue;
        const self = this;
        const upload = cat === 'texture' || cat === 'buffer';
        const draw = cat === 'draw';
        gl[name] = function (this: unknown, ...args: unknown[]) {
          const t = performance.now();
          try {
            return fn.apply(this, args);
          } finally {
            const ms = performance.now() - t;
            if (!draw || ms > DRAW_STALL_MS) self.gl[cat] = (self.gl[cat] ?? 0) + ms;
            if (upload) self.upload += bytesOf(args);
          }
        };
        this.restore.push(() => delete gl[name]);
      }
    }
  }

  /** At the start of a tick (before any profiler mark). */
  beginFrame(now: number): void {
    this.frameAt = now;
    this.c0 = {
      programs: this.counters.programs(),
      textures: this.counters.textures(),
      geometries: this.counters.geometries(),
    };
    this.profiler.beginFrame(now);
  }

  /**
   * At the end of a tick: closes the frame's record. Work between ticks (other tasks: loads, parses, GC,
   * React) lands in the next frame's gap, not its tick, and in its GL counters when it uploads.
   */
  endFrame(tickMs: number): void {
    this.profiler.close();
    const gap = Number.isFinite(this.lastAt) ? this.frameAt - this.lastAt : 0;
    this.lastAt = this.frameAt;
    this.gaps.push(gap);
    this.ticks.push(tickMs);
    const f = this.profiler.frames - 1;
    const secs = this.profiler.frameSections(f);
    for (const [k, v] of secs ?? []) this.secTotal.set(k, (this.secTotal.get(k) ?? 0) + v);
    for (const [k, v] of Object.entries(this.gl)) this.glTotal[k] = (this.glTotal[k] ?? 0) + v;
    if (gap > this.longMs || tickMs > this.longMs) {
      const sections: Record<string, number> = {};
      for (const [k, v] of secs ?? []) if (v >= 0.5) sections[k] = r1(v);
      const gl: Record<string, number> = {};
      for (const [k, v] of Object.entries(this.gl)) if (v >= 0.5) gl[k] = r1(v);
      this.long.push({
        at: Math.round(this.frameAt),
        gap: r1(gap),
        tick: r1(tickMs),
        sections,
        gl,
        programs: this.counters.programs() - this.c0.programs,
        textures: this.counters.textures() - this.c0.textures,
        geometries: this.counters.geometries() - this.c0.geometries,
        uploadKB: Math.round(this.upload / 1024),
      });
    }
    this.gl = {};
    this.upload = 0;
  }

  stop(): TraceResult {
    for (const r of this.restore) r();
    this.restore = [];
    void this.profiler.finish(0);
    const n = this.gaps.length;
    const sections: Record<string, number> = {};
    for (const [k, v] of [...this.secTotal.entries()].sort((a, b) => b[1] - a[1]))
      sections[k] = Math.round((v / Math.max(1, n)) * 1000) / 1000;
    const gl: Record<string, number> = {};
    for (const [k, v] of Object.entries(this.glTotal)) gl[k] = Math.round((v / Math.max(1, n)) * 1000) / 1000;
    const gaps = this.gaps.slice(1);
    return {
      frames: n,
      wallMs: Math.round(performance.now() - this.t0),
      gap: { p50: pct(gaps, 0.5), p90: pct(gaps, 0.9), p99: pct(gaps, 0.99), max: pct(gaps, 1) },
      tick: {
        p50: pct(this.ticks, 0.5),
        p90: pct(this.ticks, 0.9),
        p99: pct(this.ticks, 0.99),
        max: pct(this.ticks, 1),
      },
      over50: gaps.filter((g) => g > 50).length,
      over100: gaps.filter((g) => g > 100).length,
      over250: gaps.filter((g) => g > 250).length,
      long: this.long,
      sections,
      gl,
    };
  }
}
