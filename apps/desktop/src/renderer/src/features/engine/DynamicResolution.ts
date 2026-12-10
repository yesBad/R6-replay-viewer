/**
 * Dynamic resolution (unit 46) and the GPU frame timer (unit 102).
 *
 * The render-scale steps are rungs of the adaptive quality ladder (./AdaptiveQuality.ts, Settings › Graphics ›
 * "Target 60 fps", `render.dynamicResolution`, off by default): the 3D frame renders at a scale of 1, 11/12,
 * 10/12, 9/12 or 8/12 of the canvas (PostPipeline.setRenderScale: bilinear + FSR1 RCAS upscale); the HUD and
 * the minimap are not scaled.
 *
 * `GpuFrameTimer` measures a tick's GPU work (systems, minimap, shadows, scene, post) with one
 * EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query per tick. Results arrive a few frames late. The query spans
 * the tick on the GPU's timeline, gaps included, so a frame bound by the CPU reads as a slow GPU frame: the
 * controller compares it with the CPU tick time before it blames the GPU. It stands aside while another timer
 * query user runs (`engine.profile`, `engine.drawStats`), since TIME_ELAPSED queries cannot nest.
 */

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

/** The render scales of the ladder (full, then 1/12 steps down to 2/3). */
export const DYNRES_STEPS = [1, 11 / 12, 10 / 12, 9 / 12, 8 / 12] as const;

export class GpuFrameTimer {
  private ext: TimerExt | null;
  private open: WebGLQuery | null = null;
  private pending: WebGLQuery[] = [];
  private pool: WebGLQuery[] = [];

  constructor(
    private readonly gl: WebGL2RenderingContext,
    /** A finished query's GPU ms. */
    private readonly sample: (ms: number) => void,
  ) {
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
  }

  /** The timer extension exists (else the controller falls back to the rAF interval). */
  get available(): boolean {
    return !!this.ext;
  }

  /** Queries begun and not read yet (their results belong to frames before a quality change). */
  get inFlight(): number {
    return this.pending.length + (this.open ? 1 : 0);
  }

  /** Start of a tick's GPU work. `timerFree`: no other timer query user is running. */
  begin(timerFree: boolean): void {
    this.poll();
    if (!this.ext || !timerFree || this.open) return;
    const q = this.pool.pop() ?? this.gl.createQuery();
    if (!q) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, q);
    this.open = q;
  }

  /** End of a tick's GPU work. */
  end(): void {
    if (!this.open || !this.ext) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.open);
    this.open = null;
  }

  private poll(): void {
    const ext = this.ext;
    if (!ext || !this.pending.length) return;
    const gl = this.gl;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      this.pool.push(...this.pending);
      this.pending = [];
      return;
    }
    while (this.pending.length) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT) as number;
      this.pending.shift();
      this.pool.push(q);
      this.sample(ns / 1e6);
    }
  }

  /** The context was lost and restored: its queries are gone. */
  contextRestored(): void {
    this.ext = this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null;
    this.open = null;
    this.pending = [];
    this.pool = [];
  }

  dispose(): void {
    const gl = this.gl;
    if (this.open && this.ext) gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    for (const q of [...this.pending, ...this.pool]) gl.deleteQuery(q);
    if (this.open) gl.deleteQuery(this.open);
    this.open = null;
    this.pending = [];
    this.pool = [];
  }
}
