/**
 * Scene warm-up (unit 94): the last pass before the loading screen reveals the scene. The program gate only
 * learns about programs from render lists, so what the first view did not draw (operators off screen or at
 * another LOD, gadgets and decals not deployed yet, the overhead view's and minimap's clipped variants, the
 * first-person viewmodel of other players) used to compile on its first draw in play: a few frames late at
 * best (the gate holds it back), a GPU-process stall of 0.1–9 s at worst (real Chalet R04 without it: 56
 * programs in the first 10 s of play, 10 on the first switch to the third-person view).
 *
 * `sweep()`, once the map's lighting is in:
 *   1. compiles one representative per program input (EngineProgramGate `representatives`) of everything
 *      under the world (map, operators at every LOD, gadgets, decals, effects, tactical markers and caps) and
 *      of the first-person viewmodel (a scene child), for the main view's key. Programs that exist are found
 *      in three's cache (CPU only); what changed since the map system compiled is built here;
 *   2. uploads the textures of those trees that are not on the GPU yet (`renderer.initTexture`, a few ms per
 *      task), so a first look at an operator does not upload its textures;
 *   3. compiles the clipped key (one clipping plane: minimap tiles, the overhead view's first frame and floor
 *      cuts) of everything under the world, together with what compilePrograms `clipped: 'load'` queued
 *      under the loading screen (the map, gadget templates, decals): held until here, so it does not compete
 *      with the map's first frames for the GPU process. Work queued later while loading compiles at once.
 *      The viewmodel is never drawn clipped.
 * Each step goes in batches, COMPILE_BUDGET_MS of them per task (the loading screen keeps animating), and
 * waits until its programs are linked; everything compiled is marked ready in the program gate (Engine's
 * compileKeys), so it draws at once.
 *
 * When the loading screen comes or goes (`close()`, Engine: ./warmups.ts `onWarmupLoading`), a sweep still
 * running stops where it is (what it did not reach
 * compiles on first draw, through the program gate, as before) and what is left of the clipped queue goes to
 * the program gate's low-priority queue (a few at a time while nothing is pending, as `clipped: 'later'`):
 * nothing of the sweep competes with play. Clipped work queued without a loading screen, or in a load that
 * gets no sweep (`release()`: lost context), goes there at once.
 *
 * Run by the scene gate once the map, its lighting and the operators are in (loading/session.ts → Engine
 * `warmScene`). What it has left is the `scene` warm-up (`pending`: representatives and textures before
 * step 3, at least 1 while it runs), the clipped queue the `clip` warm-up (./warmups.ts): counts that move as
 * batches link, so a long sweep is not taken for a stuck one.
 * Switch: `engine.experiment({ sceneWarm: false })` (./warmFlags.ts).
 */
import * as THREE from 'three';
import { batchRoot, type GateCompile, representatives } from './EngineProgramGate';
import { warmupState } from './warmups';

/** Representatives per compile batch (one `renderer.compile`). */
const CHUNK = 16;
/**
 * Main-thread ms of compile batches per task: a representative whose programs exist costs microseconds (three's
 * cache), a new program 15–30 ms. Batches go out until the budget is spent, then the next task: behind the
 * overlay the engine draws a slow frame between two tasks, so a fixed one batch per task took one frame per
 * 16 representatives (real Chalet R04, 1,600 representatives: past the scene gate's 30 s cap).
 */
const COMPILE_BUDGET_MS = 12;
/**
 * Batches compiling at once. Every program sent queues its shaders in the GPU process (ANGLE translates them
 * there), and a synchronous GL call of the main thread (a frame's read-back, a link check) waits behind that
 * queue; this bounds it to a few batches while the driver still links them in parallel. Cached batches
 * resolve at once, so this only paces new programs.
 */
const MAX_IN_FLIGHT = 4;
/** Main-thread ms of texture uploads per task. */
const TEXTURE_BUDGET_MS = 12;

