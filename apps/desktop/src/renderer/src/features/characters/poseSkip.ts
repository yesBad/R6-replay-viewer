/**
 * Unit 103 (character CPU): which players need no pose this frame.
 *
 * Every player used to be posed every frame (clip sampling, 3P aim, reload, melee, shield layers, the bone
 * writes and their upload), wherever the camera looked: the frustum cull (./cull.ts) only skipped the draw.
 * The pose is a pure function of replay time except the state `drive.ts` carries between frames (gait,
 * stance / lean smoothing, the locomotion cycle phase), so a skipped player only needs that state advanced
 * (`stepDrive`, `advanceLocoPhase`) to be posed exactly as before on the frame it is shown again.
 *
 *   - `charPoseCull` (default on): a player whose cull sphere (CULL_SPHERE plus POSE_CULL_MARGIN_M) is
 *     outside the main camera's frustum, widened on screen by the name tag's size, is not posed. The root
 *     still moves (the draw cull tests the same sphere, a bit smaller, so the stale bones never draw in the
 *     main view).
 *   - `charAnimRate` (default off; a low-end lever): a small player is posed every 2nd frame below 64 px and
 *     every 4th below 32 px (projected standing height, ./lod.ts), staggered by player index. In between, the
 *     root follows the replay with the last pose. Target 60 fps (unit 102) engages it as a CPU step
 *     (`ANIM_RATE_STEP`) when the CPU tick is over budget.
 *   - `boneUploadDirty` (default on, ./character.ts `SkinnedRig.apply`): bones are written, and their skin
 *     matrices recomputed and uploaded, only when the pose changed (paused frames, settled bodies).
 *
 * Never skipped (`mustPose`): the followed player; a player whose muzzle-flash sprite shows (fx reads its
 * position for the flash mesh and light); a frame where another view draws the characters (the static sun
 * shadow map refresh, the minimap's live 3D pass); a downed or reviving player and a player within
 * `dyingFor` of death (their clips blend the live locomotion pose, which advances the cycle phase).
 */
import * as THREE from 'three';
import { type QualityStep, qualityOverrides } from '../engine/AdaptiveQuality';
import { CULL_SPHERE } from './cull';

export interface CharCpuFlags {
  /** Skip the pose of players off the main view. */
  poseCull: boolean;
  /** Pose small players at a lower rate. */
  animRate: boolean;
  /** Projected heights (px): below ratePx[k] a player is posed every rateEvery[k]-th frame. */
  ratePx: number[];
  rateEvery: number[];
  /** Write bones (and upload them) only when the pose changed. */
  boneDirty: boolean;
  /**
   * Unit 120 (`charSkinShare`): skinned meshes of a rig with the same binding (a GLB node's primitives) share one
   * skeleton: one bone write, one set of skin matrices and one bone texture. Read when a rig is built; changing it
   * rebuilds the characters' views.
   */
  skinShare: boolean;
}

export const CHAR_CPU_DEFAULTS: Readonly<CharCpuFlags> = Object.freeze({
  poseCull: true,
  animRate: false,
  ratePx: [64, 32],
  rateEvery: [2, 4],
  boneDirty: true,
  skinShare: true,
});

export const charCpuFlags: CharCpuFlags = {
  ...CHAR_CPU_DEFAULTS,
  ratePx: [...CHAR_CPU_DEFAULTS.ratePx],
  rateEvery: [...CHAR_CPU_DEFAULTS.rateEvery],
};

/** Per-frame and running counters (`characters` test hook `cpu`). */
export const charCpuStats = {
  /** This frame: players posed, skipped off screen, skipped by the animation rate. */
  posed: 0,
  culled: 0,
  rated: 0,
  /** Running: pose writes skipped / done by `boneUploadDirty`. */
  boneSkips: 0,
  boneWrites: 0,
};

export function resetCharCpuFlags(): void {
  Object.assign(charCpuFlags, CHAR_CPU_DEFAULTS, {
    ratePx: [...CHAR_CPU_DEFAULTS.ratePx],
    rateEvery: [...CHAR_CPU_DEFAULTS.rateEvery],
  });
}

