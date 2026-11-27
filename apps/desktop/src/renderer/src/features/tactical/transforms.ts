/**
 * Pure 2D math for the tactical overhead / minimap (unit-tested): view framing, pan/zoom, minimap
 * projection, trails, death positions, device teams and marker geometry. Replay frame: metres, Z up,
 * yaw 0 = +Y, counter-clockwise seen from above.
 *
 * `sx` parameters: −1 when the world root is mirrored (WORLD_ROOT_SCALE / MIRROR_X), which flips what
 * appears on the screen's right in a heading-up top-down view; 1 otherwise (the default).
 */
import {
  clamp,
  type DeviceSnapshot,
  type PlayerTrack,
  type Quat,
  type RoundData,
  sampleVec3,
  type TeamIndex,
  type Vec3,
  yawPitchFromQuat,
} from '@r6/shared';

export type Vec2 = [number, number];

export const ZOOM_MIN_HALF = 4;
export const ZOOM_MAX_HALF = 160;

export function clampHalfHeight(h: number): number {
  return clamp(h, ZOOM_MIN_HALF, ZOOM_MAX_HALF);
}

/** Heading of a replay-frame orientation (radians, 0 = +Y, CCW from above). */
export function yawOf(q: Readonly<Quat>): number {
  return yawPitchFromQuat(q).yaw;
}

/** Unit forward vector (replay XY) for a yaw. */
export function forwardXY(yaw: number): Vec2 {
  return [-Math.sin(yaw), Math.cos(yaw)];
}

/** Horizontal FOV (radians) from a vertical FOV in degrees and an aspect ratio. */
export function horizontalFov(vFovDeg: number, aspect = 16 / 9): number {
  const v = (Math.max(1, Math.min(170, vFovDeg)) * Math.PI) / 180;
  return 2 * Math.atan(Math.tan(v / 2) * aspect);
}

/** Exponential smoothing factor for a frame of `dt` seconds with rate `k` (1/s). */
export function smoothing(dt: number, k: number): number {
  return 1 - Math.exp(-Math.max(0, dt) * k);
}

// ── overhead framing (north up: replay +Y up on screen, +X right — left when mirrored) ──

/** World XY under a screen point given in NDC (−1..1, +y up). */
export function screenToWorld(ndc: Vec2, centre: Vec2, halfHeight: number, aspect: number, sx = 1): Vec2 {
  return [centre[0] + sx * ndc[0] * halfHeight * aspect, centre[1] + ndc[1] * halfHeight];
}

/** NDC of a world XY point. */
export function worldToScreen(p: Vec2, centre: Vec2, halfHeight: number, aspect: number, sx = 1): Vec2 {
  return [(sx * (p[0] - centre[0])) / (halfHeight * aspect), (p[1] - centre[1]) / halfHeight];
}

/** New centre after zooming from `half` to `nextHalf` so that world point `anchor` stays put on screen. */
export function zoomAt(centre: Vec2, half: number, nextHalf: number, anchor: Vec2): Vec2 {
  const k = nextHalf / half;
  return [anchor[0] + (centre[0] - anchor[0]) * k, anchor[1] + (centre[1] - anchor[1]) * k];
}

/** World delta for a pointer drag of (dx, dy) CSS px (dragging moves the map with the cursor). */
export function dragToWorld(dxPx: number, dyPx: number, metresPerPx: number, sx = 1): Vec2 {
  return [-sx * dxPx * metresPerPx, dyPx * metresPerPx];
}

/** Metres per CSS pixel for an orthographic view of half-height `half` on a viewport `heightPx` tall. */
export function metresPerPixel(half: number, heightPx: number): number {
  return (2 * half) / Math.max(1, heightPx);
}

// ── minimap (centred on the followed player, rotated so their heading points up) ──

export interface MinimapFrame {
  centre: Vec2;
  /** Heading that points up on the map. */
  yaw: number;
  /** Metres from centre to edge. */
  range: number;
  /** Square size in px. */
  size: number;
  /** −1 when the world root is mirrored (default 1). */
  sx?: number;
}

