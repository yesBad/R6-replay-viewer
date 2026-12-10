/**
 * Program gate (map load / first-use stalls). three builds a missing program inside the render that first
 * draws with it, and that draw blocks until the program is linked: on D3D (ANGLE → FXC) a lit program takes
 * 0.5–1 s, so a fresh operator, the round's destruction variants or the first decal of a kind froze the
 * whole app for seconds (real Chalet R04: frames of 8–13 s while the map loaded, 8.7 s on the first frame
 * after it, 2.4 s in the first seconds of play). With KHR_parallel_shader_compile, `compileAsync` links
 * programs on the driver's threads without blocking.
 *
 * During main-scene renders, every render item whose program (material × object kind × clip × target) is not
 * known to be linked is taken out of the render list and its object goes to one batched `compileAsync`
 * (both program keys, Engine's compileAsync); once that resolves, the item draws. Something new appears a
 * few frames late instead of stopping every frame. Readiness also comes from every `compileAsync` (the map
 * and the destruction variants are compiled ahead), so ahead-compiled content draws at once.
 *
 * Only objects under the world are gated (post-chain quads, helpers and other scenes draw as before). A
 * program that still differs when drawn (light count or render state changed since) is built by three as
 * before: the gate never makes a stall worse, it only adds a few frames' delay for something new.
 *
 * `queue`: low-priority compiles (the map's clipped programs, needed only by the overhead view), submitted a
 * few objects at a time while nothing is pending, so they never delay what is on screen.
 * Toggle: `engine.experiment({ programGate: false })`.
 */
import type * as THREE from 'three';

/** Kind bits: what three's program choice depends on besides the material (object type, attributes). */
const INSTANCED = 1;
const INSTANCE_COLOR = 2;
const SKINNED = 4;
const BATCHED = 8;
const MORPH = 16;
/** The morph kind bit (unit 121: shadow-kind variants leave morphed casters alone). */
export const MORPH_BIT = MORPH;
/** Render-state bits: one clipping plane or more; drawn to the canvas (tone mapping, sRGB) not a target. */
export const GATE_CLIP = 32;
export const GATE_CANVAS = 64;

const PENDING = 1;
const READY = 2;
/** A batch that never resolves (lost context, driver) stops holding its items back after this. */
const PENDING_TIMEOUT_MS = 20_000;
/** Link status poll interval (ms). */
const POLL_MS = 16;
/**
 * Low-priority compile batch size (objects). Building a program also takes the GPU process (ANGLE translates
 * the shader there): a batch of 12 held a frame for 2.4 s on real Chalet, so batches stay small.
 */
const QUEUE_BATCH = 4;
/**
 * Held-back (material, render key) combinations one render may start compiling (every object needing one of
 * them goes along). Creating a program costs ~15-30 ms of main-thread time, so a burst (a destruction state
 * change splitting many chunks: 23 programs held a frame for 650 ms on real Clubhouse) spreads over frames.
 */
const FRESH_BATCH = 8;

type Drawable = THREE.Object3D & {
  material: THREE.Material | THREE.Material[];
  geometry?: THREE.BufferGeometry;
};

interface ListLike {
  opaque: { object: THREE.Object3D; material: THREE.Material }[];
  transmissive: { object: THREE.Object3D; material: THREE.Material }[];
  transparent: { object: THREE.Object3D; material: THREE.Material }[];
}

/** A material drawn through an instancing variant (EngineVariants.ts) shares its original's program. */
function originalOf(m: THREE.Material): THREE.Material {
  const p = Object.getPrototypeOf(m) as THREE.Material | null;
  return p?.isMaterial === true ? p : m;
}

export function kindBits(o: THREE.Object3D): number {
  const im = o as THREE.InstancedMesh;
  let k = 0;
  if (im.isInstancedMesh) {
    k |= INSTANCED;
    if (im.instanceColor) k |= INSTANCE_COLOR;
  }
  if ((o as THREE.SkinnedMesh).isSkinnedMesh) k |= SKINNED;
  if ((o as { isBatchedMesh?: boolean }).isBatchedMesh) k |= BATCHED;
  const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
  if (g?.morphAttributes && (g.morphAttributes.position || g.morphAttributes.normal)) k |= MORPH;
  return k;
}

const isDrawable = (o: THREE.Object3D): o is Drawable =>
  !!(o as THREE.Mesh).material &&
  ((o as THREE.Mesh).isMesh === true ||
    (o as THREE.Points).isPoints === true ||
    (o as THREE.Line).isLine === true ||
    (o as THREE.Sprite).isSprite === true);

