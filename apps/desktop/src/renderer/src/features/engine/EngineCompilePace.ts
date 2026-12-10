/**
 * Unit 130: `compilePrograms` one new program at a time (docs/units/130-round-shader-stall.md).
 *
 * Each new program holds Chromium's GPU process while ANGLE translates it (0.1–1 s for a lit program on D3D),
 * and every synchronous GL call of the main thread, and a render once the command buffer is full, waits until
 * the GPU process has worked through what was queued before it. A warm-up that compiles several new programs
 * at once (two decal shapes, a gadget template's parts) therefore made one frame of the round change wait for
 * all of them: real Chalet R04 → R05, 330–420 ms frames after each such pair.
 *
 * Here the representatives of every `compilePrograms` call go through one queue. A step compiles them in
 * order, synchronously, until one of them built a program (or `STEP_MS` of main-thread time passed); then the
 * queue waits until the GPU process has worked through that step (a fence after it has signalled: the
 * translation is done, the driver's link goes on in parallel), or until the step's programs have linked,
 * whichever comes first. Representatives whose programs are all cached cost microseconds and go in the same
 * step. A call resolves once its own representatives are linked, as before. Waiting for each link instead
 * (one program at a time) made a round change's loading screen 16 s longer on real Chalet.
 *
 * The engine paces only once the current map has been revealed (a round change on the same map, warm-ups in
 * play): the first load of a map compiles hundreds of programs behind its loading screen, where a queue of one
 * would add seconds. Switch: `engine.experiment({ compilePace })`. Stats: `engine.warmups().compilePace`.
 */
import type * as THREE from 'three';

export const compilePaceFlags = { on: true };

/** Main-thread ms one step may spend on representatives that build nothing new. */
export const STEP_MS = 8;
/** A step whose programs have not linked after this (ms) no longer holds the queue (lost context, driver). */
export const STEP_TIMEOUT_MS = 20_000;

export interface CompilePaceStats {
  jobs: number;
  steps: number;
  /** Representatives compiled through the queue. */
  objects: number;
  timeouts: number;
  /** Representatives waiting now. */
  queued: number;
}

interface Job {
  reps: THREE.Object3D[];
  next: number;
  compile: (rep: THREE.Object3D) => Promise<unknown>;
  linking: Promise<unknown>[];
  resolve: () => void;
}

export class CompilePace {
  private jobs: Job[] = [];
  private inFlight = false;
  private scheduled = false;
  readonly stats: CompilePaceStats = { jobs: 0, steps: 0, objects: 0, timeouts: 0, queued: 0 };

  constructor(
    /** Programs three has built so far (`renderer.info.programs.length`). */
    private readonly programCount: () => number,
    private readonly now: () => number = () => performance.now(),
    private readonly later: (fn: () => void) => void = (fn) => void setTimeout(fn, 0),
    /**
     * Resolves once the GPU process has executed everything submitted so far (a fence); null: no fences
     * (the step waits for its links).
     */
    private readonly caughtUp: () => Promise<void> | null = () => null,
  ) {}

  /**
   * Queue `reps`, each compiled by `compile` (which returns once its programs have linked). Resolves once
   * every one of them has; a compile that throws or rejects counts as done (three builds what is missing on
   * its first draw).
   */
  add(reps: readonly THREE.Object3D[], compile: (rep: THREE.Object3D) => Promise<unknown>): Promise<void> {
    if (!reps.length) return Promise.resolve();
    this.stats.jobs++;
    this.stats.queued += reps.length;
    return new Promise<void>((resolve) => {
      this.jobs.push({ reps: [...reps], next: 0, compile, linking: [], resolve });
      this.schedule();
    });
  }

  /** Representatives not compiled yet. */
  get queued(): number {
    return this.stats.queued;
  }

  private schedule(): void {
    if (this.scheduled || this.inFlight) return;
    this.scheduled = true;
    this.later(() => {
      this.scheduled = false;
      this.step();
    });
  }

  private step(): void {
    if (this.inFlight) return;
    const t0 = this.now();
    const wait: Promise<unknown>[] = [];
    let built = false;
    while (this.jobs.length && !built && this.now() - t0 < STEP_MS) {
      const job = this.jobs[0];
      const rep = job.reps[job.next++];
      const before = this.programCount();
      let p: Promise<unknown>;
      try {
        p = job.compile(rep);
      } catch (e) {
        p = Promise.reject(e);
      }
      const settled = p.then(
        () => undefined,
        () => undefined,
      );
      job.linking.push(settled);
      wait.push(settled);
      this.stats.objects++;
      this.stats.queued--;
      built = this.programCount() > before;
      if (job.next >= job.reps.length) {
        this.jobs.shift();
        const done = job.resolve;
        void Promise.all(job.linking).then(() => done());
      }
    }
    if (!wait.length) return;
    this.stats.steps++;
    this.inFlight = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let over = false;
    const end = (timedOut: boolean) => {
      if (over) return;
      over = true;
      if (timer !== null) clearTimeout(timer);
      if (timedOut) this.stats.timeouts++;
      this.inFlight = false;
      if (this.jobs.length) this.schedule();
    };
    timer = setTimeout(() => end(true), STEP_TIMEOUT_MS);
    void Promise.all(wait).then(() => end(false));
    if (built) void this.caughtUp()?.then(() => end(false));
  }
}

/** Poll interval (ms) of `gpuCaughtUp`. */
const FENCE_POLL_MS = 16;

/**
 * A fence after everything submitted so far, polled without blocking (`clientWaitSync` with a zero timeout only
 * checks it); resolves once it has signalled, or failed (lost context). null without fences (WebGL 1).
 */
export function gpuCaughtUp(gl: WebGL2RenderingContext): Promise<void> | null {
  if (typeof gl.fenceSync !== 'function') return null;
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  if (!sync) return null;
  gl.flush();
  return new Promise<void>((resolve) => {
    const check = () => {
      const s = gl.clientWaitSync(sync, 0, 0);
      if (s === gl.TIMEOUT_EXPIRED) {
        setTimeout(check, FENCE_POLL_MS);
        return;
      }
      gl.deleteSync(sync);
      resolve();
    };
    setTimeout(check, FENCE_POLL_MS);
  });
}