/** Pixel position (+x right, +y down) of a world XY point on the minimap. */
export function minimapProject(f: MinimapFrame, p: Vec2): Vec2 {
  const dx = p[0] - f.centre[0];
  const dy = p[1] - f.centre[1];
  const fw = forwardXY(f.yaw);
  // right = forward × up(Z) = (fw.y, −fw.x); a mirrored world shows it on the left
  const along = dx * fw[0] + dy * fw[1];
  const across = (f.sx ?? 1) * (dx * fw[1] - dy * fw[0]);
  const k = f.size / 2 / f.range;
  return [f.size / 2 + across * k, f.size / 2 - along * k];
}

/** Screen-up direction (replay XY) for a camera rotated to `yaw` (north-up = yaw 0). */
export function upVectorFor(yaw: number): Vec2 {
  return forwardXY(yaw);
}

// ── trails ──

export interface TrailOptions {
  /** Trail length in seconds. */
  seconds: number;
  /** Sampling step in seconds. */
  step: number;
  /** Break the trail when consecutive samples are farther apart than this (teleport / respawn). */
  maxJump?: number;
}

/**
 * Sample the last `seconds` of a player track ending at `t` into `out` (xyz triples, oldest first).
 * Stops at the first sample time of the track / its presence span and at jumps. Returns the count.
 */
export function sampleTrail(
  track: PlayerTrack | undefined,
  t: number,
  opts: TrailOptions,
  out: Float32Array,
): number {
  if (!track?.t.length) return 0;
  const cap = Math.floor(out.length / 3);
  const n = Math.min(cap, Math.floor(opts.seconds / opts.step) + 1);
  let start = track.t[0];
  for (const s of track.presence) if (s.start <= t && (s.end === undefined || t <= s.end)) start = s.start;
  if (t < start) return 0;
  const tmp: Vec3 = [0, 0, 0];
  // newest → oldest, then reverse in place
  let count = 0;
  let px = 0;
  let py = 0;
  const maxJump = opts.maxJump ?? 4;
  for (let i = 0; i < n; i++) {
    const ts = t - i * opts.step;
    if (ts < start) break;
    sampleVec3(track.t, track.pos, ts, tmp, { maxGap: 1 });
    if (count > 0 && Math.hypot(tmp[0] - px, tmp[1] - py) > maxJump) break;
    out[count * 3] = tmp[0];
    out[count * 3 + 1] = tmp[1];
    out[count * 3 + 2] = tmp[2];
    px = tmp[0];
    py = tmp[1];
    count++;
  }
  for (let a = 0, b = count - 1; a < b; a++, b--) {
    for (let k = 0; k < 3; k++) {
      const v = out[a * 3 + k];
      out[a * 3 + k] = out[b * 3 + k];
      out[b * 3 + k] = v;
    }
  }
  return count;
}

/**
 * Triangle-strip ribbon (as indexed triangles) of half-width `hw` around a 2D polyline at height `z`.
 * Writes positions (xyz) and per-vertex alpha (oldest 0 → newest `alpha`). Returns the index count.
 */
export function buildRibbon(
  pts: Float32Array,
  count: number,
  hw: number,
  z: number,
  alpha: number,
  positions: Float32Array,
  alphas: Float32Array,
): number {
  if (count < 2) return 0;
  for (let i = 0; i < count; i++) {
    const a = Math.max(0, i - 1);
    const b = Math.min(count - 1, i + 1);
    let dx = pts[b * 3] - pts[a * 3];
    let dy = pts[b * 3 + 1] - pts[a * 3 + 1];
    const len = Math.hypot(dx, dy);
    if (len > 1e-6) {
      dx /= len;
      dy /= len;
    } else {
      dx = 0;
      dy = 1;
    }
    // normal = (−dy, dx)
    const nx = -dy * hw;
    const ny = dx * hw;
    const x = pts[i * 3];
    const y = pts[i * 3 + 1];
    const o = i * 6;
    positions[o] = x + nx;
    positions[o + 1] = y + ny;
    positions[o + 2] = z;
    positions[o + 3] = x - nx;
    positions[o + 4] = y - ny;
    positions[o + 5] = z;
    const al = alpha * (i / (count - 1)) ** 1.5;
    alphas[i * 2] = al;
    alphas[i * 2 + 1] = al;
  }
  return (count - 1) * 6;
}