const numbers = (x: unknown): x is number[] =>
  Array.isArray(x) && x.every((v) => typeof v === 'number' && Number.isFinite(v));

/**
 * The animation-rate switch (`charAnimRate`), for the e2e hook and the adaptive quality controller: on / off,
 * optionally with its thresholds (px, descending) and frame intervals.
 */
export function setAnimRate(on: boolean, opts?: { px?: number[]; every?: number[] }): void {
  charCpuFlags.animRate = on;
  if (numbers(opts?.px)) charCpuFlags.ratePx = [...opts.px];
  if (numbers(opts?.every)) charCpuFlags.rateEvery = opts.every.map((n) => Math.max(1, Math.round(n)));
}

/**
 * `engine.experiment` keys: `charPoseCull` (boolean), `charAnimRate` (boolean or `{ on, px, every }`),
 * `boneUploadDirty` (boolean), unit 120's `charSkinShare` (boolean); `charCpuState` reports them.
 */
export function setCharCpuFlags(o: Record<string, unknown>): void {
  if (typeof o.charPoseCull === 'boolean') charCpuFlags.poseCull = o.charPoseCull;
  if (typeof o.boneUploadDirty === 'boolean') charCpuFlags.boneDirty = o.boneUploadDirty;
  if (typeof o.charSkinShare === 'boolean') charCpuFlags.skinShare = o.charSkinShare;
  const r = o.charAnimRate;
  if (typeof r === 'boolean') setAnimRate(r);
  else if (r && typeof r === 'object') {
    const c = r as { on?: unknown; px?: unknown; every?: unknown };
    setAnimRate(typeof c.on === 'boolean' ? c.on : true, {
      px: numbers(c.px) ? c.px : undefined,
      every: numbers(c.every) ? c.every : undefined,
    });
  }
}

/** The switches as `engine.experiment` reports them. */
export function charCpuState(): Record<string, unknown> {
  const f = charCpuFlags;
  return {
    charPoseCull: f.poseCull,
    charAnimRate: { on: f.animRate, px: [...f.ratePx], every: [...f.rateEvery] },
    // in effect: the switch or Target 60 fps's step (`ANIM_RATE_STEP`)
    charAnimRateActive: animRateOn(f),
    boneUploadDirty: f.boneDirty,
    charSkinShare: f.skinShare,
  };
}

/**
 * Target 60 fps (unit 102): the animation rate as a CPU step of the ladder, after the minimap refresh (the
 * characters register it). Engaged, it sets `extra.charAnimRate`, which `animRateOn` reads; the
 * `engine.experiment` switch is left alone. Not verified: the saving depends on how many players are small on
 * screen, and the look change (a pose up to 3 frames old under 64 px) is small enough to keep.
 */
export const ANIM_RATE_STEP: QualityStep = {
  id: 'charAnimRate',
  kind: 'cpu',
  label: 'Anim rate (small)',
  factor: 0.95,
  verify: false,
  // the switch is on already: the step would change nothing
  available: () => !charCpuFlags.animRate,
  apply: (o) => {
    o.extra.charAnimRate = 1;
  },
};

/** The animation rate is in effect: the `charAnimRate` switch, or Target 60 fps's step. */
export function animRateOn(f: Pick<CharCpuFlags, 'animRate'> = charCpuFlags): boolean {
  return f.animRate || (qualityOverrides.current.extra.charAnimRate ?? 0) > 0;
}

/** Frame interval for a player of this projected height (px): 1 = every frame. */
export function animRateEvery(
  heightPx: number,
  f: Pick<CharCpuFlags, 'ratePx' | 'rateEvery'> = charCpuFlags,
): number {
  let every = 1;
  for (let k = 0; k < f.ratePx.length; k++)
    if (heightPx < f.ratePx[k]) every = Math.max(every, Math.max(1, Math.round(f.rateEvery[k] ?? 1)));
  return every;
}

/** Player `index` is posed on frames where (frame + index) % every is 0: staggered, so a frame poses a share. */
export function rateSkips(frame: number, index: number, every: number): boolean {
  return every > 1 && (frame + index) % every !== 0;
}

/** Seconds after death within which a body is always posed (its clips blend the live pose until ~0.7 s). */
export const DYING_S = 3;

