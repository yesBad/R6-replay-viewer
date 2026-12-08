/**
 * Breach-charge debris (destruction parity; ESTIMATED motion).
 *
 * The game's breach charge effect sets place rigid-body pieces of the charge itself (docs/research/fx.md
 * §Debris): the breach charge 7 pieces, 3–4 cm thick and 11–27 cm across; the hard breach charge 4 pieces of
 * 40 × 68 × 9, 28 × 62 × 8, 30 × 15 × 6 and 30 × 11 × 6 cm. Their meshes are not extracted (no mesh path in
 * the fx library) and neither the set nor the bodies hold a launch speed, direction or lifetime; the replay
 * does not record client-side debris either. So here:
 *  - when: the first destruction hit instigated by the charge entity (its detonation; a charge picked up or
 *    never fired cuts nothing and throws nothing);
 *  - where: the charge's own replay position, the pieces laid out in its plane (the hit's surface normal);
 *  - what: slabs of the data's sizes (the breach charge's 7 sizes are spread over its stated ranges), in a
 *    dark charred casing material — not the game's meshes;
 *  - how: debris.ts's seek-exact ballistic law (blast pushed out along the normal, gravity, spin, landing on
 *    the floor below the landing point), then fading after DEBRIS_LINGER_S (Siege clears gadget debris; the
 *    time is a judgement).
 * Thermite's Exothermic Charge uses the hard breach pieces (same frame size; an inference). Nitro cells and
 * other charges have no debris meshes in the data (their chips are fx particles, drawn by the fx system).
 */
