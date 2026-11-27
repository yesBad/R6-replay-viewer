/**
 * CameraRig: the one place that writes the perspective camera. Holds short transitions (mode switches,
 * player switches) on top of whatever pose the active controller wants this frame, so a blend converges
 * onto a moving target instead of a stale one.
 *
 * The rig clock is wall time, ticked by the camera system every frame (also while overhead is active),
 * so "the last pose is fresh" means "a camera controller of ours drew the previous frame".
 */
import { type Quat, slerp, type Vec3 } from '@r6/shared';
import { applyCameraPose, type EngineContext } from '../engine/context';
import { smootherstep } from './curves';
import { viewportFov } from './fov';

export interface Pose {
  eye: Vec3;
  q: Quat;
  /** Vertical FOV before the viewport-aspect correction. */
  fovDeg: number;
}

/** Mode switch blend (s). */
export const MODE_BLEND = 0.35;
/** Player switches farther apart than this cut instead of blending (m). */
export const PLAYER_BLEND_MAX_DIST = 40;

export function playerBlendDuration(distance: number): number {
  return Math.min(0.5, 0.25 + distance * 0.006);
}

const clonePose = (p: Pose): Pose => ({ eye: [...p.eye], q: [...p.q], fovDeg: p.fovDeg });

export class CameraRig {
  /** Wall seconds since the rig was created. */
  clock = 0;
  last: Pose | null = null;
  lastAt = Number.NEGATIVE_INFINITY;
  private blend: { from: Pose; start: number; dur: number } | null = null;

  tick(dt: number): void {
    if (Number.isFinite(dt) && dt > 0) this.clock += dt;
  }

  get blending(): boolean {
    return !!this.blend && this.clock - this.blend.start < this.blend.dur;
  }

  /** The last applied pose, if it was drawn within `maxAge` seconds. */
  fresh(maxAge = 0.25): Pose | null {
    return this.last && this.clock - this.lastAt <= maxAge ? this.last : null;
  }

  cut(): void {
    this.blend = null;
  }

  /** Discontinuity (seek, new round): cut and forget the last pose so nothing blends from it. */
  invalidate(): void {
    this.blend = null;
    this.last = null;
    this.lastAt = Number.NEGATIVE_INFINITY;
  }

  blendFrom(from: Pose | null, dur: number): void {
    this.blend = from && dur > 0 ? { from: clonePose(from), start: this.clock, dur } : null;
  }

  /** Blend from the last drawn pose when it is fresh, otherwise cut. */
  blendFromLast(dur: number, maxAge = 0.25): void {
    this.blendFrom(this.fresh(maxAge), dur);
  }

  /** Player switch: short blend scaled by distance, cut when far apart. */
  blendPlayerSwitch(target: Readonly<Vec3>): void {
    const from = this.fresh();
    const d = from
      ? Math.hypot(target[0] - from.eye[0], target[1] - from.eye[1], target[2] - from.eye[2])
      : Number.POSITIVE_INFINITY;
    if (!from || d > PLAYER_BLEND_MAX_DIST) this.cut();
    else this.blendFrom(from, playerBlendDuration(d));
  }

  /** Pose after the active transition (pure in the rig clock). */
  resolve(target: Pose): Pose {
    const b = this.blend;
    if (!b) return target;
    const u = (this.clock - b.start) / b.dur;
    if (u >= 1) {
      this.blend = null;
      return target;
    }
    const e = smootherstep(u);
    const eye: Vec3 = [
      b.from.eye[0] + (target.eye[0] - b.from.eye[0]) * e,
      b.from.eye[1] + (target.eye[1] - b.from.eye[1]) * e,
      b.from.eye[2] + (target.eye[2] - b.from.eye[2]) * e,
    ];
    return {
      eye,
      q: slerp(b.from.q, target.q, e),
      fovDeg: b.from.fovDeg + (target.fovDeg - b.from.fovDeg) * e,
    };
  }

  /** Resolve, write ctx.camera and its FOV. Returns the applied pose (fovDeg = final camera fov). */
  apply(ctx: EngineContext, target: Pose): Pose {
    const p = this.resolve(target);
    applyCameraPose(ctx.camera, ctx.world, p.eye, p.q);
    const aspect = ctx.size.width / Math.max(1, ctx.size.height);
    const fov = viewportFov(p.fovDeg, aspect);
    if (Math.abs(ctx.camera.fov - fov) > 0.01) {
      ctx.camera.fov = fov;
      ctx.camera.updateProjectionMatrix();
    }
    this.last = clonePose(p);
    this.lastAt = this.clock;
    return { eye: p.eye, q: p.q, fovDeg: fov };
  }
}
