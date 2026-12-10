/**
 * Per-pass frame profiler (unit 46, test hook `engine.profile`): splits each frame into labelled
 * sections (`mark(label)` ends the open section and starts the next) and records, per section and
 * frame, CPU ms (performance.now) and, when EXT_disjoint_timer_query_webgl2 is exposed, GPU ms from
 * one TIME_ELAPSED query per section. Sections are flat (queries cannot nest); a label marked twice in
 * a frame sums. Runs over real rAF frames, so vsync, the minimap's 15 Hz cadence and CPU/GPU overlap
 * are what the app really sees.
 */

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

interface Pending {
  q: WebGLQuery;
  frame: number;
  label: string;
}

export interface SectionStats {
  /** Frames in which the section ran. */
  frames: number;
  cpu: { mean: number; p10?: number; p50: number; p90?: number; max: number };
  gpu?: { mean: number; p10?: number; p50: number; p90?: number; max: number };
  /** Mean per frame over all profiled frames (0 where it did not run). */
  cpuPerFrame: number;
  gpuPerFrame?: number;
}

export interface ProfileResult {
  frames: number;
  gpuTimer: boolean;
  disjoint: number;
  /** Wall ms between consecutive frame starts. */
  interval: { mean: number; p10?: number; p50: number; p90?: number; max: number };
  /** Sum of sections per frame. */
  cpuTotal: { mean: number; p10?: number; p50: number; p90?: number; max: number };
  gpuTotal?: { mean: number; p10?: number; p50: number; p90?: number; max: number };
  sections: Record<string, SectionStats>;
}

const r2 = (v: number) => Math.round(v * 1000) / 1000;

/** `p10`: robust to other GPU clients sharing the device (their work inflates timer queries of some frames). */
function summary(v: number[]): { mean: number; p10: number; p50: number; p90: number; max: number } {
  if (!v.length) return { mean: 0, p10: 0, p50: 0, p90: 0, max: 0 };
  const s = [...v].sort((a, b) => a - b);
  return {
    mean: r2(v.reduce((a, b) => a + b, 0) / v.length),
    p10: r2(s[Math.floor(s.length * 0.1)]),
    p50: r2(s[s.length >> 1]),
    p90: r2(s[Math.floor(s.length * 0.9)]),
    max: r2(s[s.length - 1]),
  };
}

/**
 * Tactical minimap knobs (read by `tactical/minimapRender.ts`; `engine.experiment` switches them): refresh
 * interval (wall ms between renders; 0 = never), whether the floor cut is done with the camera's near
 * plane (`nearPlaneCut`) instead of a clipping plane, and whether the next render still uses the clipping
 * plane (set by the engine after each render: EngineClipWarm.ts ClipUse; true for the first one).
 */
/**
 * Minimap knobs. `tiles`: draw the map from the static tile cache (tactical/minimapTiles.ts), which makes a
 * refresh a few quads instead of a second scene render, so it refreshes at 30 Hz (33 ms) instead of 15.
 * `icons`: as the game's minimap, players, drones, cameras and projectiles are only the marker icons: no live
 * 3D pass over the tiles (characters, gadgets, effects); placed gadgets (reinforcements, barricades, traps)
 * are baked into the tiles like the map (tactical/index.ts). `draw`: hand the frame to the HUD canvas with a GPU
 * copy (`drawImage` of the WebGL canvas) instead of a pixel read-back (tactical/minimapRender.ts drawToSink).
 * `tileAdapt`: a tile is lit at the main view's adaptation when it is drawn, and the resolve rescales by the
 * current one, so tiles drawn while it settled (just after a seek or view switch) stayed dark or bright until
 * the map changed. The tile epoch takes the adaptation in quarter stops, so they re-render as it moves.
 * `overheadNearCut`: the tactical overhead (main view) cuts the floor with its camera's near plane too, not
 * with a clipping plane: the hardware clips what lies above the cut before it is shaded, the lit programs keep
 * early depth testing (a clipping plane's `discard` turns it off, so every floor under the view was shaded),
 * and the overhead draws the plain programs (no clipped variants to compile on the first switch).
 */
export const MINIMAP_TUNING = {
  interval: 33,
  nearCut: true,
  overheadNearCut: true,
  clipNext: true,
  tiles: true,
  icons: true,
  draw: true,
  tileAdapt: true,
} as const;
export const minimapTuning: {
  interval: number;
  nearCut: boolean;
  overheadNearCut: boolean;
  clipNext: boolean;
  tiles: boolean;
  icons: boolean;
  draw: boolean;
  tileAdapt: boolean;
} = {
  ...MINIMAP_TUNING,
};

/** Bumped by every `engine.experiment` call: the minimap tiles re-render (a switch may change what they show). */
export const experimentEpoch = { value: 0 };

let active: FrameProfiler | null = null;

/** What a nested `profileMark` interrupted: the open section and the enclosing region's resume target. */
export interface ProfileToken {
  label: string | null;
  outer: string | null;
}

/**
 * Section mark for code outside the engine loop (no-op unless a profile is running). Returns what it
 * interrupted, for `profileResume(token)`.
 */
export function profileMark(label: string): ProfileToken | null {
  return active?.mark(label) ?? null;
}

