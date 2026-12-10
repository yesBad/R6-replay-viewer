/**
 * Rubble under large holes (unit 134, `engine.experiment({ holeEdges })`; ESTIMATED).
 *
 * A soft wall's drywall faces and a floor's top are cut at runtime: the game breaks the cut-out part into
 * chunks that drop and lie at the foot of the wall or on the floor below. Neither the replay nor the map data
 * has them (no pieces for pieceless surfaces, unit 34; no client debris in the replay, unit 33), and the fx
 * system already draws the hit's flying chips and dust (unit 52). What is left is the rubble that stays:
 *  - which holes: blast-sized ones (radius ≥ RUBBLE_MIN_RADIUS: the shotgun breach blast, melee, Sledge,
 *    charges, grenades), not bullets or pellets;
 *  - how many: by the hole's radius, capped per surface and per round;
 *  - where: in the hole's width, at the foot of a wall on both sides (more on the far side of the hit), or on
 *    the floor under a floor hole; heights from the intact map;
 *  - what: flat chunks the thickness of the layer (2 cm drywall: gypsum, floors: splintered wood, charred
 *    near blasts), seeded by the hole, so a round always lays the same rubble;
 *  - when: from the hole's time on (they land with the fx chips; no flight).
 * All chunks of a round sit in one geometry per colour, sorted by time: showing those of `t ≤ now` is a draw
 * range, so playing and seeking cost nothing per frame.
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { SURFACE_CLASS, type SurfaceClass } from './edges';
import type { HoleRec } from './fold';
import type { SurfaceFrame } from './holes';

/** Smallest hole radius that leaves rubble (m); bullets and pellets are ≤ 0.025. */
export const RUBBLE_MIN_RADIUS = 0.3;
/** Chunks per hole: base + per metre of radius (radius capped at 1 m). */
export const RUBBLE_PER_HOLE = { base: 4, perRadius: 8 } as const;
export const RUBBLE_MAX_PER_SURFACE = 36;
export const RUBBLE_MAX = 1500;
/** Chunk sizes across (m). */
export const RUBBLE_SIZE = { min: 0.03, max: 0.13 } as const;

export type RubbleColor = 'gypsum' | 'wood' | 'charred';
export const RUBBLE_COLORS: Readonly<Record<RubbleColor, number>> = {
  gypsum: 0xbdb7aa,
  wood: 0x8a6440,
  charred: 0x4a443d,
};

export interface RubbleChunk {
  t: number;
  pos: Vec3;
  /** Width, depth, height (m). */
  size: Vec3;
  yaw: number;
  /** Small tilt about the chunk's x axis (rad). */
  tilt: number;
  color: RubbleColor;
}

export interface RubbleSurface {
  frame: SurfaceFrame;
  cls: SurfaceClass;
  holes: readonly HoleRec[];
  /** Seed of the surface (its object index). */
  seed: number;
}

/** Height of the floor under a point, looking down from `top` (null: nothing below). */
export type FloorAt = (x: number, y: number, top: number) => number | null;

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function holeSeed(surface: number, h: HoleRec): number {
  let x = Math.imul(surface + 1, 0x9e3779b1) ^ Math.round(h.t * 1000);
  for (const c of h.pos) x = Math.imul(x ^ Math.round(c * 1000), 16777619);
  return x >>> 0;
}

/** Chunks a hole of this radius leaves (0 below RUBBLE_MIN_RADIUS). */
export function rubbleCount(radius: number): number {
  if (!(radius >= RUBBLE_MIN_RADIUS)) return 0;
  return Math.round(RUBBLE_PER_HOLE.base + RUBBLE_PER_HOLE.perRadius * Math.min(radius, 1));
}

