/**
 * Replay-entity barricades (unit 35): map default barricades come from the replay (unit 04 misc
 * `barricade`: position, entity id, asset uid, `data.despawn` when broken), not from the map scene. Each is
 * shown intact from its spawn until the fold says it broke.
 *
 * Models come from a pluggable provider (`setBarricadeModelProvider`; unit 36 builds the real gadget models
 * in features/characters/devices*.ts and can register one). Without a provider, a PLACEHOLDER of wooden
 * planks sized to the doorway is drawn (clearly not game art: flat untextured boards).
 *
 * The replay gives a position only, so the doorway is fitted from the static map: the floor below, the
 * jambs on both sides (the horizontal direction with the shortest span where both sides hit), the header
 * above. A provider gets that frame and may ignore it. Orientation fields from the decoder (`data.yaw`,
 * radians about +Z, 0 = facing +Y) win when present.
 *
 * Breaking: the intact model hides; its pieces (the provider's, or the placeholder planks) fall with the
 * deterministic debris motion (debris.ts) as a pure function of (now − break time), then fade.
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { type PieceMotion, pieceMotion, pieceOffset, pieceSeed } from './debris';
import type { SubjectState } from './fold';
import type { BarricadeSubject } from './runtime';

/** Doorway frame in the replay frame (metres, Z up). */
export interface BarricadeFrame {
  /** Bottom centre of the doorway (on the floor). */
  base: Vec3;
  /** Unit vector along the doorway width. */
  right: Vec3;
  /** Unit vector across the doorway (horizontal). */
  normal: Vec3;
  width: number;
  height: number;
  /** How the frame was found. */
  fitted: { floor: boolean; jambs: boolean; header: boolean; yaw: boolean };
}

export interface BarricadeModelRequest {
  entityId: string;
  assetUid?: string;
  frame: BarricadeFrame;
}

export interface BarricadeModel {
  /** Intact model, in the replay frame (the layer adds it under its group). */
  object: THREE.Object3D;
  /** Pieces shown when broken, at their rest pose (replay frame; optional). */
  pieces?: THREE.Object3D[];
  dispose(): void;
}

export interface BarricadeModelProvider {
  readonly name: string;
  create(req: BarricadeModelRequest): BarricadeModel | null | Promise<BarricadeModel | null>;
}

let provider: BarricadeModelProvider | null = null;
const providerListeners = new Set<() => void>();

/** Register the barricade model source (null = placeholder). Returns an unregister function. */
export function setBarricadeModelProvider(p: BarricadeModelProvider | null): () => void {
  provider = p;
  for (const l of providerListeners) l();
  return () => {
    if (provider === p) setBarricadeModelProvider(null);
  };
}

export function getBarricadeModelProvider(): BarricadeModelProvider | null {
  return provider;
}

export type RayFn = (origin: Vec3, dir: Vec3, far: number) => { distance: number; point: Vec3 } | null;