import type { DestructionEvent, DeviceTrack, RoundData, U64, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { gadgetInfo } from '../../data/gadgets';
import { type PieceMotion, pieceMotion, pieceOffset } from './debris';

export type ChargeKind = 'breach' | 'hard';

/** Piece sizes (m): width × height × thickness. */
export const CHARGE_PIECES: Readonly<Record<ChargeKind, readonly Vec3[]>> = {
  hard: [
    [0.4, 0.68, 0.09],
    [0.28, 0.62, 0.08],
    [0.3, 0.15, 0.06],
    [0.3, 0.11, 0.06],
  ],
  // the data gives the ranges (11–27 cm across, 3–4 cm thick), not each piece
  breach: [
    [0.27, 0.19, 0.04],
    [0.23, 0.15, 0.035],
    [0.2, 0.11, 0.03],
    [0.18, 0.14, 0.04],
    [0.15, 0.11, 0.03],
    [0.13, 0.12, 0.035],
    [0.11, 0.11, 0.03],
  ],
};

/** Seconds a landed piece stays before it fades (estimated), and the fade. */
export const DEBRIS_LINGER_S = 6;
export const DEBRIS_FADE_S = 1.5;
/** The charge's detonation must come within this time of the charge's last sample (s). */
const DETONATION_GAP_S = 1.5;

/** Charge kind of a gadget by its readable name (forge gadget names). */
export function chargeKindOfName(name: string | undefined): ChargeKind | undefined {
  if (!name) return undefined;
  const n = name.toLowerCase();
  if (n.includes('hard breach') || n.includes('exothermic')) return 'hard';
  if (n.includes('breach charge')) return 'breach';
  return undefined;
}

export function chargeKindOfUid(uid: U64 | undefined): ChargeKind | undefined {
  if (!uid || uid === '0') return undefined;
  const info = gadgetInfo(uid);
  return info?.category === 'charge' ? chargeKindOfName(info.name) : undefined;
}

export interface Detonation {
  entityId: string;
  kind: ChargeKind;
  t: number;
  /** Charge position (replay frame). */
  pos: Vec3;
  /** Charge orientation, when the track has one. */
  q?: [number, number, number, number];
  /** Outward normal (towards the side the charge sat on). */
  normal: Vec3;
}

function sampleAt(d: DeviceTrack, t: number): number {
  let i = 0;
  while (i + 1 < d.t.length && d.t[i + 1] <= t) i++;
  return i;
}

/** Detonations of the round's breach charges (see the file comment). */
export function chargeDetonations(
  round: RoundData | null,
  kindOf: (uid: U64 | undefined) => ChargeKind | undefined = chargeKindOfUid,
): Detonation[] {
  const first = new Map<string, DestructionEvent>();
  for (const ev of round?.events ?? []) {
    if (ev.kind !== 'destruction') continue;
    const d = ev as DestructionEvent;
    if (!d.instigator) continue;
    const id = String(d.instigator);
    const have = first.get(id);
    if (!have || d.t < have.t || (d.t === have.t && !have.normal && d.normal)) first.set(id, d);
  }
  const out: Detonation[] = [];
  for (const d of round?.devices ?? []) {
    const kind = kindOf((d as { assetUid?: U64 }).assetUid);
    if (!kind || !d.t.length) continue;
    const hit = first.get(String(d.entityId));
    if (!hit) continue;
    const i = sampleAt(d, hit.t);
    // a hit before the charge was placed, or long after it was gone, is not its detonation
    if (hit.t < d.t[0] - 0.1) continue;
    if (d.despawn !== undefined && hit.t - d.despawn > DETONATION_GAP_S) continue;
    const pos: Vec3 = [d.pos[i * 3], d.pos[i * 3 + 1], d.pos[i * 3 + 2]];
    let normal: Vec3 | undefined = hit.normal ? [...hit.normal] : undefined;
    if (!normal && hit.pos) {
      const r: Vec3 = [pos[0] - hit.pos[0], pos[1] - hit.pos[1], pos[2] - hit.pos[2]];
      const l = Math.hypot(...r);
      if (l > 1e-3) normal = [r[0] / l, r[1] / l, r[2] / l];
    }
    const q =
      d.q && d.q.length >= i * 4 + 4
        ? ([d.q[i * 4], d.q[i * 4 + 1], d.q[i * 4 + 2], d.q[i * 4 + 3]] as [number, number, number, number])
        : undefined;
    out.push({ entityId: String(d.entityId), kind, t: hit.t, pos, q, normal: normal ?? [0, 0, 1] });
  }
  return out.sort((a, b) => a.t - b.t);
}

export interface DebrisPiece {
  det: number;
  size: Vec3;
  /** Rest centre and orientation (in the charge plane). */
  pivot: Vec3;
  rest: THREE.Quaternion;
  motion: PieceMotion;
}

function seedOf(id: string, k: number): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
}

/** Pieces of the detonations; `floorAt(x, y, top)` = floor height under a point (fallback: charge − 1.5 m). */
export function debrisPieces(
  dets: readonly Detonation[],
  floorAt: (x: number, y: number, top: number) => number | null,
): DebrisPiece[] {
  const out: DebrisPiece[] = [];
  dets.forEach((det, di) => {
    const n = new THREE.Vector3(...det.normal).normalize();
    // in-plane axes: horizontal u, then w = n × u (vertical for a wall, along the floor for a hatch)
    const u = new THREE.Vector3(0, 0, 1).cross(n);
    if (u.lengthSq() < 1e-4) u.set(1, 0, 0);
    u.normalize();
    const w = new THREE.Vector3().crossVectors(n, u).normalize();
    const rest = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(u, w, n));
    const sizes = CHARGE_PIECES[det.kind];
    // the blast centre sits just behind the charge, so pieces leave along the normal
    const centre: Vec3 = [det.pos[0] - n.x * 0.15, det.pos[1] - n.y * 0.15, det.pos[2] - n.z * 0.15];
    sizes.forEach((size, k) => {
      // lay the pieces over the charge face, top to bottom
      const along = (k / Math.max(1, sizes.length - 1) - 0.5) * 0.5;
      const across = (k % 2 ? 1 : -1) * 0.08;
      const pivot: Vec3 = [
        det.pos[0] + w.x * along + u.x * across + n.x * 0.05,
        det.pos[1] + w.y * along + u.y * across + n.y * 0.05,
        det.pos[2] + w.z * along + u.z * across + n.z * 0.05,
      ];
      const floorZ = floorAt(pivot[0], pivot[1], pivot[2] + 0.2) ?? det.pos[2] - 1.5;
      const base = {
        pivot,
        half: [size[0] / 2, size[1] / 2, size[2] / 2] as Vec3,
        floorZ,
        kind: 'prop' as const,
        cause: 'breach' as const,
        pos: centre,
        radius: 0.5,
        normal: det.normal,
        seed: seedOf(det.entityId, k),
      };
      let motion = pieceMotion(base);
      const lx = pivot[0] + motion.v0[0] * motion.tLand;
      const ly = pivot[1] + motion.v0[1] * motion.tLand;
      const land = floorAt(lx, ly, Math.max(pivot[2], floorZ + 0.3));
      if (land !== null && Math.abs(land - floorZ) > 0.05) motion = pieceMotion({ ...base, floorZ: land });
      motion = { ...motion, fadeAt: motion.tLand + DEBRIS_LINGER_S, fadeDur: DEBRIS_FADE_S };
      out.push({ det: di, size, pivot, rest, motion });
    });
  });
  return out;
}