/** The rubble of a round's holed surfaces, sorted by time. Pure apart from `floorAt`. */
export function rubbleChunks(surfaces: readonly RubbleSurface[], floorAt: FloorAt): RubbleChunk[] {
  const out: RubbleChunk[] = [];
  for (const sf of surfaces) {
    const f = sf.frame;
    const flat = sf.cls !== SURFACE_CLASS.wall;
    let left = RUBBLE_MAX_PER_SURFACE;
    for (const h of sf.holes) {
      const n = Math.min(left, rubbleCount(h.radius));
      if (n <= 0) continue;
      left -= n;
      const rand = rng(holeSeed(sf.seed, h));
      const r = Math.min(h.radius, 1);
      // the hit travels along `dir`: most of the wall's chunks land on the far side
      const away = h.dir ? Math.sign(h.dir[0] * f.n[0] + h.dir[1] * f.n[1] + h.dir[2] * f.n[2]) || 1 : 1;
      const thick = Math.max(0.01, Math.min(0.04, f.thickness));
      // one floor height per side of the hole (a ray each; chunks lie within a metre of it)
      const floors = new Map<number, number | null>();
      const floorOf = (side: number): number | null => {
        let z = floors.get(side);
        if (z === undefined) {
          const top = flat ? h.pos[2] - 0.35 : h.pos[2];
          const o = flat ? 0 : 0.25 * side;
          z = floorAt(h.pos[0] + f.n[0] * o, h.pos[1] + f.n[1] * o, top);
          if (z !== null && top - z > 6) z = null;
          floors.set(side, z);
        }
        return z;
      };
      for (let k = 0; k < n; k++) {
        const a = rand();
        const b = rand();
        let x: number;
        let y: number;
        let side = 0;
        if (flat) {
          // a floor hole: the chunks fall through, spread over the hole's area
          const ang = a * Math.PI * 2;
          const d = Math.sqrt(b) * r * 1.1;
          x = h.pos[0] + Math.cos(ang) * d;
          y = h.pos[1] + Math.sin(ang) * d;
        } else {
          const along = (a - 0.5) * 1.6 * r;
          side = rand() < 0.7 ? away : -away;
          const out_ = 0.04 + b * (0.15 + 0.45 * r);
          x = h.pos[0] + f.u[0] * along + f.n[0] * side * out_;
          y = h.pos[1] + f.u[1] * along + f.n[1] * side * out_;
        }
        const z = floorOf(side);
        if (z === null) continue;
        const w = RUBBLE_SIZE.min + (RUBBLE_SIZE.max - RUBBLE_SIZE.min) * rand() ** 1.6 * (0.5 + 0.5 * r);
        const dd = w * (0.45 + 0.55 * rand());
        const ht = flat ? Math.max(0.012, thick * (0.4 + 0.6 * rand())) : thick * (0.6 + 0.4 * rand());
        const charred = (h.scorch ?? 0) > 0 && rand() < 0.3 * (h.scorch ?? 0);
        out.push({
          t: h.t,
          pos: [x, y, z + ht / 2 + 0.002],
          size: [w, dd, ht],
          yaw: rand() * Math.PI * 2,
          tilt: (rand() - 0.5) * 0.5,
          color: charred ? 'charred' : sf.cls === SURFACE_CLASS.floor ? 'wood' : 'gypsum',
        });
        if (out.length >= RUBBLE_MAX) break;
      }
      if (out.length >= RUBBLE_MAX) break;
    }
    if (out.length >= RUBBLE_MAX) break;
  }
  return sortRubble(out);
}

/** Chunks in time order (stable). */
export function sortRubble(chunks: readonly RubbleChunk[]): RubbleChunk[] {
  return chunks
    .map((c, i) => ({ c, i }))
    .sort((p, q) => p.c.t - q.c.t || p.i - q.i)
    .map(({ c }) => c);
}

/** Number of chunks with t ≤ now in a time-sorted list. */
export function shownCount(times: Float64Array, now: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= now) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

/** Draws the rubble: one mesh per colour, its chunks in time order, the shown ones as a draw range. */
export class HoleRubble {
  readonly group = new THREE.Group();
  private parts: { mesh: THREE.Mesh; times: Float64Array; shown: number }[] = [];
  private readonly materials = new Map<RubbleColor, THREE.MeshStandardMaterial>();
  count = 0;

