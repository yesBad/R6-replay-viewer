/**
 * Local lights (units 38, 65): every map light whose influence box (range sphere ∩ artist clip box) meets the
 * view frustum, binned into the clusters of `lightingClusters.ts` (unit 65; the game shades its lamps from a
 * clustered list with no per-frame cap). Unit 38 drew only the N strongest (16 on high): on the registered
 * Clubhouse frame that dropped the stair-wall bulbs (ranked 35th / 36th of 62 candidates). Order =
 * intensity / distance² (× 4 inside the light's range): the frame cap (`MAX_FRAME_LIGHTS`) and the
 * per-cluster cap keep the strongest. Lights entering the list fade in over ~¼ s so a cap swap does not pop.
 *
 * Intensity: the forge stores luminous flux (lm). Point and spot lights both use I = Φ / 4π (cd), the
 * Frostbite convention (a spot's cone does not change its brightness), times the rig's lamp scale.
 * Colour (unit 47): the stored colour scales the power as is (`rawColor`, the engine's convention: the
 * GI bake matches it and dim colours such as (0.12, 0.02, 0.03) at 1,000 lm exist), so a saturated lamp
 * emits Φ · lum(colour). Unit 38 normalised every colour to unit luminance (`rawColor: false`), which
 * made a 1,600 lm blue lamp 5.9× bluer than the game.
 */
