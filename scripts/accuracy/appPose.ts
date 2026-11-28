/**
 * The viewer's own first-person pose (features/camera ViewSampler), so fpv-accuracy measures exactly
 * what the app renders: eye = sampler eye (smoothing, stance easing, lean offset), forward = the
 * rendered camera's forward (view quaternion incl. any synthetic roll), FOV from the same settings.
 */
import { defaultSettings, quatRotate } from '@r6/shared';
import { CAMERA_TUNING, getViewSampler } from '../../apps/desktop/src/renderer/src/features/camera/sampler';
import type { PoseFn } from './fpv-accuracy';
import type { Vec3 } from './mapRaycaster';

/** Override sampler tunables (JSON object, e.g. from `--tune '{"leanLateral":[0.25,0.13,0]}'`). */
export function tuneApp(json: string | undefined): void {
  if (json) Object.assign(CAMERA_TUNING, JSON.parse(json));
}

const cam = defaultSettings().camera;
export const appOptions = { fovDeg: 90, eyeSmoothingMs: cam.eyeSmoothingMs };

export const appPose: PoseFn = (round, tr, t) => {
  const s = getViewSampler(round).sample(tr.playerIndex, t, appOptions);
  if (s?.mode !== 'pawn') return undefined;
  const f = quatRotate(s.q, [0, 1, 0]) as Vec3;
  return {
    eye: [s.eye[0], s.eye[1], s.eye[2]],
    forward: f,
    stance: Math.min(2, s.stance),
    lean: s.lean,
    zoom: s.zoom,
    fovDeg: s.fovDeg,
  };
};
