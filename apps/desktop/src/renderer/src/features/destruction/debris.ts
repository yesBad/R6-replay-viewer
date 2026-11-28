/**
 * Debris motion for pre-fractured pieces (unit 35; pure).
 *
 * The replay records that an object broke, not how its pieces flew (debris physics is client-side in
 * Siege), so each piece gets a short deterministic ballistic flight that is a pure function of
 * (now − break time) and a seed from (object, piece): seeking to any time shows exactly the same frame.
 * A piece leaves its rest pose with a velocity pushed away from the hit (event direction / blast centre /
 * surface normal), spins about a random axis, and stops where its lowest point reaches the floor below it
 * (no bouncing). Glass and window shards vanish after landing; barricade planks linger a few seconds
 * then fade (Siege clears wood debris quickly); prop debris stays for the rest of the round.
 *
 * The vertex shader evaluates the same formula (shader.ts); `pieceOffset` is its CPU mirror for tests.
 */
import type { BreakableKind, DestructionCause, Vec3 } from '@r6/shared';

export const GRAVITY = 9.81;

export interface PieceMotion {
  /** Initial velocity (m/s, replay frame). */
  v0: Vec3;
  /** Spin axis (unit) and rate (rad/s). */
  axis: Vec3;
  omega: number;
  /** Flight time until landing (s). */
  tLand: number;
  /** Age at which the piece starts shrinking away (s; < 0 = never). */
  fadeAt: number;
  fadeDur: number;
}

export interface PieceInput {
  /** Piece rest centre (world) and half extents. */
  pivot: Vec3;
  half: Vec3;
  /** Floor height under the piece (world z). */
  floorZ: number;
  kind: BreakableKind;
  cause?: DestructionCause;
  /** Event direction of travel, impact point and blast radius, when known. */
  dir?: Vec3;
  pos?: Vec3;
  radius?: number;
  /** Surface normal of the object (walls, windows), when known. */
  normal?: Vec3;
  seed: number;
}

/** Small integer hash → [0, 1) sequence (deterministic, platform-independent). */
export function seeded(seed: number): () => number {
  let a = (seed ^ 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pieceSeed(object: number, piece: number): number {
  return (Math.imul(object + 1, 73856093) ^ Math.imul(piece + 1, 19349663)) >>> 0;
}

const FADE: Partial<Record<BreakableKind, [number, number]>> = {
  glass: [0.6, 0.8],
  window: [0.6, 0.8],
  barricade: [5, 2],
};

export function pieceMotion(p: PieceInput): PieceMotion {
  const rnd = seeded(p.seed);
  const blast = p.cause === 'explosion' || p.cause === 'breach';
  // push direction: blast centre → piece, else the hit direction, else the surface normal, else random
  let d: Vec3 | null = null;
  if (blast && p.pos) {
    const r: Vec3 = [p.pivot[0] - p.pos[0], p.pivot[1] - p.pos[1], p.pivot[2] - p.pos[2]];
    if (Math.hypot(...r) > 1e-3) d = r;
  }
  if (!d && p.dir && Math.hypot(...p.dir) > 1e-3) d = [...p.dir];
  if (!d && p.normal && Math.hypot(...p.normal) > 1e-3) d = [...p.normal];
  if (!d) {
    const a = rnd() * Math.PI * 2;
    d = [Math.cos(a), Math.sin(a), 0];
  }
  const hl = Math.hypot(d[0], d[1]) || 1;
  let dx = d[0] / hl;
  let dy = d[1] / hl;
  // ±35° spread around the push direction
  const spread = (rnd() - 0.5) * 1.2;
  const c = Math.cos(spread);
  const s = Math.sin(spread);
  [dx, dy] = [dx * c - dy * s, dx * s + dy * c];
  let speed: number;
  let up: number;
  if (blast) {
    const falloff =
      p.pos && p.radius
        ? Math.max(
            0.35,
            1 -
              Math.hypot(p.pivot[0] - p.pos[0], p.pivot[1] - p.pos[1], p.pivot[2] - p.pos[2]) /
                (p.radius * 1.5),
          )
        : 1;
    speed = (3 + rnd() * 4) * falloff;
    up = (0.8 + rnd() * 2.2) * falloff;
  } else if (p.cause === 'melee' || p.cause === 'shotgun') {
    speed = 1 + rnd() * 1.6;
    up = rnd() * 0.9;
  } else {
    speed = 0.4 + rnd() * 1.2;
    up = rnd() * 0.5;
  }
  if (p.kind === 'glass' || p.kind === 'window') speed *= 0.6; // shards mostly drop
  const v0: Vec3 = [dx * speed, dy * speed, up];
  // landing: the piece's lowest point (its smallest half extent once it tumbles) reaches the floor
  const h = Math.min(p.half[0], p.half[1], p.half[2]);
  const drop = p.pivot[2] - h - p.floorZ;
  const tLand = drop > 0 ? (up + Math.sqrt(up * up + 2 * GRAVITY * drop)) / GRAVITY : 0;
  const ax = rnd() * 2 - 1;
  const ay = rnd() * 2 - 1;
  const az = rnd() * 2 - 1;
  const al = Math.hypot(ax, ay, az) || 1;
  const omega = (blast ? 4 : 1.5) + rnd() * (blast ? 8 : 4);
  const fade = FADE[p.kind];
  return {
    v0,
    axis: [ax / al, ay / al, az / al],
    omega,
    tLand,
    fadeAt: fade ? tLand + fade[0] : -1,
    fadeDur: fade ? fade[1] : 0,
  };
}

/** Piece displacement (offset of the pivot), rotation angle and scale at `age` seconds after the break. */
export function pieceOffset(m: PieceMotion, age: number): { offset: Vec3; angle: number; scale: number } {
  const a = Math.max(0, age);
  const t = Math.min(a, m.tLand);
  const scale =
    m.fadeAt >= 0 && a > m.fadeAt ? 1 - Math.min(1, (a - m.fadeAt) / Math.max(1e-3, m.fadeDur)) : 1;
  return {
    offset: [m.v0[0] * t, m.v0[1] * t, m.v0[2] * t - 0.5 * GRAVITY * t * t],
    angle: m.omega * t,
    scale,
  };
}

/** Horizontal landing position of a piece (for the floor lookup under it). */
export function landingXY(pivot: Vec3, m: PieceMotion): [number, number] {
  return [pivot[0] + m.v0[0] * m.tLand, pivot[1] + m.v0[1] * m.tLand];
}