import type { MapLight, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import {
  CLIP_FADE,
  type ClusterLight,
  type ClusterStats,
  LightClusters,
  MAX_FRAME_LIGHTS,
} from './lightingClusters';
import { lightCostFlags } from './lightingCostFlags';
import { lightingUniforms } from './lightingShader';

export interface PoolStats {
  /** Realtime lights on the map. */
  total: number;
  /** Lights whose influence box is in view this frame. */
  candidates: number;
  /** Lights written to the shader this frame (all candidates up to `MAX_FRAME_LIGHTS`). */
  active: number;
  /** Per-cluster cap this frame (the quality preset's `lights`). */
  perCluster?: number;
  /** The cluster lists (unit 65). */
  clusters?: ClusterStats;
}

interface PoolLight {
  pos: THREE.Vector3;
  dir: THREE.Vector3 | null;
  /** rgb with unit luminance × Φ/4π. */
  color: THREE.Color;
  intensity: number;
  range: number;
  sourceRadius: number;
  cosOuter: number;
  cosInner: number;
  min: THREE.Vector3;
  max: THREE.Vector3;
  /** Influence box: range sphere ∩ clip box widened by the shader's fade; the sphere's box without clipping. */
  box: THREE.Box3;
  sphereBox: THREE.Box3;
  fade: number;
  score: number;
  picked: boolean;
  /** Index in the pool (unit 119: equal scores keep this order, as the stable sort over the pool did). */
  idx: number;
  /** Luminance of `color` (unit 119: the cluster rank without the adaptation). */
  lum: number;
  /** Shader record (view-space parts rewritten per frame). */
  rec: ClusterLight;
  src: MapLight;
}

const BIG = 1e6;

function toPool(l: MapLight, rawColor: boolean, idx: number): PoolLight {
  const [r, g, b] = l.color;
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const color = L > 1e-6 ? new THREE.Color(r / L, g / L, b / L) : new THREE.Color(1, 1, 1);
  // unit-luminance colour × luminous intensity: raw = Φ·lum(colour) / 4π, normalised = Φ / 4π
  const intensity = (Math.max(0, l.lumens) / (4 * Math.PI)) * (rawColor ? Math.max(0, L) : 1);
  // the forge's range is the artists' cut-off; fall back to where E drops under 0.02 lx
  const range = Math.max(0.5, l.range > 0 ? l.range : Math.sqrt(intensity / 0.02));
  const spot = l.type === 'spot' && !!l.dir;
  const outer = spot ? Math.min(Math.PI / 2, l.outerCone ?? Math.PI / 4) : Math.PI;
  const inner = spot ? Math.min(outer, l.innerCone ?? outer * 0.8) : Math.PI;
  const pos = new THREE.Vector3(l.pos[0], l.pos[1], l.pos[2]);
  const min = l.clip ? new THREE.Vector3(...l.clip.min) : new THREE.Vector3(-BIG, -BIG, -BIG);
  const max = l.clip ? new THREE.Vector3(...l.clip.max) : new THREE.Vector3(BIG, BIG, BIG);
  const sphereBox = new THREE.Box3(pos.clone().subScalar(range), pos.clone().addScalar(range));
  const box = sphereBox.clone();
  if (l.clip)
    box.intersect(new THREE.Box3(min.clone().subScalar(CLIP_FADE), max.clone().addScalar(CLIP_FADE)));
  const cosOuter = Math.cos(outer);
  const cosInner = Math.max(cosOuter + 1e-3, Math.cos(inner));
  return {
    pos,
    dir: spot && l.dir ? new THREE.Vector3(l.dir[0], l.dir[1], l.dir[2]).normalize() : null,
    color,
    intensity,
    range,
    // near-field clamp: fixtures hide the bulb, so irradiance never exceeds I / 0.3²
    sourceRadius: Math.max(0.3, l.sourceRadius || 0),
    cosOuter,
    cosInner,
    min,
    max,
    box,
    sphereBox,
    fade: 0,
    score: 0,
    picked: false,
    idx,
    lum: 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b,
    rec: {
      pos: new THREE.Vector4(),
      color: new THREE.Vector4(),
      dir: new THREE.Vector4(),
      min: new THREE.Vector4(),
      max: new THREE.Vector4(),
      boxMin: new THREE.Vector3(),
      boxMax: new THREE.Vector3(),
    },
    src: l,
  };
}

/** Unit 119: side of the light grid's cells (m, replay x / y). */
const GRID_CELL = 16;
/** Largest grid side (cells). */
const GRID_MAX = 64;

/**
 * Unit 119 (`lightCost`): the pool's lights binned by position into a grid of `GRID_CELL` columns (CSR lists),
 * each cell with the union of its lights' influence boxes and of their range-sphere boxes. A cell whose union
 * misses the frustum holds no candidate: three's box test takes each plane's farthest corner, which is no
 * nearer for a box that holds another, so the test is exact.
 */
interface LightGrid {
  /** Per cell: first member in `items` (cells + 1 entries). */
  start: Int32Array;
  items: Int32Array;
  /** Per cell: clip-box union min xyz, max xyz, then sphere-box union min xyz, max xyz. */
  boxes: Float64Array;
  cells: number;
  /** Lights at a non-finite position (bad data): no cell holds them, they are tested every time. */
  loose: Int32Array;
}

function buildGrid(lights: readonly PoolLight[]): LightGrid {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  const finite = (l: PoolLight) => Number.isFinite(l.pos.x) && Number.isFinite(l.pos.y);
  for (const l of lights) {
    if (!finite(l)) continue;
    x0 = Math.min(x0, l.pos.x);
    y0 = Math.min(y0, l.pos.y);
    x1 = Math.max(x1, l.pos.x);
    y1 = Math.max(y1, l.pos.y);
  }
  const some = x1 >= x0 && y1 >= y0;
  const nx = some ? Math.min(GRID_MAX, Math.max(1, Math.ceil((x1 - x0) / GRID_CELL))) : 1;
  const ny = some ? Math.min(GRID_MAX, Math.max(1, Math.ceil((y1 - y0) / GRID_CELL))) : 1;
  const cells = nx * ny;
  const cellOf = (l: PoolLight) => {
    if (!finite(l)) return -1;
    const cx = Math.min(nx - 1, Math.max(0, Math.floor(((l.pos.x - x0) / Math.max(1e-6, x1 - x0)) * nx)));
    const cy = Math.min(ny - 1, Math.max(0, Math.floor(((l.pos.y - y0) / Math.max(1e-6, y1 - y0)) * ny)));
    return cy * nx + cx;
  };
  const start = new Int32Array(cells + 1);
  const cell = lights.map(cellOf);
  const loose: number[] = [];
  for (let i = 0; i < lights.length; i++) if (cell[i] < 0) loose.push(i);
  for (const c of cell) if (c >= 0) start[c + 1]++;
  for (let c = 0; c < cells; c++) start[c + 1] += start[c];
  const fill = start.slice(0, cells);
  const items = new Int32Array(lights.length - loose.length);
  const boxes = new Float64Array(cells * 12);
  for (let c = 0; c < cells; c++) {
    boxes.fill(Number.POSITIVE_INFINITY, c * 12, c * 12 + 3);
    boxes.fill(Number.NEGATIVE_INFINITY, c * 12 + 3, c * 12 + 6);
    boxes.fill(Number.POSITIVE_INFINITY, c * 12 + 6, c * 12 + 9);
    boxes.fill(Number.NEGATIVE_INFINITY, c * 12 + 9, c * 12 + 12);
  }
  // members in pool order
  for (let i = 0; i < lights.length; i++) {
    const c = cell[i];
    if (c < 0) continue;
    items[fill[c]++] = i;
    const l = lights[i];
    const o = c * 12;
    if (!l.box.isEmpty()) grow(boxes, o, l.box);
    grow(boxes, o + 6, l.sphereBox);
  }
  return { start, items, boxes, cells, loose: Int32Array.from(loose) };
}

function grow(b: Float64Array, o: number, box: THREE.Box3): void {
  b[o] = Math.min(b[o], box.min.x);
  b[o + 1] = Math.min(b[o + 1], box.min.y);
  b[o + 2] = Math.min(b[o + 2], box.min.z);
  b[o + 3] = Math.max(b[o + 3], box.max.x);
  b[o + 4] = Math.max(b[o + 4], box.max.y);
  b[o + 5] = Math.max(b[o + 5], box.max.z);
}

function kset(k: Float64Array, j: number, v: number): number {
  if (k[j] === v) return 0;
  k[j] = v;
  return 1;
}

/** Best first; equal scores in pool order (what the stable sort over the pool order gave). */
const byScore = (a: PoolLight, b: PoolLight) => b.score - a.score || a.idx - b.idx;

export class LightPool {
  stats: PoolStats = { total: 0, candidates: 0, active: 0 };
  private lights: PoolLight[] = [];
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  private toView = new THREE.Matrix4();
  private v = new THREE.Vector3();
  private order: PoolLight[] = [];
  private recs: ClusterLight[] = [];
  private lastT = performance.now();
  private readonly clusters = new LightClusters();
  /** Unit 119: the lights grid, the lights picked last frame, and the candidate list's inputs (frustum, camera). */
  private grid: LightGrid = buildGrid([]);
  private readonly prevPicked: PoolLight[] = [];
  private readonly candKey = new Float64Array(16 + 5);
  private candValid = false;
  private readonly cellBox = new THREE.Box3();

  /** `rawColor`: the stored colour scales the power (engine convention); false = unit-luminance colours. */
  setLights(lights: readonly MapLight[], rawColor = true): void {
    this.lights = lights.filter((l) => l.lumens > 0).map((l, i) => toPool(l, rawColor, i));
    this.grid = buildGrid(this.lights);
    this.prevPicked.length = 0;
    this.order.length = 0;
    this.candValid = false;
    this.stats = { total: this.lights.length, candidates: 0, active: 0 };
    lightingUniforms.r6LightCount.value = 0;
    this.clusters.clear();
  }

  /**
   * List the lights in view for `camera` (`cam` = camera position, replay frame) and upload the clusters.
   * `n` is the per-cluster cap; `scale` converts candela to scene units (lamp scale × adaptation).
   */
  update(
    camera: THREE.Camera,
    world: THREE.Object3D,
    cam: Readonly<Vec3>,
    n: number,
    scale: number,
    clip = true,
  ): void {
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.lastT) / 1000);
    this.lastT = now;
    const u = lightingUniforms;
    this.clusters.syncVolumes(u.r6GiVol.value);
    if (n <= 0 || !this.lights.length) {
      u.r6LightCount.value = 0;
      this.stats.candidates = this.stats.active = 0;
      this.clusters.clear();
      this.stats.clusters = this.clusters.stats;
      return;
    }
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    // frustum in the replay frame: projection × view × world
    this.m.multiplyMatrices((camera as THREE.PerspectiveCamera).projectionMatrix, camera.matrixWorldInverse);
    this.m.multiply(world.matrixWorld);
    this.frustum.setFromProjectionMatrix(this.m);
    this.toView.multiplyMatrices(camera.matrixWorldInverse, world.matrixWorld);
    const fast = lightCostFlags.on;
    const order = this.order;
    if (!fast) {
      this.candValid = false;
      order.length = 0;
      for (const l of this.lights) {
        l.picked = false;
        const box = clip ? l.box : l.sphereBox;
        if (box.isEmpty() || !this.frustum.intersectsBox(box)) {
          l.score = 0;
          continue;
        }
        this.score(l, cam, ortho);
        order.push(l);
      }
      order.sort((a, b) => b.score - a.score);
    } else if (!this.sameCandidates(cam, ortho, clip)) this.candidates(cam, ortho, clip);
    this.stats.candidates = order.length;
    const count = Math.min(MAX_FRAME_LIGHTS, order.length);
    const rate = dt * 4;
    const prev = this.prevPicked;
    if (!fast) {
      for (let i = 0; i < count; i++) order[i].picked = true;
      for (const l of this.lights) l.fade = l.picked ? Math.min(1, l.fade + rate) : 0;
    } else {
      // only last frame's picks can hold a fade: every other light is at 0 already
      for (const l of prev) l.picked = false;
      for (let i = 0; i < count; i++) order[i].picked = true;
      for (const l of prev) if (!l.picked) l.fade = 0;
      for (let i = 0; i < count; i++) order[i].fade = Math.min(1, order[i].fade + rate);
    }
    prev.length = 0;
    for (let i = 0; i < count; i++) prev.push(order[i]);
    const recs = this.recs;
    recs.length = 0;
    for (let i = 0; i < count; i++) {
      const l = order[i];
      const r = l.rec;
      const p = this.v.copy(l.pos).applyMatrix4(this.toView);
      r.pos.set(p.x, p.y, p.z, l.range);
      const k = l.intensity * scale * l.fade;
      r.color.set(l.color.r * k, l.color.g * k, l.color.b * k, l.sourceRadius);
      if (l.dir) {
        const d = this.v.copy(l.dir).transformDirection(this.toView);
        r.dir.set(d.x, d.y, d.z, l.cosOuter);
      } else r.dir.set(0, 0, -1, -2);
      if (clip) {
        r.min.set(l.min.x, l.min.y, l.min.z, l.cosInner);
        r.max.set(l.max.x, l.max.y, l.max.z, 0);
      } else {
        r.min.set(-BIG, -BIG, -BIG, l.cosInner);
        r.max.set(BIG, BIG, BIG, 0);
      }
      const box = clip ? l.box : l.sphereBox;
      r.boxMin.copy(box.min);
      r.boxMax.copy(box.max);
      // unit 119: the cluster cap's rank without the adaptation (`scale`): the same order, steady lists
      r.rank = fast ? l.intensity * l.fade * l.lum : undefined;
      recs.push(r);
    }
    this.clusters.build(recs, camera, this.toView, n);
    // candidates beyond MAX_FRAME_LIGHTS never reach the clusters: count them as dropped too
    this.clusters.stats.frameDropped += order.length - count;
    u.r6LightCount.value = count;
    this.stats.active = count;
    this.stats.perCluster = n;
    this.stats.clusters = this.clusters.stats;
  }

  /** Unit 119: `l` is a candidate if its box meets the frustum (the full scan's test). */
  private consider(l: PoolLight, cam: Readonly<Vec3>, ortho: boolean, clip: boolean): void {
    const box = clip ? l.box : l.sphereBox;
    if (box.isEmpty() || !this.frustum.intersectsBox(box)) return;
    this.score(l, cam, ortho);
    this.order.push(l);
  }

  /** Candidate score: intensity / distance² from the camera (× 4 inside the light's range). */
  private score(l: PoolLight, cam: Readonly<Vec3>, ortho: boolean): void {
    const dx = l.pos.x - cam[0];
    const dy = l.pos.y - cam[1];
    const dz = ortho ? 0 : l.pos.z - cam[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    // inside its range the light lights the camera's surroundings: favour it strongly
    l.score = (l.intensity / Math.max(1, d2)) * (d2 < l.range * l.range ? 4 : 1);
  }

  /** Unit 119: the frustum (`this.m`), camera and box choice equal the last candidate list's. Stores them. */
  private sameCandidates(cam: Readonly<Vec3>, ortho: boolean, clip: boolean): boolean {
    const k = this.candKey;
    const e = this.m.elements;
    let diff = this.candValid ? 0 : 1;
    for (let i = 0; i < 16; i++) diff |= kset(k, i, e[i]);
    diff |= kset(k, 16, cam[0]) | kset(k, 17, cam[1]) | kset(k, 18, cam[2]);
    diff |= kset(k, 19, ortho ? 1 : 0) | kset(k, 20, clip ? 1 : 0);
    this.candValid = true;
    return diff === 0;
  }

  /** Unit 119: the lights in view through the grid (the cells' union boxes first), best first. */
  private candidates(cam: Readonly<Vec3>, ortho: boolean, clip: boolean): void {
    const order = this.order;
    order.length = 0;
    const g = this.grid;
    const bx = g.boxes;
    const b = this.cellBox;
    const lights = this.lights;
    for (let c = 0; c < g.cells; c++) {
      if (g.start[c] === g.start[c + 1]) continue;
      const o = c * 12 + (clip ? 0 : 6);
      if (!(bx[o] <= bx[o + 3])) continue; // every member's box is empty
      b.min.set(bx[o], bx[o + 1], bx[o + 2]);
      b.max.set(bx[o + 3], bx[o + 4], bx[o + 5]);
      if (!this.frustum.intersectsBox(b)) continue;
      for (let j = g.start[c]; j < g.start[c + 1]; j++) this.consider(lights[g.items[j]], cam, ortho, clip);
    }
    for (let j = 0; j < g.loose.length; j++) this.consider(lights[g.loose[j]], cam, ortho, clip);
    order.sort(byScore);
  }

  /** The last frame's candidates (in view), best first, for research (unit 65: the `lighting.pool` test hook). */
  inspect(): Record<string, unknown>[] {
    return this.order.map((l) => ({
      uid: l.src.uid,
      type: l.src.type,
      pos: l.src.pos,
      lumens: l.src.lumens,
      color: l.src.color,
      range: l.range,
      clip: l.src.clip,
      raw: l.src.raw,
      score: l.score,
      picked: l.picked,
    }));
  }

  /**
   * Lamp illuminance around `cam` (replay frame, lux-like: cd / m²) for the unmetered exposure estimate:
   * every light whose range and clip box hold the camera, at the distance of the surfaces it lights
   * (at least 2 m), with the shader's range window. Lamps are not in the GI, so the probes alone miss them.
   */
  lampIlluminance(cam: Readonly<Vec3>): number {
    let e = 0;
    for (const l of this.lights) {
      const dx = l.pos.x - cam[0];
      const dy = l.pos.y - cam[1];
      const dz = l.pos.z - cam[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      const r2 = l.range * l.range;
      if (d2 >= r2) continue;
      const pad = 0.5;
      if (
        cam[0] < l.min.x - pad ||
        cam[1] < l.min.y - pad ||
        cam[2] < l.min.z - pad ||
        cam[0] > l.max.x + pad ||
        cam[1] > l.max.y + pad ||
        cam[2] > l.max.z + pad
      )
        continue;
      const w = 1 - (d2 / r2) ** 2;
      e += (l.intensity * w * w) / Math.max(4, d2);
    }
    return e;
  }

  dispose(): void {
    this.clusters.dispose();
  }
}