export interface SceneWarmStats {
  sweeps: number;
  /** Representatives compiled by the last sweep for the main view: map / rest of the world / viewmodel. */
  map: number;
  world: number;
  viewmodel: number;
  /** The same per world child (the map under its own name or `map`). */
  byRoot: Record<string, number>;
  /** Programs before the last sweep / after its main-view step / after it (renderer.info.programs). */
  programsBefore: number;
  programsPlain: number;
  programsAfter: number;
  /** Textures uploaded ahead by the last sweep. */
  textures: number;
  /** Representatives compiled clipped since the engine started, and handed to the program gate's queue. */
  clip: number;
  handedOff: number;
  /** Wall ms of the last sweep's steps: main-view compile + link (world, map), textures, clipped queue. */
  compileMs: number;
  textureMs: number;
  mapMs: number;
  clipMs: number;
}

const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

const TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap',
  'bumpMap',
  'displacementMap',
  'lightMap',
  'specularMap',
  'envMap',
] as const;

/** Textures of the materials under `root` that are not on the GPU yet (and can be: their image is in). */
export function pendingTextures(root: THREE.Object3D, renderer: THREE.WebGLRenderer): THREE.Texture[] {
  const seen = new Set<THREE.Texture>();
  const out: THREE.Texture[] = [];
  const add = (t: unknown) => {
    const tex = t as THREE.Texture | null | undefined;
    if (!tex?.isTexture || seen.has(tex)) return;
    seen.add(tex);
    if ((tex as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture) return;
    if (tex.version === 0) return; // image not in yet: uploads when it arrives
    const props = renderer.properties.get(tex) as { __version?: number };
    if (props.__version === tex.version) return;
    out.push(tex);
  };
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m) return;
    for (const mat of Array.isArray(m) ? m : [m]) {
      if (!mat) continue;
      const rec = mat as unknown as Record<string, unknown>;
      for (const k of TEXTURE_SLOTS) add(rec[k]);
      const u = (mat as THREE.ShaderMaterial).uniforms;
      if (u) for (const v of Object.values(u)) add(v?.value);
    }
  });
  return out;
}

