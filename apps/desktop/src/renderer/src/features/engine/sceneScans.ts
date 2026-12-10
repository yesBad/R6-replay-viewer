/**
 * Scene-change events for the periodic scene scans (unit 106, switch `scanEvents`).
 *
 * Two scans walked the whole scene on a timer: the lighting rig's hook scan (lighting.ts `scanObjects`, every
 * 100 ms: lit materials of new objects outside the map get the lighting hook and receive the sun shadow) and
 * the instancing-variant rescan (EngineVariants.ts, every 500 ms: which materials are drawn by both instanced
 * and plain meshes). On real Chalet R04 (about 7,900 objects) they cost 1–2 ms and 4–11 ms per run, as
 * frame spikes, while the scene rarely changed between runs.
 *
 * With the switch on:
 *  - every `Object3D.add` / `attach` / `remove` (three's methods, wrapped once on the prototype; `clear` and
 *    `removeFromParent` go through them) is reported to the listeners here;
 *  - the hook scan visits only the subtrees added since its last run (`AddedRoots`). It marks each object it
 *    visits (`userData.r6Lit`), so a full walk finds nothing more than the objects added since: the same
 *    objects get hooked, at the same scan time;
 *  - the variant rescan runs when an instanced mesh, or a mesh using a material an instanced mesh uses, was
 *    added or removed (`InstancedChangeWatch`), still at most every 500 ms.
 * Material swaps on objects already in the scene are not add / remove events, so both still do a full scan
 * every `SAFETY_SCAN_MS`. Off: the timers as before.
 */
import * as THREE from 'three';

export const SCAN_EVENTS_DEFAULT = true;
export const scanFlags = { events: SCAN_EVENTS_DEFAULT };

/** Full scans still run this often with events on (objects whose materials change in place). */
export const SAFETY_SCAN_MS = 2000;

type Listener = (parent: THREE.Object3D, child: THREE.Object3D, added: boolean) => void;

const listeners = new Set<Listener>();
let installed = false;

/** Adds / removes reported since the page loaded (stats). */
export const sceneChangeStats = { adds: 0, removes: 0 };

function notify(parent: THREE.Object3D, child: THREE.Object3D, added: boolean): void {
  if (added) sceneChangeStats.adds++;
  else sceneChangeStats.removes++;
  for (const fn of listeners) {
    try {
      fn(parent, child, added);
    } catch (e) {
      console.error('[sceneScans] listener', e);
    }
  }
}

type AnyFn = (this: THREE.Object3D, ...objs: THREE.Object3D[]) => THREE.Object3D;

/** Wrap three's add / attach / remove once (no-op wrappers while nobody listens). */
function install(): void {
  if (installed) return;
  installed = true;
  const proto = THREE.Object3D.prototype as unknown as Record<'add' | 'remove' | 'attach', AnyFn>;
  const add = proto.add;
  const attach = proto.attach;
  const remove = proto.remove;
  proto.add = function (this: THREE.Object3D, ...objs: THREE.Object3D[]) {
    // several at once: three calls `this.add` for each (back through here)
    if (objs.length !== 1 || listeners.size === 0) return add.apply(this, objs);
    const o = objs[0];
    const r = add.call(this, o);
    if (o?.parent === this) notify(this, o, true);
    return r;
  };
  proto.attach = function (this: THREE.Object3D, ...objs: THREE.Object3D[]) {
    if (listeners.size === 0) return attach.apply(this, objs);
    const o = objs[0];
    const r = attach.apply(this, objs);
    if (o?.parent === this) notify(this, o, true);
    return r;
  };
  proto.remove = function (this: THREE.Object3D, ...objs: THREE.Object3D[]) {
    if (objs.length !== 1 || listeners.size === 0) return remove.apply(this, objs);
    const o = objs[0];
    const was = o?.parent === this;
    const r = remove.call(this, o);
    if (was && o.parent !== this) notify(this, o, false);
    return r;
  };
}