/** Fit the doorway around a barricade position from static-map raycasts. */
export function fitDoorway(pos: Vec3, ray: RayFn, yaw?: number): BarricadeFrame {
  const fitted = { floor: false, jambs: false, header: false, yaw: false };
  const down = ray([pos[0], pos[1], pos[2] + 1], [0, 0, -1], 3);
  let floorZ = pos[2];
  if (down) {
    floorZ = down.point[2];
    fitted.floor = true;
  }
  let base: Vec3 = [pos[0], pos[1], floorZ];
  let right: Vec3 = [1, 0, 0];
  let width = 1.0;
  if (typeof yaw === 'number' && Number.isFinite(yaw)) {
    // facing (0,1,0) rotated by yaw → right = (cos, sin)
    right = [Math.cos(yaw), Math.sin(yaw), 0];
    fitted.yaw = true;
  }
  // jambs: horizontal rays both ways at three heights (doors and windows; a sill or a table in the way at
  // one height must not decide it); the direction that spans the opening at most heights wins, then the
  // narrowest
  let best: { span: number; a: number; b: number; d: Vec3; n: number } | null = null;
  const dirs: Vec3[] = fitted.yaw
    ? [right]
    : Array.from({ length: 12 }, (_, k) => {
        const a = (k * Math.PI) / 12;
        return [Math.cos(a), Math.sin(a), 0] as Vec3;
      });
  for (const d of dirs) {
    let n = 0;
    let span = 0;
    let a = 0;
    let b = 0;
    for (const z of [0.6, 1.0, 1.4]) {
      const mid: Vec3 = [pos[0], pos[1], floorZ + z];
      const p = ray(mid, d, 1.8);
      const q = ray(mid, [-d[0], -d[1], 0], 1.8);
      if (!p || !q) continue;
      const s = p.distance + q.distance;
      if (s < 0.5 || s > 3.2) continue;
      n++;
      span += s;
      a += p.distance;
      b += q.distance;
    }
    if (!n) continue;
    const c = { span: span / n, a: a / n, b: b / n, d, n };
    if (!best || c.n > best.n || (c.n === best.n && c.span < best.span)) best = c;
  }
  if (best) {
    right = best.d;
    width = best.span;
    const shift = (best.a - best.b) / 2;
    base = [base[0] + right[0] * shift, base[1] + right[1] * shift, floorZ];
    fitted.jambs = true;
  }
  let height = 2.1;
  const up = ray([base[0], base[1], floorZ + 0.5], [0, 0, 1], 3.5);
  if (up && up.distance + 0.5 >= 1.5) {
    height = up.distance + 0.5;
    fitted.header = true;
  }
  const normal: Vec3 = [-right[1], right[0], 0];
  return { base, right, normal, width, height, fitted };
}

// ── PLACEHOLDER model (no provider registered) ──

const PLANKS = 6;
let plankMat: THREE.MeshStandardMaterial | null = null;

/**
 * PLACEHOLDER barricade: flat, untextured wooden boards filling the doorway. Stand-in until a real model
 * provider (unit 36) is registered; not game art. The intact boards are one merged mesh (one draw per
 * barricade); the loose planks are only drawn once it breaks.
 */
export function placeholderBarricade(req: BarricadeModelRequest): BarricadeModel {
  plankMat ??= new THREE.MeshStandardMaterial({ color: 0x6e4f33, roughness: 0.85, metalness: 0 });
  const f = req.frame;
  const group = new THREE.Group();
  group.name = `barricade-placeholder:${req.entityId}`;
  group.userData.placeholder = true;
  const pieces: THREE.Object3D[] = [];
  const h = f.height / PLANKS;
  const plank = new THREE.BoxGeometry(f.width + 0.08, h * 0.86, 0.045);
  const geoms: THREE.BufferGeometry[] = [plank];
  const placed: THREE.BufferGeometry[] = [];
  const yaw = Math.atan2(f.right[1], f.right[0]);
  for (let i = 0; i < PLANKS; i++) {
    const m = new THREE.Mesh(plank, plankMat);
    // box: x along `right`, y up → rotate so local x = right, local y = +Z, local z = −normal
    const tilt = ((i * 37) % 7) / 7 - 0.5;
    m.position.set(f.base[0], f.base[1], f.base[2] + h * (i + 0.5));
    m.rotation.set(Math.PI / 2, 0, yaw, 'ZXY');
    m.rotateZ(tilt * 0.03);
    m.castShadow = false;
    m.receiveShadow = true;
    m.name = `plank${i}`;
    m.updateMatrix();
    placed.push(plank.clone().applyMatrix4(m.matrix));
    pieces.push(m);
  }
  const merged = mergeGeometries(placed, false);
  for (const g of placed) g.dispose();
  if (merged) {
    geoms.push(merged);
    const intact = new THREE.Mesh(merged, plankMat);
    intact.name = 'planks';
    intact.castShadow = false;
    intact.receiveShadow = true;
    group.add(intact);
  } else for (const m of pieces) group.add(m.clone());
  return {
    object: group,
    pieces,
    dispose() {
      for (const g of geoms) g.dispose();
    },
  };
}