/** Index buffer for `buildRibbon` with capacity `n` points. */
export function ribbonIndices(n: number): Uint16Array {
  const idx = new Uint16Array(Math.max(0, n - 1) * 6);
  for (let i = 0; i < n - 1; i++) {
    const a = i * 2;
    const o = i * 6;
    idx[o] = a;
    idx[o + 1] = a + 1;
    idx[o + 2] = a + 2;
    idx[o + 3] = a + 1;
    idx[o + 4] = a + 3;
    idx[o + 5] = a + 2;
  }
  return idx;
}

/** Write the rim of a unit fan along +Y spanning `angle` into `positions` (centre vertex first, at 0). */
export function writeFanRim(positions: Float32Array, angle: number, segments: number): void {
  for (let i = 0; i <= segments; i++) {
    const a = -angle / 2 + (angle * i) / segments;
    // yaw a: forward = (−sin a, cos a)
    positions[(i + 1) * 3] = -Math.sin(a);
    positions[(i + 1) * 3 + 1] = Math.cos(a);
    positions[(i + 1) * 3 + 2] = 0;
  }
}

/**
 * Fan (sector) geometry pointing along +Y with total angle `angle` (radians), unit radius.
 * Returns positions (xyz, centre first) and per-vertex alpha (centre `alpha`, rim 0) plus indices.
 */
export function buildFan(
  angle: number,
  segments: number,
  alpha: number,
): { positions: Float32Array; alphas: Float32Array; indices: Uint16Array } {
  const positions = new Float32Array((segments + 2) * 3);
  const alphas = new Float32Array(segments + 2);
  const indices = new Uint16Array(segments * 3);
  alphas[0] = alpha;
  writeFanRim(positions, angle, segments);
  for (let i = 0; i < segments; i++) {
    indices[i * 3] = 0;
    indices[i * 3 + 1] = i + 1;
    indices[i * 3 + 2] = i + 2;
  }
  return { positions, alphas, indices };
}

// ── round-derived marker data ──

export interface DeathMark {
  t: number;
  pos: Vec3;
}

const deathCache = new WeakMap<RoundData, Map<number, DeathMark>>();

/** Death position per player index (from kill events, sampled from the victim's track). */
export function deathMarks(round: RoundData): Map<number, DeathMark> {
  const hit = deathCache.get(round);
  if (hit) return hit;
  const out = new Map<number, DeathMark>();
  for (const e of round.events) {
    if (e.kind !== 'kill') continue;
    const tr = round.tracks[e.victim];
    if (!tr?.t.length) continue;
    const pos: Vec3 = [0, 0, 0];
    sampleVec3(tr.t, tr.pos, e.t, pos, { maxGap: 1 });
    out.set(e.victim, { t: e.t, pos });
  }
  deathCache.set(round, out);
  return out;
}

/** Team of a device: its owner's team, else defenders for cameras (attackers own drones). */
export function deviceTeam(
  round: RoundData,
  d: Pick<DeviceSnapshot, 'owner' | 'kind'>,
): TeamIndex | undefined {
  if (d.owner !== undefined) return round.players[d.owner]?.teamIndex;
  const atk = round.attackerTeam;
  if (atk === undefined) return undefined;
  if (d.kind === 'camera' || d.kind === 'blackEye') return atk === 0 ? 1 : 0;
  if (d.kind === 'drone') return atk;
  return undefined;
}

/**
 * Typical mounting height of a device above the walking surface, used to put wall/ceiling cameras on
 * the floor they watch (a 1F camera at 2.6 m must not count as 2F).
 */
export function mountHeight(kind: DeviceSnapshot['kind']): number {
  return kind === 'camera' || kind === 'blackEye' ? 1.8 : 0;
}

/** Marker height: just above the feet, but below the clip plane so it is never clipped away. */
export function markerZ(z: number, clipZ: number): number {
  return Math.min(z + 0.3, clipZ - 0.05);
}

/** Opacity multiplier for a marker on `floor` while viewing `viewFloor`. */
export function floorDim(floor: string | undefined, viewFloor: string | undefined): number {
  return floor === undefined || viewFloor === undefined || floor === viewFloor ? 1 : 0.35;
}
