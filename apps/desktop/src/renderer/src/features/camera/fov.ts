/**
 * Field of view: Siege convention → three.js.
 *
 * - Siege stores `DefaultFOV` in `Documents/My Games/Rainbow Six - Siege/<profile>/GameSettings.ini`, and
 *   the file's own comment says it is the **vertical** field of view in degrees (range 60–90, default 60).
 *   Siege is Hor+: the vertical angle is fixed and the horizontal one grows with the aspect ratio.
 * - three.js `PerspectiveCamera.fov` is also vertical degrees and also Hor+, so `settings.camera.fovDeg`
 *   maps 1:1 (60 vertical ≈ 91.5° horizontal at 16:9, 90 vertical ≈ 121.3° horizontal).
 * - For viewports narrower than 16:9 we widen the vertical angle so the player's full 16:9 horizontal
 *   view still fits (Vert-), because a narrow window would otherwise hide what the player saw at the sides.
 * - ADS: the camera block's zoom value is the aim-down-sights FOV factor (unit 03: ≈0.9–1.0 iron sights
 *   and red dots, ≈0.42 scopes): `fov = baseFov × zoom`. The base is already vertical, so the product is
 *   the vertical ADS FOV ('linear'). Two alternatives stay switchable until verified against the game:
 *   'linear-h' applies the factor to the 16:9 horizontal FOV and converts back to vertical, and 'tan'
 *   treats it as 1 / magnification: `2·atan(tan(base/2)·zoom)`.
 */

export type ZoomModel = 'linear' | 'linear-h' | 'tan';
export const ZOOM_MODEL: ZoomModel = 'linear';

/** Aspect ratio the replayed player most likely used. */
export const REFERENCE_ASPECT = 16 / 9;

const DEG = Math.PI / 180;

/** Vertical FOV (deg) for a zoom factor (1 = hip fire). */
export function zoomToFov(baseVfovDeg: number, zoom: number, model: ZoomModel = ZOOM_MODEL): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? Math.min(1.5, Math.max(0.05, zoom)) : 1;
  const base = clampFov(baseVfovDeg);
  switch (model) {
    case 'tan':
      return clampFov((2 * Math.atan(Math.tan((base * DEG) / 2) * z)) / DEG);
    case 'linear-h':
      return clampFov(verticalFov(horizontalFov(base, REFERENCE_ASPECT) * z, REFERENCE_ASPECT));
    default:
      return clampFov(base * z);
  }
}

/** Horizontal FOV (deg) for a vertical FOV at an aspect ratio. */
export function horizontalFov(vfovDeg: number, aspect: number): number {
  return (2 * Math.atan(Math.tan((vfovDeg * DEG) / 2) * aspect)) / DEG;
}

/** Vertical FOV (deg) for a horizontal FOV at an aspect ratio. */
export function verticalFov(hfovDeg: number, aspect: number): number {
  return (2 * Math.atan(Math.tan((hfovDeg * DEG) / 2) / aspect)) / DEG;
}

/** Vertical FOV for the viewport: Hor+ above the reference aspect, horizontal-preserving below it. */
export function viewportFov(vfovDeg: number, aspect: number, reference = REFERENCE_ASPECT): number {
  if (!(aspect > 0) || aspect >= reference) return vfovDeg;
  return clampFov(verticalFov(horizontalFov(vfovDeg, reference), aspect));
}

export function clampFov(deg: number): number {
  return Number.isFinite(deg) ? Math.min(150, Math.max(1, deg)) : 60;
}
