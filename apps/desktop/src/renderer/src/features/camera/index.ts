/**
 * Camera modes (unit 25): registers the fpv, device, free and follow3p controllers.
 * (overhead belongs to features/tactical.)
 *
 *   fpv      what the followed player saw: smoothed eye (stance / lean / DBNO / death cam), view
 *            quaternion, ADS FOV, or the drone / camera they were looking through
 *   device   the viewed drone / camera (or their own active drone), pawn eye otherwise
 *   free     WASD + X up / Z or Ctrl down, Shift ×4, Alt ×0.25, wheel speed (×0.1–×16), right-drag
 *            pointer-lock mouse look, left-drag look
 *   follow3p over-the-shoulder boom with wall collision, aiming where the player aims
 *
 * All views come from the ViewSampler (sampler.ts); every pose goes through the CameraRig (rig.ts),
 * which blends mode and player switches and cuts on seeks.
 */
import type { ViewState } from '@r6/shared';
import { markReady, registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { registerSystem } from '../engine/registry';
import {
  createDevice,
  createFollow3p,
  createFpv,
  type ResetReason,
  type ResettableController,
} from './controllers';
import { followedPawnView } from './follow';
import { createFree } from './free';
import { CameraRig } from './rig';

export { horizontalFov, viewportFov, zoomToFov } from './fov';
export {
  CAMERA_TUNING,
  EYE_HEIGHT,
  eyeHeight,
  getViewSampler,
  LEAN_DROP,
  LEAN_LATERAL,
  LEAN_OFFSET,
  LEAN_OFFSETS,
  type LeanMode,
  type LifeState,
  leanDropMeters,
  leanOffsetMeters,
  type SampledView,
  ViewSampler,
  type ViewSamplerOptions,
} from './sampler';

/**
 * The followed (or given) player's own view at the engine's current time: pawn eye, DBNO or death cam
 * (no device POV). Used by tactical (overhead centre) and any feature that needs where a player looks.
 * The result is a `SampledView`: use its `feet` (not the eye, which is low when DBNO or dead) for
 * floor selection.
 */
export function sampleView(ctx: EngineContext, index = ctx.followed): ViewState | null {
  return followedPawnView(ctx, index);
}

export function register(): void {
  registerSystem({
    id: 'camera',
    order: 10,
    init(ctx) {
      const rig = new CameraRig();
      rigs.set(ctx, rig);
      const free = createFree(rig);
      const controllers: ResettableController[] = [
        createFpv(rig),
        createDevice(rig),
        createFollow3p(rig),
        free,
      ];
      // discontinuities: cut and forget the last pose so no blend starts from before the jump
      const resetAll = (reason: ResetReason) => {
        rig.invalidate();
        for (const c of controllers) c.reset(ctx, reason);
      };
      const offs = [
        ...controllers.map((c) => ctx.cameraModes.register(c)),
        free.attach(ctx),
        ctx.on('seek', () => resetAll('seek')),
        ctx.on('round', () => resetAll('round')),
        registerTestHook('camera', () => cameraStats(ctx, rig, free.state.speedMul)),
      ];
      markReady('camera');
      return () => {
        for (const o of offs) o();
        rigs.delete(ctx);
        markReady('camera', false);
      };
    },
    update(ctx) {
      // rig clock ticks every frame (also in overhead) so "fresh" means "drawn by us last frame"
      rigs.get(ctx)?.tick(ctx.dt);
    },
  });
}

/** The rig created by init, per engine context (the system update needs it). */
const rigs = new WeakMap<EngineContext, CameraRig>();

function cameraStats(ctx: EngineContext, rig: CameraRig, freeSpeed: number) {
  const v = ctx.view as (ViewState & { device?: { kind: string }; deadFor?: number }) | null;
  return {
    mode: ctx.cameraMode,
    followed: ctx.followed,
    blending: rig.blending,
    freeSpeed,
    fov: ctx.camera.fov,
    view: v
      ? {
          playerIndex: v.playerIndex,
          mode: v.mode,
          eye: v.eye,
          q: v.q,
          fovDeg: v.fovDeg,
          stance: v.stance,
          zoom: v.zoom,
          viewing: v.viewing,
          device: v.device?.kind,
          deadFor: v.deadFor,
        }
      : null,
  };
}
