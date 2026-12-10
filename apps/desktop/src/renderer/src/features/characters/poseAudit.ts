/**
 * Unit 136: a pose audit for the animation-quality triage (e2e hook `characters.poseAudit`). While it is on,
 * every posed third-person character adds one sample per frame: which path posed it (capsule, static mesh,
 * procedural rig, clip locomotion with the game's aim clips or with the procedural aim, a held item, an action
 * clip, a melee clip), how far each posed foot ends from the replay's foot target, and how far the barrel
 * points from the view direction while the player aims. Off (the default) it costs one boolean test per
 * character and frame.
 */
import type { Vec3 } from '@r6/shared';
import { deltaApply, qrot, qypr, vdist } from './math3';
import type { RigInput, RigPose } from './rig';
import { B, type RigSkeleton } from './skeleton';

export type PoseSource =
  | 'capsule'
  | 'static'
  | 'procedural'
  | 'clipAim'
  | 'clipProcAim'
  | 'held'
  | 'death'
  | 'down'
  | 'rappel'
  | 'melee';

/** Upper bounds (m) of the foot error histogram; the last bucket is everything above. */
export const FOOT_BINS = [0.02, 0.05, 0.1, 0.2] as const;
/** Upper bounds (degrees) of the barrel-to-view angle histogram. */
export const AIM_BINS = [2, 5, 10, 20] as const;

export interface PoseAuditStats {
  on: boolean;
  samples: number;
  sources: Record<string, number>;
  /** Foot error (posed foot to replay target) per foot sample, by `FOOT_BINS`. */
  foot: number[];
  /** Barrel-to-view angle while aiming (aim weight ≥ 0.95), by `AIM_BINS`, per weapon path. */
  aimClip: number[];
  aimProc: number[];
  /** Samples per operator name and source. */
  byOperator: Record<string, Record<string, number>>;
  /**
   * Aim samples over 20° by what was on top of the aim (`switch`: the holster / draw layer, `layered`: a later
   * layer such as the reload, `steep`: view pitch outside the sweep's −78…58°, `other`), and the first ones.
   */
  aimOut: Record<string, number>;
  /** `clipProcAim` samples by why the aim clips were not used (`empty:<held item>`, `noAimClips:<kind>`). */
  procWhy: Record<string, number>;
  aimOutFirst: {
    t: number;
    op: string;
    err: number;
    pitch: number;
    yaw: number;
    ads: number;
    cause: string;
  }[];
}

const empty = (): PoseAuditStats => ({
  on: false,
  samples: 0,
  sources: {},
  foot: [0, 0, 0, 0, 0],
  aimClip: [0, 0, 0, 0, 0],
  aimProc: [0, 0, 0, 0, 0],
  byOperator: {},
  aimOut: {},
  procWhy: {},
  aimOutFirst: [],
});

export const poseAudit: PoseAuditStats = empty();

/** `characters.poseAudit(on?)`: start (true) or stop (false) a record; returns the record so far. */
export function poseAuditHook(on?: boolean): PoseAuditStats {
  const out = JSON.parse(JSON.stringify(poseAudit)) as PoseAuditStats;
  if (on === true) Object.assign(poseAudit, empty(), { on: true });
  else if (on === false) poseAudit.on = false;
  return out;
}

export function bin(bins: readonly number[], x: number): number {
  for (let k = 0; k < bins.length; k++) if (x <= bins[k]) return k;
  return bins.length;
}

/** Angle (degrees) between the barrel (+Y of the weapon) and the view direction (aim yaw / pitch, body frame). */
export function aimError(
  weaponQ: Readonly<[number, number, number, number]>,
  aimYaw: number,
  aimPitch: number,
) {
  const f = qrot(weaponQ as [number, number, number, number], [0, 1, 0]);
  const v = qrot(qypr(aimYaw, aimPitch, 0), [0, 1, 0]);
  const d = Math.max(-1, Math.min(1, f[0] * v[0] + f[1] * v[1] + f[2] * v[2]));
  return (Math.acos(d) * 180) / Math.PI;
}

/** Distance (m) of each posed foot from its replay target (body frame), or null without targets. */
export function footErrors(sk: RigSkeleton, pose: RigPose, feet: { l: Vec3; r: Vec3 } | null | undefined) {
  if (!feet) return null;
  const C = sk.canon;
  const l = deltaApply(pose.deltas[B.LeftFoot], C[B.LeftFoot]);
  const r = deltaApply(pose.deltas[B.RightFoot], C[B.RightFoot]);
  return [vdist(l, feet.l), vdist(r, feet.r)];
}

export interface AuditSample {
  operator: string;
  source: PoseSource;
  sk?: RigSkeleton;
  pose?: RigPose;
  input?: RigInput;
  /** The aim weight the 3P aim layer used (1 − sprint, − lowering); undefined: not aiming / unknown. */
  aim?: number;
  /** Replay time, and what sat on top of the aim layer this frame (see `PoseAuditStats.aimOut`). */
  t?: number;
  switching?: boolean;
  layered?: boolean;
  /** Why a `clipProcAim` pose had no aim clips. */
  why?: string;
}

export function recordPose(s: AuditSample): void {
  const a = poseAudit;
  a.samples++;
  a.sources[s.source] = (a.sources[s.source] ?? 0) + 1;
  const op = a.byOperator[s.operator] ?? {};
  a.byOperator[s.operator] = op;
  op[s.source] = (op[s.source] ?? 0) + 1;
  if (s.why) a.procWhy[s.why] = (a.procWhy[s.why] ?? 0) + 1;
  const { sk, pose, input } = s;
  if (!sk || !pose || !input) return;
  const upright = input.prone < 0.5 && input.dbno < 0.5 && input.deadFor === undefined;
  if (upright && (s.source === 'clipAim' || s.source === 'clipProcAim' || s.source === 'procedural')) {
    const e = footErrors(sk, pose, input.feet);
    if (e) for (const x of e) a.foot[bin(FOOT_BINS, x)]++;
  }
  if (upright && pose.weapon && (s.aim ?? 0) >= 0.95 && input.weapon.kind !== 'none') {
    const err = aimError(pose.weapon.q, input.aimYaw, input.aimPitch);
    (s.source === 'clipAim' ? a.aimClip : a.aimProc)[bin(AIM_BINS, err)]++;
    if (err > AIM_BINS[AIM_BINS.length - 1]) {
      const deg = 180 / Math.PI;
      const pitch = input.aimPitch * deg;
      const cause = s.switching
        ? 'switch'
        : s.layered
          ? 'layered'
          : pitch > 58 || pitch < -78
            ? 'steep'
            : `other-${s.source}`;
      a.aimOut[cause] = (a.aimOut[cause] ?? 0) + 1;
      if (a.aimOutFirst.length < 40)
        a.aimOutFirst.push({
          t: Math.round((s.t ?? 0) * 100) / 100,
          op: s.operator,
          err: Math.round(err),
          pitch: Math.round(pitch),
          yaw: Math.round(input.aimYaw * deg),
          ads: Math.round(input.weapon.ads * 100) / 100,
          cause,
        });
    }
  }
}