/**
 * End a nested region: re-open the section that was open before the last `profileMark`. With the `token` that
 * mark returned, re-open exactly that section and restore the enclosing region's own resume target, so regions
 * nest (the variant rescan runs inside the minimap's `minimap` region, which then resumes `sys:tactical`).
 */
export function profileResume(token?: ProfileToken | null): void {
  active?.resume(token);
}

export class FrameProfiler {
  private readonly ext: TimerExt | null;
  private open: { label: string; t0: number; q: WebGLQuery | null } | null = null;
  private prevLabel: string | null = null;
  private frame = -1;
  private cpu: Map<string, number>[] = [];
  private gpu: Map<string, number>[] = [];
  private starts: number[] = [];
  private pending: Pending[] = [];
  private pool: WebGLQuery[] = [];
  private disjoint = 0;

  /** `gpu: false`: CPU sections only (no timer queries; the hitch trace runs for minutes). */
  constructor(
    private readonly gl: WebGL2RenderingContext,
    opts?: { gpu?: boolean },
  ) {
    this.ext =
      opts?.gpu === false ? null : (gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null);
  }

  /** CPU ms per section of frame `f` (0-based), or null once it is out of range. */
  frameSections(f: number): Map<string, number> | null {
    return this.cpu[f] ?? null;
  }

  get frames(): number {
    return this.frame + 1;
  }

  start(): void {
    active = this;
  }

  beginFrame(now: number): void {
    this.close();
    this.frame++;
    this.cpu.push(new Map());
    this.gpu.push(new Map());
    this.starts.push(now);
    this.poll();
  }

  mark(label: string): ProfileToken | null {
    if (this.frame < 0) return null;
    const token = { label: this.open?.label ?? null, outer: this.prevLabel };
    this.prevLabel = token.label;
    this.close();
    let q: WebGLQuery | null = null;
    if (this.ext) {
      q = this.pool.pop() ?? this.gl.createQuery();
      if (q) this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    }
    this.open = { label, t0: performance.now(), q };
    return token;
  }

  resume(token?: ProfileToken | null): void {
    if (token === undefined) {
      if (this.prevLabel) this.mark(this.prevLabel);
      return;
    }
    if (!token) return; // marked while no frame was being profiled
    if (token.label) this.mark(token.label);
    else this.close();
    this.prevLabel = token.outer;
  }

  /** End the open section (call at the end of a frame). */
  close(): void {
    const o = this.open;
    if (!o) return;
    this.open = null;
    const m = this.cpu[this.frame];
    m.set(o.label, (m.get(o.label) ?? 0) + performance.now() - o.t0);
    if (o.q && this.ext) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending.push({ q: o.q, frame: this.frame, label: o.label });
    }
  }

  private poll(): void {
    const gl = this.gl;
    const ext = this.ext;
    if (!ext || !this.pending.length) return;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      this.disjoint++;
      for (const p of this.pending) this.pool.push(p.q);
      this.pending = [];
      return;
    }
    let i = 0;
    for (; i < this.pending.length; i++) {
      const p = this.pending[i];
      if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(p.q, gl.QUERY_RESULT) as number;
      const m = this.gpu[p.frame];
      m.set(p.label, (m.get(p.label) ?? 0) + ns / 1e6);
      this.pool.push(p.q);
    }
    this.pending.splice(0, i);
  }

  /** Collect outstanding query results (waits up to `ms` across animation frames). */
  async finish(ms = 1000): Promise<ProfileResult> {
    this.close();
    if (active === this) active = null;
    const t0 = performance.now();
    while (this.pending.length && performance.now() - t0 < ms) {
      await new Promise((r) => requestAnimationFrame(r));
      this.poll();
    }
    for (const p of this.pending) this.gl.deleteQuery(p.q);
    for (const q of this.pool) this.gl.deleteQuery(q);
    this.pending = [];
    this.pool = [];
    return this.result();
  }

  private result(): ProfileResult {
    const n = this.frames;
    const labels = new Set<string>();
    for (const m of this.cpu) for (const k of m.keys()) labels.add(k);
    const gpuOn = !!this.ext;
    const sections: Record<string, SectionStats> = {};
    for (const l of labels) {
      const c: number[] = [];
      const g: number[] = [];
      let cSum = 0;
      let gSum = 0;
      for (let f = 0; f < n; f++) {
        const cv = this.cpu[f].get(l);
        if (cv === undefined) continue;
        c.push(cv);
        cSum += cv;
        const gv = this.gpu[f].get(l);
        if (gv !== undefined) {
          g.push(gv);
          gSum += gv;
        }
      }
      sections[l] = {
        frames: c.length,
        cpu: summary(c),
        cpuPerFrame: r2(cSum / Math.max(1, n)),
        ...(gpuOn && g.length ? { gpu: summary(g), gpuPerFrame: r2(gSum / Math.max(1, n)) } : {}),
      };
    }
    const iv: number[] = [];
    for (let f = 1; f < n; f++) iv.push(this.starts[f] - this.starts[f - 1]);
    const tot = (ms: Map<string, number>[]) =>
      ms.slice(0, n).map((m) => [...m.values()].reduce((a, b) => a + b, 0));
    return {
      frames: n,
      gpuTimer: gpuOn,
      disjoint: this.disjoint,
      interval: summary(iv),
      cpuTotal: summary(tot(this.cpu)),
      ...(gpuOn ? { gpuTotal: summary(tot(this.gpu)) } : {}),
      sections,
    };
  }
}
