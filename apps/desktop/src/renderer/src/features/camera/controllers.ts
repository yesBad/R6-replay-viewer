/**
 * Followed-player camera controllers:
 *   fpv      what the player saw: pawn eye (stance / lean / ADS / DBNO / death cam), or the drone or
 *            camera they are looking through (dead players watching cameras included)
 *   device   always the device POV when there is one (viewed device, else their own active drone),
 *            pawn eye otherwise
 *   follow3p over-the-shoulder boom with wall collision (ctx.raycast), smoothed yaw/pitch, and the
 *            view converging on the player's aim point so the screen centre is where they aim
 */
import {
  lerpAngle,
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type Vec3,
  type ViewState,
  yawPitchFromQuat,
} from '@r6/shared';
import type { CameraModeController, EngineContext } from '../engine/context';
import { castStatic, sweep } from './collide';
import { expSmoothing } from './curves';
import {
  type DevicePolicy,
  type FollowState,
  leanClampedEye,
  newFollowState,
  resetFollow,
  resolveFollowView,
} from './follow';
import { zoomToFov } from './fov';
import { type CameraRig, MODE_BLEND } from './rig';
import type { SampledView } from './sampler';

export type ResetReason = 'seek' | 'round';

export interface ResettableController extends CameraModeController {
  /** Drop smoothing / transition state (seek, new round). */
  reset(ctx: EngineContext, reason: ResetReason): void;
}

function toView(v: SampledView, eye: Vec3, q: Quat, fovDeg: number): ViewState & Partial<SampledView> {
  return { ...v, eye, q, fovDeg };
}

function eyeController(mode: 'fpv' | 'device', rig: CameraRig, policy: DevicePolicy): ResettableController {
  const st: FollowState = newFollowState();
  return {
    mode,
    activate(ctx) {
      resetFollow(st, ctx.followed);
      rig.blendFromLast(MODE_BLEND);
    },
    reset(ctx) {
      resetFollow(st, ctx.followed);
    },
    update(ctx) {
      const v = resolveFollowView(ctx, st, rig, policy);
      if (!v) return null;
      const eye = v.mode === 'pawn' || v.mode === 'dbno' ? leanClampedEye(ctx, v) : v.eye;
      const p = rig.apply(ctx, { eye, q: v.q, fovDeg: v.fovDeg });
      return toView(v, p.eye, p.q, p.fovDeg);
    },
  };
}

export function createFpv(rig: CameraRig): ResettableController {
  return eyeController('fpv', rig, 'auto');
}

export function createDevice(rig: CameraRig): ResettableController {
  return eyeController('device', rig, 'force');
}

/** Over-the-shoulder boom geometry (m). */
export const FOLLOW3P = {
  shoulder: 0.5,
  lift: 0.2,
  boom: 2.4,
  minBoom: 0.3,
  margin: 0.25,
  pitchLimit: 1.2,
  /** Orientation smoothing (s), boom ease-out (s), aim-distance smoothing (s). */
  turnTau: 0.09,
  boomOutTau: 0.35,
  aimTau: 0.15,
  aimMin: 3,
  aimMax: 60,
  aimDefault: 30,
};

export function createFollow3p(rig: CameraRig): ResettableController & { state: Follow3pState } {
  const st: FollowState = newFollowState();
  const s: Follow3pState = { init: false, yaw: 0, pitch: 0, boom: FOLLOW3P.boom, aim: FOLLOW3P.aimDefault };
  return {
    mode: 'follow3p',
    state: s,
    activate(ctx) {
      resetFollow(st, ctx.followed);
      s.init = false;
      rig.blendFromLast(MODE_BLEND);
    },
    reset(ctx) {
      resetFollow(st, ctx.followed);
      s.init = false;
    },
    update(ctx) {
      const before = st.lastFollowed;
      const v = resolveFollowView(ctx, st, rig, 'never');
      if (!v) return null;
      if (before !== undefined && before !== ctx.followed) s.init = false;
      const pose = follow3pPose(ctx, v, s, ctx.dt);
      const p = rig.apply(ctx, pose);
      return toView(v, p.eye, p.q, p.fovDeg);
    },
  };
}

export interface Follow3pState {
  init: boolean;
  yaw: number;
  pitch: number;
  boom: number;
  aim: number;
}

/** One follow3p step (exported for tests). */
export function follow3pPose(
  ctx: Pick<EngineContext, 'raycast' | 'settings'>,
  v: Pick<SampledView, 'eye' | 'q' | 'leanOffset'>,
  s: Follow3pState,
  dt: number,
): { eye: Vec3; q: Quat; fovDeg: number } {
  const c = FOLLOW3P;
  const yp = yawPitchFromQuat(v.q);
  if (!s.init) {
    s.yaw = yp.yaw;
    s.pitch = yp.pitch;
    s.boom = c.boom;
    s.aim = c.aimDefault;
  } else {
    const k = expSmoothing(dt, c.turnTau);
    s.yaw = lerpAngle(s.yaw, yp.yaw, k);
    s.pitch += (yp.pitch - s.pitch) * k;
  }
  const pitch = Math.max(-c.pitchLimit, Math.min(c.pitchLimit, s.pitch));
  const qb = quatFromYawPitch(s.yaw, pitch);
  const right = quatRotate(qb, [1, 0, 0]);
  const fwd = quatRotate(qb, [0, 1, 0]);
  // pivot = head (eye without the lean offset)
  const lo = v.leanOffset ?? [0, 0, 0];
  const pivot: Vec3 = [v.eye[0] - lo[0], v.eye[1] - lo[1], v.eye[2] - lo[2]];
  const shoulderGoal: Vec3 = [
    pivot[0] + right[0] * c.shoulder,
    pivot[1] + right[1] * c.shoulder,
    pivot[2] + right[2] * c.shoulder + c.lift,
  ];
  const shoulder = sweep(ctx, pivot, shoulderGoal, c.margin).point;
  const back: Vec3 = [-fwd[0], -fwd[1], -fwd[2]];
  const hit = castStatic(ctx, shoulder, back, c.boom + c.margin);
  const target = hit ? Math.max(c.minBoom, Math.min(c.boom, hit.distance - c.margin)) : c.boom;
  if (!s.init || target < s.boom) s.boom = target;
  else s.boom += (target - s.boom) * expSmoothing(dt, c.boomOutTau);
  const cam: Vec3 = [
    shoulder[0] + back[0] * s.boom,
    shoulder[1] + back[1] * s.boom,
    shoulder[2] + back[2] * s.boom,
  ];
  // converge on the aim point
  const vf = quatRotate(v.q, [0, 1, 0]);
  const aimHit = castStatic(ctx, v.eye, vf, c.aimMax);
  const aimTarget = aimHit ? Math.max(c.aimMin, aimHit.distance) : c.aimDefault;
  s.aim = s.init ? s.aim + (aimTarget - s.aim) * expSmoothing(dt, c.aimTau) : aimTarget;
  s.init = true;
  const aimPoint: Vec3 = [v.eye[0] + vf[0] * s.aim, v.eye[1] + vf[1] * s.aim, v.eye[2] + vf[2] * s.aim];
  const dx = aimPoint[0] - cam[0];
  const dy = aimPoint[1] - cam[1];
  const dz = aimPoint[2] - cam[2];
  const h = Math.hypot(dx, dy);
  const q = h > 1e-4 ? quatFromYawPitch(Math.atan2(-dx, dy), Math.atan2(dz, h)) : qb;
  return { eye: cam, q, fovDeg: zoomToFov(ctx.settings.camera.fovDeg, 1) };
}