interface Slot {
  b: BarricadeSubject;
  frame: BarricadeFrame;
  model: BarricadeModel | null;
  source: string;
  debris: THREE.Group | null;
  /** Break time the debris flights were computed for. */
  motionT: number;
  rest: { obj: THREE.Object3D; pos: THREE.Vector3; quat: THREE.Quaternion; motion: PieceMotion | null }[];
  pending?: Promise<unknown>;
}

/** Key of a barricade's doorway fit: its position and decoded yaw (unit 110). */
export function fitKey(b: BarricadeSubject): string {
  return `${b.pos[0]},${b.pos[1]},${b.pos[2]}|${b.data?.yaw ?? ''}`;
}

const _q = new THREE.Quaternion();
const _axis = new THREE.Vector3();
const _p = new THREE.Vector3();

/** Group of replay-entity barricades (child of ctx.world). */
export class BarricadeLayer {
  readonly group = new THREE.Group();
  private slots: Slot[] = [];
  private offProvider: () => void;
  private gen = 0;
  /**
   * Unit 110: doorway fits against the intact map (what a bind sees: the runtime has just reset every object),
   * by `fitKey`. Filled by binds and by the next round's warm-up (`prefit`); `forgetFits` when the map changes.
   * Off (`useFits` false): every bind fits every barricade again, as before.
   */
  private fits = new Map<string, BarricadeFrame>();
  useFits = true;

  constructor(private readonly ray: RayFn) {
    this.group.name = 'barricades';
    // raycasts see intact barricades only, and stop three from recursing into every plank
    this.group.raycast = (rc: THREE.Raycaster, out: THREE.Intersection[]) => {
      for (const s of this.slots) {
        const o = s.model?.object;
        if (!o?.visible) continue;
        rc.intersectObject(o, true, out);
      }
      return false as unknown as void;
    };
    const onProvider = () => this.rebuild();
    providerListeners.add(onProvider);
    this.offProvider = () => providerListeners.delete(onProvider);
  }

  /** Build models for a round's barricades. */
  bind(list: BarricadeSubject[]): void {
    this.clear();
    const gen = ++this.gen;
    for (const b of list) {
      const frame = this.fitOf(b, this.ray);
      const slot: Slot = {
        b,
        frame,
        model: null,
        source: 'none',
        debris: null,
        motionT: Number.NaN,
        rest: [],
      };
      this.slots.push(slot);
      this.makeModel(slot, gen);
    }
  }

  /** A barricade's doorway fit, from the cache when known (the ray must see the intact map). */
  private fitOf(b: BarricadeSubject, ray: RayFn): BarricadeFrame {
    const key = fitKey(b);
    const have = this.useFits ? this.fits.get(key) : undefined;
    if (have) return have;
    const yaw = Number(b.data?.yaw);
    const frame = fitDoorway(b.pos, ray, Number.isFinite(yaw) ? yaw : undefined);
    if (this.useFits) this.fits.set(key, frame);
    return frame;
  }

  /** Fit a barricade of a coming round ahead with `ray` (the intact map). Returns whether it was new. */
  prefit(b: BarricadeSubject, ray: RayFn): boolean {
    if (!this.useFits || this.fits.has(fitKey(b))) return false;
    this.fitOf(b, ray);
    return true;
  }

  /** The map changed: the cached fits no longer apply. */
  forgetFits(): void {
    this.fits.clear();
  }