export class SceneWarm {
  readonly stats: SceneWarmStats = {
    sweeps: 0,
    map: 0,
    world: 0,
    viewmodel: 0,
    byRoot: {},
    programsBefore: 0,
    programsPlain: 0,
    programsAfter: 0,
    textures: 0,
    clip: 0,
    handedOff: 0,
    compileMs: 0,
    textureMs: 0,
    mapMs: 0,
    clipMs: 0,
  };
  private running: Promise<void> | null = null;
  private runningGen = 0;
  /** A sweep runs (set before its first batch goes out, which is synchronous). */
  private sweeping = false;
  private again = false;
  /** Representatives and textures the running sweep has left before its clipped step. */
  private left = 0;
  /** Representatives waiting for their clipped key; compiled once `open` (the sweep's last step). */
  private clipQueue: THREE.Object3D[] = [];
  private clipQueued = new Set<THREE.Object3D>();
  private clipBusy = 0;
  private open = false;
  /** No sweep in this load (`release()`): queued clipped work goes to the program gate at once. */
  private bypass = false;
  private draining: Promise<void> | null = null;
  /** Bumped by `close()`: a sweep of an older generation stops. */
  private gen = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly world: THREE.Object3D,
    /** The map's root (counted on its own in the stats). */
    private readonly mapRoot: () => THREE.Object3D | null | undefined,
    /** Engine's two-key compile (marks the program gate once linked). */
    private readonly compile: GateCompile,
    /** What the clipped queue has left when the loading screen goes (Engine: the program gate's queue). */
    private readonly handOff: (objs: THREE.Object3D[]) => void,
  ) {}

  /** Representatives queued or compiling for their clipped key (the scene gate waits for none). */
  get clipPending(): number {
    return this.clipQueue.length + this.clipBusy;
  }

  /** Work the running sweep has left before its clipped step (at least 1 while it runs; 0 once stopped). */
  get pending(): number {
    return this.sweeping && this.runningGen === this.gen ? Math.max(1, this.left) : 0;
  }

  /**
   * Compile the clipped key of `reps` with the sweep (at once if it ran: content that came in after it);
   * `first`: ahead of what is queued.
   */
  queueClip(reps: THREE.Object3D[], first = false): void {
    if (this.bypass || !warmupState.loading) {
      // no loading screen (it went while the main-view key compiled), or no sweep coming: as `later`
      this.hand(reps.filter((o) => o.parent !== null));
      return;
    }
    const fresh = reps.filter((o) => !this.clipQueued.has(o));
    for (const o of fresh) this.clipQueued.add(o);
    if (first) this.clipQueue.unshift(...fresh);
    else this.clipQueue.push(...fresh);
    if (this.open && this.clipQueue.length) void this.drainClip();
  }

  /** Take up to `n` queued representatives (those still in the scene). */
  private takeClip(n: number): THREE.Object3D[] {
    const part = this.clipQueue.splice(0, n);
    for (const o of part) this.clipQueued.delete(o);
    return part.filter((o) => o.parent !== null);
  }

  private hand(objs: THREE.Object3D[]): void {
    if (!objs.length) return;
    this.stats.handedOff += objs.length;
    this.handOff(objs);
  }

  /**
   * The loading screen came or went: stop a running sweep, hand what is queued over, and hold what comes next
   * until the next sweep.
   */
  close(): void {
    this.gen++;
    this.open = false;
    this.bypass = false;
    this.hand(this.takeClip(this.clipQueue.length));
  }

  /** No sweep in this load (lost context, gate off): what is queued, and what comes, goes as `later`. */
  release(): void {
    this.bypass = true;
    this.hand(this.takeClip(this.clipQueue.length));
  }

  /** The engine goes: stop a running sweep, drop the queue. */
  dispose(): void {
    this.gen++;
    this.open = false;
    this.bypass = true;
    this.clipQueue = [];
    this.clipQueued.clear();
  }

  /**
   * Sweep the scene (a sweep asked for while one runs runs once more after it: new content arrived; one asked
   * for after `close()` runs once the stopped one has wound down).
   */
  sweep(): Promise<void> {
    if (this.running && this.runningGen === this.gen) {
      this.again = true;
      return this.running;
    }
    const prev = this.running;
    const gen = this.gen;
    this.runningGen = gen;
    this.sweeping = true;
    this.left = 0;
    const run = async () => {
      // (no await without one: a sweep asked for right after this one must find `again` already reset)
      if (prev) await prev;
      do {
        this.again = false;
        await this.once(gen);
      } while (this.again && gen === this.gen);
    };
    const p: Promise<void> = run().finally(() => {
      if (this.running !== p) return;
      this.running = null;
      this.sweeping = false;
    });
    this.running = p;
    return p;
  }

  private programCount(): number {
    return (this.renderer.info.programs as unknown[] | null)?.length ?? 0;
  }

  /** Compile one batch of representatives; resolves once linked (or failed: built on first draw instead). */
  private compileBatch(part: THREE.Object3D[], which: 'plain' | 'clip'): Promise<unknown> {
    try {
      return this.compile(
        batchRoot(part, () => new THREE.Object3D()),
        which,
      ).catch(() => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  /**
   * Send batches from `next()` (null: no more), at most MAX_IN_FLIGHT compiling at once and COMPILE_BUDGET_MS
   * of main-thread time per task (time spent waiting is not counted). Resolves once all are linked, or as soon
   * as `alive()` turns false (what was sent links on its own). `done(n)`: a batch of n settled.
   */
  private async pump(
    next: () => THREE.Object3D[] | null,
    which: 'plain' | 'clip',
    alive: () => boolean,
    done?: (n: number) => void,
  ): Promise<void> {
    const flight = new Set<Promise<unknown>>();
    let spent = 0;
    for (;;) {
      if (!alive()) return;
      if (flight.size >= MAX_IN_FLIGHT) {
        await Promise.race(flight);
        continue;
      }
      if (spent >= COMPILE_BUDGET_MS) {
        await nextTask();
        spent = 0;
        continue;
      }
      const part = next();
      if (part === null) break;
      if (!part.length) continue;
      const c0 = performance.now();
      const p: Promise<unknown> = this.compileBatch(part, which).finally(() => {
        flight.delete(p);
        done?.(part.length);
      });
      spent += performance.now() - c0;
      flight.add(p);
    }
    if (alive()) await Promise.all(flight);
  }

  /**
   * Compile `objs` (representatives) for `which` (see `pump`); stops when the generation changes. `done(n)`:
   * n of them linked or were skipped.
   */
  compileList(
    objs: THREE.Object3D[],
    which: 'plain' | 'clip',
    gen = this.gen,
    done?: (n: number) => void,
  ): Promise<void> {
    let i = 0;
    return this.pump(
      () => {
        if (i >= objs.length) return null;
        const slice = objs.slice(i, i + CHUNK);
        i += CHUNK;
        // a disposed object (round switch meanwhile) has left its parent: nothing to compile for it
        const part = slice.filter((o) => o.parent !== null);
        if (part.length < slice.length) done?.(slice.length - part.length);
        return part;
      },
      which,
      () => gen === this.gen,
      done,
    );
  }

  /** Compile the clipped queue while open (what is queued meanwhile goes along); resolves once linked. */
  private drainClip(): Promise<void> {
    this.draining ??= this.pump(
      () => {
        if (!this.clipQueue.length) return null;
        const part = this.takeClip(CHUNK);
        this.stats.clip += part.length;
        this.clipBusy += part.length;
        return part;
      },
      'clip',
      () => this.open,
      (n) => {
        this.clipBusy -= n;
      },
    ).finally(() => {
      this.draining = null;
      // queued after the last batch went out but before this settled
      if (this.open && this.clipQueue.length) void this.drainClip();
    });
    return this.draining;
  }

  private async once(gen: number): Promise<void> {
    const s = this.stats;
    s.sweeps++;
    s.programsBefore = this.programCount();
    const t0 = performance.now();
    const vm = this.scene.children.filter((c) => c.name === 'viewmodel');
    const map = this.mapRoot();
    const roots = this.world.children.filter((r) => r !== map);
    s.byRoot = {};
    const reps = roots.flatMap((r) => {
      const list = representatives(r);
      const name = r.name || r.type;
      if (list.length) s.byRoot[name] = (s.byRoot[name] ?? 0) + list.length;
      return list;
    });
    const mapReps = map ? representatives(map) : [];
    if (mapReps.length) s.byRoot.map = mapReps.length;
    const vmReps = vm.flatMap((r) => representatives(r));
    s.map = mapReps.length;
    s.world = reps.length;
    s.viewmodel = vmReps.length;
    // their textures (the map system uploads the map's), counted from the start: the loading screen shows
    // what is left
    const textures = [...roots, ...vm].flatMap((r) => pendingTextures(r, this.renderer));
    this.left = reps.length + vmReps.length + textures.length + mapReps.length;
    const done = (n: number) => {
      if (gen === this.gen) this.left = Math.max(0, this.left - n);
    };
    // what play draws first: operators at every LOD, gadgets, markers, the viewmodel
    await this.compileList([...reps, ...vmReps], 'plain', gen, done);
    if (gen !== this.gen) return;
    s.compileMs = Math.round(performance.now() - t0);
    const t1 = performance.now();
    s.textures = 0;
    let slice = performance.now();
    for (const tex of textures) {
      try {
        this.renderer.initTexture(tex);
        s.textures++;
      } catch {
        /* uploads on its first draw instead */
      }
      done(1);
      if (performance.now() - slice > TEXTURE_BUDGET_MS) {
        await nextTask();
        if (gen !== this.gen) return;
        slice = performance.now();
      }
    }
    s.textureMs = Math.round(performance.now() - t1);
    // the map: mostly cached since the map system compiled it (what was added to it since is not)
    const t2 = performance.now();
    await this.compileList(mapReps, 'plain', gen, done);
    if (gen !== this.gen) return;
    s.mapMs = Math.round(performance.now() - t2);
    s.programsPlain = this.programCount();
    // the clipped key: the rest of the world first (the overhead view's first frame), then the map's queue
    const t3 = performance.now();
    this.queueClip(reps, true);
    this.queueClip(mapReps);
    this.open = true;
    await this.drainClip();
    s.clipMs = Math.round(performance.now() - t3);
    s.programsAfter = this.programCount();
  }
}