  constructor() {
    this.group.name = 'hole-rubble';
  }

  private material(c: RubbleColor): THREE.MeshStandardMaterial {
    let m = this.materials.get(c);
    if (!m) {
      m = new THREE.MeshStandardMaterial({
        color: RUBBLE_COLORS[c],
        roughness: 0.95,
        metalness: 0,
        name: `hole-rubble-${c} (estimated)`,
      });
      this.materials.set(c, m);
    }
    return m;
  }

  bind(chunks: readonly RubbleChunk[]): void {
    this.clear();
    this.count = chunks.length;
    const box = new THREE.BoxGeometry(1, 1, 1);
    const bp = box.getAttribute('position');
    const bn = box.getAttribute('normal');
    const bi = box.getIndex() as THREE.BufferAttribute;
    for (const color of Object.keys(RUBBLE_COLORS) as RubbleColor[]) {
      const list = chunks.filter((c) => c.color === color);
      if (!list.length) continue;
      const pos = new Float32Array(list.length * bp.count * 3);
      const nrm = new Float32Array(list.length * bp.count * 3);
      const idx = new Uint32Array(list.length * bi.count);
      const times = new Float64Array(list.length);
      const nm = new THREE.Matrix3();
      list.forEach((c, k) => {
        times[k] = c.t;
        _q.setFromEuler(_e.set(c.tilt, 0, c.yaw, 'ZXY'));
        _m.compose(_v.set(c.pos[0], c.pos[1], c.pos[2]), _q, _s.set(c.size[0], c.size[1], c.size[2]));
        nm.getNormalMatrix(_m);
        for (let i = 0; i < bp.count; i++) {
          _v.fromBufferAttribute(bp, i).applyMatrix4(_m);
          _v.toArray(pos, (k * bp.count + i) * 3);
          _v.fromBufferAttribute(bn, i).applyMatrix3(nm).normalize();
          _v.toArray(nrm, (k * bp.count + i) * 3);
        }
        for (let i = 0; i < bi.count; i++) idx[k * bi.count + i] = bi.getX(i) + k * bp.count;
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      g.setIndex(new THREE.BufferAttribute(idx, 1));
      g.computeBoundingSphere();
      g.setDrawRange(0, 0);
      const mesh = new THREE.Mesh(g, this.material(color));
      mesh.name = `hole-rubble-${color}`;
      mesh.castShadow = false;
      mesh.visible = false;
      mesh.userData.indexPerChunk = bi.count;
      this.group.add(mesh);
      this.parts.push({ mesh, times, shown: 0 });
    }
    box.dispose();
  }

  /** Show the chunks of holes cut by `now`. */
  update(now: number): void {
    for (const p of this.parts) {
      const n = shownCount(p.times, now);
      if (n === p.shown) continue;
      p.shown = n;
      p.mesh.geometry.setDrawRange(0, n * (p.mesh.userData.indexPerChunk as number));
      p.mesh.visible = n > 0;
    }
  }

  /** Chunks shown at the last update. */
  get shown(): number {
    return this.parts.reduce((s, p) => s + p.shown, 0);
  }

  /** One visible stand-in per mesh (sharing its geometry), for compiling the programs ahead. */
  compileProxies(): THREE.Object3D[] {
    return this.parts.map((p) => {
      const m = new THREE.Mesh(p.mesh.geometry, p.mesh.material);
      m.castShadow = p.mesh.castShadow;
      m.receiveShadow = p.mesh.receiveShadow;
      return m;
    });
  }

  private clear(): void {
    for (const p of this.parts) {
      this.group.remove(p.mesh);
      p.mesh.geometry.dispose();
    }
    this.parts = [];
    this.count = 0;
  }

  dispose(): void {
    this.clear();
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
  }
}