export interface PoseNeeds {
  followed: boolean;
  /** Its muzzle-flash sprite shows this frame. */
  flashing: boolean;
  /** Another view draws the characters this frame (shadow-map refresh, the minimap's 3D pass). */
  otherViews: boolean;
  /** DBNO / revive state (`downStateAt`) or the revive's DBNO blend. */
  down: boolean;
  alive: boolean;
  /** Seconds since death (dead players). */
  deadFor: number | undefined;
  /** How long a body is always posed after death (s): max(DYING_S, the death clip's length). */
  dyingFor: number;
}

/** A player that must be posed this frame wherever the camera looks. */
export function mustPose(n: PoseNeeds): boolean {
  if (n.followed || n.flashing || n.otherViews || n.down) return true;
  // a body is settled only with a death time past the blend (NaN / undefined: posed)
  return !n.alive && !(n.deadFor !== undefined && n.deadFor >= n.dyingFor);
}

export type PoseSkip = 'cull' | 'rate' | null;

/**
 * Why a player's pose is skipped this frame, or null to pose it. `outside`: its sphere is off the main view;
 * `every`: its animation-rate interval; `fresh`: it was drawn with a current pose in the previous frame (a
 * rate skip keeps that pose, so not one from before it left the view or a seek; an off-screen player needs
 * none); `snap`: a seek / first frame.
 */
export function poseSkipOf(
  n: PoseNeeds,
  s: { outside: boolean; every: number; frame: number; index: number; fresh: boolean; snap: boolean },
  f: Pick<CharCpuFlags, 'poseCull' | 'animRate'> = charCpuFlags,
): PoseSkip {
  if (mustPose(n)) return null;
  if (f.poseCull && s.outside) return 'cull';
  if (f.animRate && s.fresh && !s.snap && rateSkips(s.frame, s.index, s.every)) return 'rate';
  return null;
}

/** Extra radius (m) of the pose test over the draw cull's sphere: a skipped pose is never drawn in view. */
export const POSE_CULL_MARGIN_M = 0.25;
/** Screen margin (CSS px) of the pose test: the name tag's half width (26 px tall, 512:112) and a little. */
export const TAG_MARGIN_PX = 72;
export const EDGE_MARGIN_PX = 16;

const _s = new THREE.Sphere();
const _m = new THREE.Matrix4();
const _c = new THREE.Vector3();

/** The main camera's frustum widened by a screen margin, tested against characters' cull spheres. */
export class PoseCuller {
  readonly frustum = new THREE.Frustum();
  private world: THREE.Object3D | null = null;
  private radius = 0;

  /**
   * Once per frame after the camera is placed: `world` is the replay-frame root, `width` / `height` the view
   * (CSS px), `marginPx` how far past each edge still counts as on screen.
   */
  begin(camera: THREE.Camera, world: THREE.Object3D, width: number, height: number, marginPx: number): void {
    camera.updateWorldMatrix(true, false);
    const sx = width > 0 ? width / (width + 2 * marginPx) : 1;
    const sy = height > 0 ? height / (height + 2 * marginPx) : 1;
    // NDC scaled towards the centre: the edges move out by marginPx
    _m.makeScale(sx, sy, 1).multiply(camera.projectionMatrix).multiply(camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(_m, camera.coordinateSystem, camera.reversedDepth);
    this.world = world;
    this.radius = (CULL_SPHERE.radius + POSE_CULL_MARGIN_M) * world.matrixWorld.getMaxScaleOnAxis();
  }

  /** The character with its feet at `pos` and body yaw `yaw` (replay frame) is entirely off the view. */
  outside(pos: ArrayLike<number>, yaw: number): boolean {
    const w = this.world;
    if (!w) return false;
    const c = CULL_SPHERE.center;
    const cos = Math.cos(yaw);
    const sin = Math.sin(yaw);
    _c.set(pos[0] + c.x * cos - c.y * sin, pos[1] + c.x * sin + c.y * cos, pos[2] + c.z).applyMatrix4(
      w.matrixWorld,
    );
    _s.center.copy(_c);
    _s.radius = this.radius;
    return !this.frustum.intersectsSphere(_s);
  }
}