/**
 * One drawable per distinct program input under `root` (materials, object kind, geometry attribute names):
 * compiling these builds every program the tree needs, without three preparing each of thousands of objects.
 */
export function representatives(root: THREE.Object3D): THREE.Object3D[] {
  const seen = new Set<string>();
  const reps: THREE.Object3D[] = [];
  root.traverse((o) => {
    if (!isDrawable(o)) return;
    const ms = o.material;
    const ids = (Array.isArray(ms) ? ms : [ms]).map((m) => (m ? originalOf(m).id : -1)).join(',');
    const key = `${ids}|${kindBits(o)}|${Object.keys(o.geometry?.attributes ?? {}).join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    reps.push(o);
  });
  return reps;
}

/** A stand-in root whose traversal visits a list of objects (one `compileAsync` for many). */
export function batchRoot(objects: THREE.Object3D[], make: () => THREE.Object3D): THREE.Object3D {
  const root = make();
  const visit = (cb: (o: THREE.Object3D) => void) => {
    for (const o of objects) cb(o);
  };
  root.traverse = visit;
  root.traverseVisible = visit;
  return root;
}

export interface ProgramGateStats {
  enabled: boolean;
  /** Material × kind combinations waiting for their programs: main-view renders / clipped renders. */
  pending: number;
  pendingClip: number;
  /** Wall ms of the last batch (submit → linked). */
  lastBatchMs: number;
  /** Render items left out of renders since the last reset (each render counts). */
  held: number;
  /** Batches submitted / objects in them / batches that timed out. */
  batches: number;
  objects: number;
  timeouts: number;
  /** Low-priority objects still queued. */
  queued: number;
}

export type GateCompile = (root: THREE.Object3D, clip: 'both' | 'plain' | 'clip') => Promise<unknown>;

/** three's WebGLProgram, as far as waiting for its link goes. */
export interface LinkingProgram {
  /** Non-blocking with KHR_parallel_shader_compile (COMPLETION_STATUS); true at once without it. */
  isReady(): boolean;
  program?: WebGLProgram;
  /** three's first-use work (link check, uniform and attribute tables): sync GL queries. */
  getUniforms?(): unknown;
  getAttributes?(): unknown;
}

/**
 * Finish a linked program now: three's first use (link / shader logs, uniform and attribute tables) is a
 * series of synchronous queries that wait for the GPU process; 50–1,000 ms each on real Chalet while the map
 * loads. Done here (a timer task, as each program links), the first draw does not pay it.
 */
function finish(p: LinkingProgram): void {
  try {
    p.getUniforms?.();
    p.getAttributes?.();
  } catch {
    /* a broken program reports its error on its first draw, as before */
  }
}

const waiting: { progs: LinkingProgram[]; resolve: () => void }[] = [];
/** Finish programs as they link (false: on their first draw, three's default). */
let finishLinked = true;
export function setFinishLinked(on: boolean): void {
  finishLinked = on;
}
let polling: ReturnType<typeof setTimeout> | null = null;

function poll(): void {
  polling = null;
  for (let i = waiting.length - 1; i >= 0; i--) {
    const w = waiting[i];
    // a destroyed program (material disposed meanwhile) has no GL program left: nothing to wait for
    w.progs = w.progs.filter((p) => {
      if (p.program === undefined) return false;
      if (!p.isReady()) return true;
      if (finishLinked) finish(p);
      return false;
    });
    if (!w.progs.length) {
      waiting.splice(i, 1);
      w.resolve();
    }
  }
  if (waiting.length) polling = setTimeout(poll, POLL_MS);
}

/** Resolves once every program in `progs` is linked (polled without blocking, like three's compileAsync). */
export function whenLinked(progs: Iterable<LinkingProgram>): Promise<void> {
  const list = [...progs];
  if (!list.length) return Promise.resolve();
  return new Promise<void>((resolve) => {
    waiting.push({ progs: list, resolve });
    if (polling === null) polling = setTimeout(poll, 0);
  });
}

/** Bumped whenever held-back content becomes drawable (caches of rendered views refresh: minimap tiles). */
export const programGateEpoch = { value: 0 };

/**
 * Unit 121: what passed the gate at each position of a render-list array (see `ProgramGate.filter`). Only
 * passes are kept: READY never goes back, so a pass with the same inputs stays a pass. The kind bits read the
 * object's type (fixed), its geometry's morph attributes and its instance colours: the geometry, its morph
 * attribute list and the instance-colour attribute are compared by identity.
 */
const morphOf = (g: THREE.BufferGeometry | null): unknown =>
  g?.morphAttributes ? (g.morphAttributes.position ?? g.morphAttributes.normal ?? null) : null;

export class PassMemo {
  private o: (THREE.Object3D | null)[] = [];
  private m: (THREE.Material | null)[] = [];
  private b: number[] = [];
  private g: (THREE.BufferGeometry | null)[] = [];
  private c: (THREE.InstancedBufferAttribute | null)[] = [];
  /** The geometry's morph attributes (position or normal) when it passed: added in place, they change the kind. */
  private p: unknown[] = [];

  hit(i: number, o: THREE.Object3D, m: THREE.Material, bits: number): boolean {
    const g = (o as THREE.Mesh).geometry ?? null;
    return (
      this.o[i] === o &&
      this.m[i] === m &&
      this.b[i] === bits &&
      this.g[i] === g &&
      this.c[i] === ((o as THREE.InstancedMesh).instanceColor ?? null) &&
      this.p[i] === morphOf(g)
    );
  }

  set(i: number, ok: boolean, o: THREE.Object3D, m: THREE.Material, bits: number): void {
    // filled in order: a gap (an earlier position past the end) cannot happen, but keep the arrays dense
    while (this.o.length < i) this.push(null, null, -1, null, null, null);
    if (!ok) {
      this.store(i, null, null, -1, null, null, null);
      return;
    }
    const g = (o as THREE.Mesh).geometry ?? null;
    this.store(i, o, m, bits, g, (o as THREE.InstancedMesh).instanceColor ?? null, morphOf(g));
  }

  truncate(n: number): void {
    if (this.o.length <= n) return;
    this.o.length = n;
    this.m.length = n;
    this.b.length = n;
    this.g.length = n;
    this.c.length = n;
    this.p.length = n;
  }

  private push(
    o: THREE.Object3D | null,
    m: THREE.Material | null,
    b: number,
    g: THREE.BufferGeometry | null,
    c: THREE.InstancedBufferAttribute | null,
    p: unknown,
  ): void {
    this.o.push(o);
    this.m.push(m);
    this.b.push(b);
    this.g.push(g);
    this.c.push(c);
    this.p.push(p);
  }

  private store(
    i: number,
    o: THREE.Object3D | null,
    m: THREE.Material | null,
    b: number,
    g: THREE.BufferGeometry | null,
    c: THREE.InstancedBufferAttribute | null,
    p: unknown,
  ): void {
    if (i === this.o.length) {
      this.push(o, m, b, g, c, p);
      return;
    }
    this.o[i] = o;
    this.m[i] = m;
    this.b[i] = b;
    this.g[i] = g;
    this.c[i] = c;
    this.p[i] = p;
  }
}

interface FreshItem {
  o: THREE.Object3D;
  m: THREE.Material;
  k: number;
}

export class ProgramGate {
  enabled = true;
  private state = new WeakMap<THREE.Material, Map<number, number>>();
  private fresh: FreshItem[] = [];
  /** Pending combinations of main-view renders (no clipping plane) / of clipped renders. */
  private pendingMain = 0;
  private pendingClip = 0;
  private queue: { objs: THREE.Object3D[]; bits: number }[] = [];
  /** Unit 121: per render list, what passed at each position of its three arrays in its last render. */
  private memos = new WeakMap<ListLike, [PassMemo, PassMemo, PassMemo]>();
  private queued = 0;
  private inFlight = 0;
  /** performance.now() before which the low-priority queue waits. */
  private queueAfter = Number.NEGATIVE_INFINITY;
  readonly stats: ProgramGateStats = {
    enabled: true,
    pending: 0,
    pendingClip: 0,
    held: 0,
    batches: 0,
    objects: 0,
    timeouts: 0,
    queued: 0,
    lastBatchMs: 0,
  };

  constructor(
    /** Is `o` gated (under the world)? */
    private readonly gated: (o: THREE.Object3D) => boolean,
    /** Compile `root`'s programs (Engine's two-key compileAsync); resolves when linked. */
    private readonly compile: GateCompile,
    private readonly makeRoot: () => THREE.Object3D,
    /** Does `o` appear in cached views (minimap tiles)? Only those bump programGateEpoch when they become drawable. */
    private readonly viewed: (o: THREE.Object3D) => boolean = () => true,
  ) {}

  /** Main-view combinations waiting for their programs (the loading screen waits for 0). */
  get pending(): number {
    return this.enabled ? this.pendingMain : 0;
  }

  /** Is the program of `o` drawn with `material` in render state `bits` known to be linked? */
  isReady(o: THREE.Object3D, material: THREE.Material, bits: number): boolean {
    return this.state.get(originalOf(material))?.get(kindBits(o) | bits) === READY;
  }

  private entry(m: THREE.Material): Map<number, number> {
    let s = this.state.get(m);
    if (!s) {
      s = new Map();
      this.state.set(m, s);
    }
    return s;
  }

  private setReady(m: THREE.Material, k: number, o: THREE.Object3D): void {
    const s = this.entry(m);
    if (s.get(k) === PENDING) {
      if (k & GATE_CLIP) this.pendingClip--;
      else this.pendingMain--;
      if (this.viewed(o)) programGateEpoch.value++;
    }
    s.set(k, READY);
  }

  private syncStats(): void {
    this.stats.pending = this.pendingMain;
    this.stats.pendingClip = this.pendingClip;
    this.stats.queued = this.queued;
  }

  /** Mark the programs of every drawable under `root` linked for the render state `bits`. */
  markReady(root: THREE.Object3D, bits: number): void {
    root.traverse((o) => {
      if (!isDrawable(o)) return;
      const k = kindBits(o) | bits;
      const ms = o.material;
      for (const m of Array.isArray(ms) ? ms : [ms]) if (m) this.setReady(originalOf(m), k, o);
    });
    this.syncStats();
  }

  /**
   * Unit 130: hold the programs of `objects` (their materials × kind, for each render state in `bits`) as
   * pending without compiling them: the objects stay out of those renders, and the gate does not compile them
   * itself, until a compile of the same programs marks them linked (`markReady`, from Engine's compileAsync /
   * compilePrograms). A caller that paces its own compiles uses this so the gate does not build them all at
   * once. Combinations already pending or linked are left alone. Returns the release: what is still held goes
   * back to the gate (compiled on its next draw, as before).
   */
  hold(objects: readonly THREE.Object3D[], bits: readonly number[]): () => void {
    if (!this.enabled) return () => undefined;
    const held: { m: THREE.Material; k: number }[] = [];
    for (const o of objects) {
      if (!isDrawable(o)) continue;
      const ms = o.material;
      for (const x of Array.isArray(ms) ? ms : [ms]) {
        if (!x) continue;
        const m = originalOf(x);
        for (const b of bits) {
          const k = kindBits(o) | b;
          const s = this.entry(m);
          if (s.has(k)) continue;
          s.set(k, PENDING);
          if (k & GATE_CLIP) this.pendingClip++;
          else this.pendingMain++;
          held.push({ m, k });
        }
      }
    }
    this.syncStats();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const { m, k } of held) {
        const s = this.state.get(m);
        if (s?.get(k) !== PENDING) continue;
        s.delete(k);
        if (k & GATE_CLIP) this.pendingClip--;
        else this.pendingMain--;
      }
      this.syncStats();
    };
  }

  /**
   * After three built a render list of the main scene (before it draws): leave out items whose program is
   * not linked yet. `bits`: the render's state (GATE_CLIP / GATE_CANVAS). `memo` (unit 121, `renderWrap`):
   * an item that passed in the previous render of this list at the same position, with the same object,
   * material, render state, geometry and instance colours, passes again without the lookups (a linked
   * program stays linked).
   */
  filter(list: ListLike, bits: number, memo = false): void {
    if (!this.enabled) return;
    let m = memo ? this.memos.get(list) : undefined;
    if (memo && !m) {
      m = [new PassMemo(), new PassMemo(), new PassMemo()];
      this.memos.set(list, m);
    }
    this.filterArr(list.opaque, bits, m?.[0]);
    this.filterArr(list.transmissive, bits, m?.[1]);
    this.filterArr(list.transparent, bits, m?.[2]);
  }

  private filterArr(arr: ListLike['opaque'], bits: number, memo: PassMemo | undefined): void {
    let w = 0;
    const n = arr.length;
    for (let i = 0; i < n; i++) {
      const it = arr[i];
      const o = it.object;
      const m = it.material;
      let ok: boolean;
      if (memo?.hit(i, o, m, bits)) ok = true;
      else {
        ok = this.pass(o, m, bits);
        if (memo) memo.set(i, ok, o, m, bits);
      }
      if (ok) arr[w++] = it;
    }
    // positions past the list's end: not kept (no references to objects drawn no more)
    memo?.truncate(n);
    if (w !== n) {
      this.stats.held += n - w;
      arr.length = w;
    }
  }

  private pass(o: THREE.Object3D, material: THREE.Material, bits: number): boolean {
    const m = originalOf(material);
    const k = kindBits(o) | bits;
    const v = this.state.get(m)?.get(k);
    if (v === READY) return true;
    if (v === PENDING) return false;
    const s = this.entry(m);
    if (!this.gated(o)) {
      s.set(k, READY);
      return true;
    }
    s.set(k, PENDING);
    if (k & GATE_CLIP) this.pendingClip++;
    else this.pendingMain++;
    this.fresh.push({ o, m, k });
    this.syncStats();
    return false;
  }

  /** After a render: compile what the render left out (one batch), or the next low-priority objects. */
  flush(): void {
    if (this.fresh.length) {
      // the first FRESH_BATCH combinations; the rest stay held for the next renders
      const keys = new Set<string>();
      const items: FreshItem[] = [];
      const rest: FreshItem[] = [];
      for (const x of this.fresh) {
        const key = `${x.m.id}|${x.k}`;
        if (keys.has(key) || keys.size < FRESH_BATCH) {
          keys.add(key);
          items.push(x);
        } else rest.push(x);
      }
      this.fresh = rest;
      // only the program key the render needed (the other one compiles later, when that view draws it or
      // through the low-priority queue)
      for (const clip of [false, true]) {
        const part = items.filter((x) => !!(x.k & GATE_CLIP) === clip);
        if (!part.length) continue;
        this.submit([...new Set(part.map((x) => x.o))], clip ? 'clip' : 'plain', () => {
          for (const x of part) this.setReady(x.m, x.k, x.o);
        });
      }
    }
    // low-priority work only while nothing on screen waits and the driver is not busy with a batch
    if (
      this.queue.length &&
      this.pendingMain + this.pendingClip === 0 &&
      this.inFlight === 0 &&
      performance.now() >= this.queueAfter
    ) {
      const head = this.queue[0];
      const taken = head.objs.splice(0, QUEUE_BATCH);
      this.queued -= taken.length;
      if (!head.objs.length) this.queue.shift();
      // a disposed map's meshes have left their parent (root.clear()): nothing to compile for them
      const objs = taken.filter((o) => o.parent !== null);
      if (objs.length) this.submit(objs, head.bits & GATE_CLIP ? 'clip' : 'plain', () => undefined);
    }
    this.syncStats();
  }

  /**
   * Compile the programs of `objects` (see `representatives`) for render state `bits` later, a few at a
   * time while nothing is pending, not before `delayMs` from now (the queue as a whole waits). Until then, an
   * item drawn in that state is compiled like a new one.
   */
  enqueue(objects: THREE.Object3D[], bits: number, delayMs = 0): void {
    if (!objects.length) return;
    if (delayMs > 0) this.queueAfter = Math.max(this.queueAfter, performance.now() + delayMs);
    this.queue.push({ objs: [...objects], bits });
    this.queued += objects.length;
    this.syncStats();
  }

  /**
   * Compile `objs` (Engine's compileAsync marks what it linked); `after` runs once it resolved, failed or
   * timed out: whatever is still missing is built by three on its next draw.
   */
  private submit(objs: THREE.Object3D[], which: 'both' | 'plain' | 'clip', after: () => void) {
    this.stats.batches++;
    this.stats.objects += objs.length;
    this.inFlight++;
    const t0 = performance.now();
    let settled = false;
    const done = (timedOut: boolean) => {
      if (settled) return;
      settled = true;
      this.inFlight--;
      if (timedOut) this.stats.timeouts++;
      this.stats.lastBatchMs = Math.round(performance.now() - t0);
      after();
      this.syncStats();
    };
    const timer = setTimeout(() => done(true), PENDING_TIMEOUT_MS);
    let p: Promise<unknown>;
    try {
      p = this.compile(batchRoot(objs, this.makeRoot), which);
    } catch {
      p = Promise.resolve();
    }
    const end = () => {
      clearTimeout(timer);
      done(false);
    };
    p.then(end, end);
  }
}
