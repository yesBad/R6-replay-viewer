/**
 * Clip-plane programs for what is drawn outside the map (unit 46). The overhead view draws the scene with
 * one clipping plane, which is a separate program per material. The map compiles both variants at load
 * (Engine's `compileAsync`). Characters, weapons, gadgets, decals and effects used to get theirs from the
 * tactical minimap, which drew everything clipped each time it rendered: one by one, blocking, inside
 * minimap renders. The minimap now cuts the floor with its near plane (no clipping plane, no program
 * switches), so those programs would all compile at once on the first switch to the overhead view (real
 * Outback R02: 38 programs in one 6.6 s frame).
 *
 * Instead, every `WARM_MS`, visible objects under the world (map excluded) whose program inputs (materials,
 * object type, geometry attributes) were not seen before are compiled through `renderer.compileAsync`:
 * both program keys, linked in parallel; nothing waits on them. This runs after each frame and, separately,
 * right before each minimap render, while what only the tactical views show (section caps) is visible.
 */
import type * as THREE from 'three';

const WARM_MS = 500;

export interface ClipWarmStats {
  /** Objects compiled ahead (one compileAsync each). */
  compiled: number;
  /** Distinct program inputs seen. */
  keys: number;
  /** Renders of other views (the minimap) drawn with the clipping plane (ClipUse). */
  clippedRenders: number;
  /** What last asked for one: material name or type, id, object type, (instanced), object name. */
  lastNew: string;
}

type Drawable = THREE.Mesh | THREE.Points | THREE.Line | THREE.Sprite;

const drawable = (o: THREE.Object3D): o is Drawable =>
  !!(o as THREE.Mesh).material &&
  ((o as THREE.Mesh).isMesh === true ||
    (o as THREE.Points).isPoints === true ||
    (o as THREE.Line).isLine === true ||
    (o as THREE.Sprite).isSprite === true);

const attrKeys = new WeakMap<THREE.BufferGeometry, string>();

/** What three's program choice depends on besides the materials and the render state. */
function keyOf(o: Drawable): string {
  const m = o.material;
  const ids = Array.isArray(m) ? m.map((x) => x.id).join(',') : String(m.id);
  const g = o.geometry as THREE.BufferGeometry | undefined;
  let attrs = '';
  if (g) {
    let a = attrKeys.get(g);
    if (a === undefined) {
      a = `${Object.keys(g.attributes).sort().join(',')}|${Object.keys(g.morphAttributes).join(',')}`;
      attrKeys.set(g, a);
    }
    attrs = a;
  }
  // `type` alone does not tell them apart (an InstancedMesh's type is 'Mesh')
  const im = o as THREE.InstancedMesh;
  const kind = im.isInstancedMesh ? (im.instanceColor ? 'IC' : 'I') : '';
  const batched = (o as { isBatchedMesh?: boolean }).isBatchedMesh ? 'B' : '';
  return `${ids}|${o.type}${kind}${batched}|${attrs}`;
}

/** A material drawn through an instancing variant (EngineVariants.ts) counts as its original. */
function originalOf(m: THREE.Material): THREE.Material {
  const p = Object.getPrototypeOf(m) as THREE.Material | null;
  return p?.isMaterial === true ? p : m;
}

/**
 * Which materials another view (the minimap) has drawn with the clipping plane, per instanced / not. A
 * program is only finished on its first draw (ANGLE), so the clipped programs compiled ahead still cost
 * a stall the first time the overhead view draws them; the minimap used to pay it, a little at a time,
 * by drawing everything clipped. It now draws clipped only when `track` says something it showed (or
 * left out only for being outside its frustum) was never drawn clipped, and then at once, in the same
 * frame (minimapRender.ts).
 */
export class ClipUse {
  private drawn = new WeakMap<THREE.Material, number>();
  /** What the last `track` that returned true found (see ClipWarmStats.lastNew). */
  reason = '';

  /** Forget everything (a new map). */
  reset(): void {
    this.drawn = new WeakMap();
  }