const _q = new THREE.Quaternion();
const _axis = new THREE.Vector3();

/** Draws the pieces (one small mesh each; a round has a handful of charges). */
export class ChargeDebris {
  readonly group = new THREE.Group();
  private dets: Detonation[] = [];
  private pieces: DebrisPiece[] = [];
  private meshes: THREE.Mesh[] = [];
  private readonly material = new THREE.MeshStandardMaterial({
    color: 0x2b2926,
    roughness: 0.75,
    metalness: 0.35,
    name: 'charge-debris (estimated)',
  });

  constructor() {
    this.group.name = 'charge-debris';
  }

  bind(dets: Detonation[], floorAt: (x: number, y: number, top: number) => number | null): void {
    this.clear();
    this.dets = dets;
    this.pieces = debrisPieces(dets, floorAt);
    for (const p of this.pieces) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(p.size[0], p.size[1], p.size[2]), this.material);
      m.name = `charge-debris-${dets[p.det].entityId}`;
      m.castShadow = false;
      m.visible = false;
      this.meshes.push(m);
      this.group.add(m);
    }
  }

  get count(): number {
    return this.pieces.length;
  }

  /** Pieces in the air / landed and shown at `now` (test summary). */
  summary(now: number): { detonations: number; pieces: number; flying: number; landed: number } {
    let flying = 0;
    let landed = 0;
    for (const p of this.pieces) {
      const age = now - this.dets[p.det].t;
      if (age < 0) continue;
      const o = pieceOffset(p.motion, age);
      if (o.scale <= 0) continue;
      if (age < p.motion.tLand) flying++;
      else landed++;
    }
    return { detonations: this.dets.length, pieces: this.pieces.length, flying, landed };
  }

  update(now: number): void {
    this.pieces.forEach((p, i) => {
      const m = this.meshes[i];
      const age = now - this.dets[p.det].t;
      if (age < 0) {
        m.visible = false;
        return;
      }
      const o = pieceOffset(p.motion, age);
      m.visible = o.scale > 0.01;
      if (!m.visible) return;
      m.position.set(p.pivot[0] + o.offset[0], p.pivot[1] + o.offset[1], p.pivot[2] + o.offset[2]);
      _axis.set(p.motion.axis[0], p.motion.axis[1], p.motion.axis[2]);
      m.quaternion.copy(_q.setFromAxisAngle(_axis, o.angle)).multiply(p.rest);
      m.scale.setScalar(o.scale);
    });
  }

  private clear(): void {
    for (const m of this.meshes) {
      this.group.remove(m);
      m.geometry.dispose();
    }
    this.meshes = [];
    this.pieces = [];
    this.dets = [];
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
  }
}