/** Call `fn` for every add / remove of an object anywhere. Returns the unsubscribe function. */
export function onSceneChange(fn: Listener): () => void {
  install();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** `o` is `root` or below it, and no object on the way up (`o` included) is one of `skip`. */
export function isUnder(
  o: THREE.Object3D | null,
  root: THREE.Object3D,
  skip?: readonly (THREE.Object3D | null | undefined)[],
): boolean {
  for (let p = o; p; p = p.parent) {
    if (skip) for (const s of skip) if (s && p === s) return false;
    if (p === root) return true;
  }
  return false;
}

/** Most added roots kept between two scans; beyond it the next scan walks the whole scene. */
const MAX_PENDING = 4096;

/**
 * Subtrees added since the last `take` (lighting.ts hook scan). `take` returns null when the scan must walk the
 * whole scene instead: events off, its first run, an overflow, or `SAFETY_SCAN_MS` since the last full walk.
 */
export class AddedRoots {
  private pending: THREE.Object3D[] = [];
  private overflow = true;
  private lastFull = Number.NEGATIVE_INFINITY;
  private off: (() => void) | null = null;
  readonly stats = { full: 0, partial: 0, roots: 0 };

  private listen(): void {
    this.off ??= onSceneChange((_parent, child, added) => {
      if (!added || this.overflow) return;
      if (this.pending.length >= MAX_PENDING) {
        this.overflow = true;
        this.pending.length = 0;
        return;
      }
      this.pending.push(child);
    });
  }

  /**
   * The added roots now in `scene` and not under any of `skip` (their whole subtree is new to the scan), or
   * null for a full walk.
   */
  take(scene: THREE.Object3D, skip: readonly (THREE.Object3D | null | undefined)[], now = performance.now()) {
    if (!scanFlags.events) {
      this.dispose();
      this.overflow = true;
      return null;
    }
    this.listen();
    if (this.overflow || now - this.lastFull >= SAFETY_SCAN_MS) {
      this.overflow = false;
      this.pending.length = 0;
      this.lastFull = now;
      this.stats.full++;
      return null;
    }
    const out: THREE.Object3D[] = [];
    for (const o of this.pending) if (isUnder(o, scene, skip)) out.push(o);
    this.pending.length = 0;
    this.stats.partial++;
    this.stats.roots += out.length;
    return out;
  }

  dispose(): void {
    this.off?.();
    this.off = null;
    this.pending.length = 0;
    this.overflow = true; // nothing is recorded from now on: a later take() walks everything
  }
}

/**
 * Whether the instancing variants need a rescan (EngineVariants.ts): an instanced mesh, or a mesh using one of
 * the materials instanced meshes used at the last scan (`reset`), was added to or removed from `scene`.
 */
export class InstancedChangeWatch {
  dirty = false;
  private mats: ReadonlySet<THREE.Material> = new Set();
  private off: (() => void) | null = null;

  constructor(private readonly scene: THREE.Object3D) {}

  /** After a scan: the materials instanced meshes use now. Starts listening (events on). */
  reset(instMats: ReadonlySet<THREE.Material>): void {
    this.mats = instMats;
    this.dirty = false;
    this.off ??= onSceneChange((parent, child) => {
      // recorded with the switch off too: turned back on, a change made meanwhile still rescans within RESCAN_MS
      if (this.dirty) return;
      if (!isUnder(parent, this.scene)) return;
      if (this.relevant(child)) this.dirty = true;
    });
  }

  private relevant(root: THREE.Object3D): boolean {
    let hit = false;
    const visit = (o: THREE.Object3D) => {
      if (hit) return;
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) {
        if ((mesh as THREE.InstancedMesh).isInstancedMesh) hit = true;
        else {
          const m = mesh.material;
          if (Array.isArray(m)) {
            for (const x of m) if (this.mats.has(x)) hit = true;
          } else if (m && this.mats.has(m)) hit = true;
        }
      }
      for (const c of o.children) visit(c);
    };
    visit(root);
    return hit;
  }

  dispose(): void {
    this.off?.();
    this.off = null;
  }
}