  /**
   * After another view's scene render: with the clipping plane (`clipped`), mark what it drew; without,
   * true when something it drew, or `hidden`, was never drawn clipped. `linked` (the program gate): only
   * programs already linked count, so the clipped draw finishes programs and never compiles any itself
   * (those compile in the background and count once linked).
   */
  track(
    list: THREE.WebGLRenderList,
    clipped: boolean,
    hidden: readonly THREE.Object3D[],
    linked?: (o: THREE.Object3D, m: THREE.Material) => boolean,
  ): boolean {
    const drawn = this.drawn;
    const seen = (o: THREE.Object3D, m: THREE.Material): boolean => {
      const k = originalOf(m);
      const bit = (o as THREE.InstancedMesh).isInstancedMesh === true ? 2 : 1;
      const v = drawn.get(k) ?? 0;
      if (v & bit) return true;
      if (!clipped && linked && !linked(o, m)) return true;
      if (clipped) drawn.set(k, v | bit);
      else this.reason = `${k.name || k.type}#${k.id} ${o.type}${bit === 2 ? ' (instanced)' : ''} ${o.name}`;
      return clipped;
    };
    for (const items of [list.opaque, list.transmissive, list.transparent])
      for (const it of items) if (!seen(it.object, it.material)) return true;
    if (!clipped)
      for (const o of hidden) {
        const m = (o as THREE.Mesh).material;
        for (const x of Array.isArray(m) ? m : [m]) if (!seen(o, x)) return true;
      }
    return false;
  }
}

/** Unit 121: the program inputs an object had when its key was last taken (see `ClipWarm.tick`). */
interface Seen {
  m: THREE.Material;
  g: THREE.BufferGeometry | undefined;
  c: THREE.InstancedBufferAttribute | null;
}

export class ClipWarm {
  private keys = new Set<string>();
  /**
   * Unit 121 (`renderWrap`): objects whose key is in `keys`, with the inputs it was built from. An object with
   * the same (single) material, geometry and instance colours has the same key: no key string is built for it.
   */
  private seen = new WeakMap<THREE.Object3D, Seen>();
  /** Unit 121: skip objects already seen with the same inputs (`renderWrap`). */
  memo = true;
  private last = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  readonly stats: ClipWarmStats = { compiled: 0, keys: 0, clippedRenders: 0, lastNew: '' };

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    /**
     * Hand the fresh objects to a low-priority compile queue instead (the program gate's, which compiles
     * them while nothing on screen waits for a program); false: compile them now.
     */
    private readonly defer?: (objs: THREE.Object3D[]) => boolean,
  ) {}

  /** A new map (or none): forget what was seen. */
  reset(): void {
    this.keys.clear();
    this.seen = new WeakMap();
  }

  /**
   * `world`: the replay-frame root; `skip`: the map root (pre-compiled by the map system); `slot`: 0 after
   * frames, 1 before other views' renders (throttled separately).
   */
  tick(
    now: number,
    world: THREE.Object3D,
    skip: THREE.Object3D | null | undefined,
    camera: THREE.Camera,
    slot: 0 | 1 = 0,
  ): void {
    if (now - this.last[slot] < WARM_MS) return;
    this.last[slot] = now;
    const keys = this.keys;
    const seen = this.seen;
    const memo = this.memo;
    const fresh: Drawable[] = [];
    const visit = (o: THREE.Object3D) => {
      if (!o.visible || o === skip) return;
      if (drawable(o)) {
        const m = o.material;
        const g = o.geometry as THREE.BufferGeometry | undefined;
        const c = (o as THREE.InstancedMesh).instanceColor ?? null;
        const s = memo && !Array.isArray(m) ? seen.get(o) : undefined;
        if (!s || s.m !== m || s.g !== g || s.c !== c) {
          const k = keyOf(o);
          if (!keys.has(k)) {
            keys.add(k);
            fresh.push(o);
          }
          if (memo && !Array.isArray(m)) seen.set(o, { m, g, c });
        }
      }
      const ch = o.children;
      for (let i = 0; i < ch.length; i++) visit(ch[i]);
    };
    for (const c of world.children) visit(c);
    this.stats.keys = keys.size;
    this.stats.compiled += fresh.length;
    if (!fresh.length || this.defer?.(fresh)) return;
    for (const o of fresh) this.renderer.compileAsync(o, camera, this.scene).catch(() => undefined);
  }
}