  private makeModel(slot: Slot, gen: number): void {
    const req: BarricadeModelRequest = {
      entityId: slot.b.entityId,
      assetUid: slot.b.assetUid,
      frame: slot.frame,
    };
    const p = provider;
    const use = (m: BarricadeModel | null, source: string) => {
      if (gen !== this.gen) {
        m?.dispose();
        return;
      }
      const model = m ?? placeholderBarricade(req);
      slot.model = model;
      slot.source = m ? source : 'placeholder';
      this.group.add(model.object);
      if (model.pieces?.length) {
        const g = new THREE.Group();
        g.name = `barricade-debris:${slot.b.entityId}`;
        g.visible = false;
        for (const obj of model.pieces) {
          g.add(obj);
          slot.rest.push({ obj, pos: obj.position.clone(), quat: obj.quaternion.clone(), motion: null });
        }
        slot.debris = g;
        this.group.add(g);
      }
    };
    if (!p) {
      use(null, 'placeholder');
      return;
    }
    try {
      const r = p.create(req);
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        slot.pending = (r as Promise<BarricadeModel | null>).then(
          (m) => use(m, `provider:${p.name}`),
          () => use(null, 'placeholder'),
        );
      } else use(r as BarricadeModel | null, `provider:${p.name}`);
    } catch {
      use(null, 'placeholder');
    }
  }

  private rebuild(): void {
    const list = this.slots.map((s) => s.b);
    this.bind(list);
  }

  /** Show each barricade per its folded state at `now`. */
  update(now: number, stateOf: (subject: number) => SubjectState): void {
    for (const s of this.slots) {
      const st = stateOf(s.b.subject);
      const spawned = now >= s.b.spawn;
      const broken = st.broken;
      if (s.model) s.model.object.visible = spawned && !broken;
      if (!s.debris) continue;
      const show = spawned && broken;
      s.debris.visible = show;
      if (!show) continue;
      const age = now - st.tBreak;
      if (s.motionT !== st.tBreak) {
        s.motionT = st.tBreak;
        for (const r of s.rest) r.motion = null;
      }
      s.rest.forEach((r, i) => {
        if (!r.motion) {
          const pos: Vec3 = [r.pos.x, r.pos.y, r.pos.z];
          const input = {
            pivot: pos,
            half: [s.frame.width / 2, 0.02, s.frame.height / PLANKS / 2] as Vec3,
            floorZ: s.frame.base[2],
            kind: 'barricade' as const,
            cause: st.cause ?? 'melee',
            dir: st.dir,
            pos: st.pos,
            normal: s.frame.normal,
            seed: pieceSeed(100000 + s.b.subject, i),
          };
          const first = pieceMotion(input);
          // the fitted floor is a window's sill: planks fall past it to the floor on the side they are
          // pushed to (same seed → same push; only the landing height changes)
          const hl = Math.hypot(first.v0[0], first.v0[1]);
          if (hl > 1e-3) {
            const ux = first.v0[0] / hl;
            const uy = first.v0[1] / hl;
            const down = this.ray([pos[0] + ux * 0.7, pos[1] + uy * 0.7, pos[2]], [0, 0, -1], 6);
            if (down && down.point[2] < input.floorZ - 0.05) input.floorZ = down.point[2];
          }
          r.motion = input.floorZ === s.frame.base[2] ? first : pieceMotion(input);
        }
        const m = pieceOffset(r.motion, age);
        _axis.set(r.motion.axis[0], r.motion.axis[1], r.motion.axis[2]);
        _q.setFromAxisAngle(_axis, m.angle);
        r.obj.quaternion.copy(_q).multiply(r.quat);
        _p.set(m.offset[0], m.offset[1], m.offset[2]);
        r.obj.position.copy(r.pos).add(_p);
        r.obj.scale.setScalar(Math.max(1e-3, m.scale));
        r.obj.visible = m.scale > 0;
      });
    }
  }

  summary(): { entityId: string; source: string; frame: BarricadeFrame; visible: boolean }[] {
    return this.slots.map((s) => ({
      entityId: s.b.entityId,
      source: s.source,
      frame: s.frame,
      visible: !!s.model?.object.visible,
    }));
  }

  private clear(): void {
    this.gen++;
    for (const s of this.slots) {
      if (s.model) {
        this.group.remove(s.model.object);
        s.model.dispose();
      }
      if (s.debris) this.group.remove(s.debris);
    }
    this.slots = [];
  }

  dispose(): void {
    this.clear();
    this.offProvider();
  }
}
