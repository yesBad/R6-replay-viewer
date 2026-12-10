/**
 * Character LODs. The game's character meshes carry their own reduced levels (LOD 1…5 after LOD0, each about
 * half the triangles of the one before) in the same mesh resource; the forge writes them as
 * `<part>_lods.glb` (CharacterPartLods). A third-person character draws the level its projected size calls
 * for: the screen height of a standing character (CHARACTER_HEIGHT m) at its distance from the camera, in
 * drawing-buffer pixels, against `charLodFlags.px` (the smallest height each level is drawn down to).
 *
 * The game's own switch distances are not in the mesh resources (the header's f17/f18 floats do not follow
 * size or level count) nor in the model containers, so the thresholds are set so that a level is only drawn
 * where its triangles are about the size of a pixel or smaller (no visible change; see docs/units/46).
 *
 * The followed player (third person) and the first-person viewmodel always draw LOD0.
 * Switch: `engine.experiment({ charLod: false })` draws LOD0 everywhere; `charLod: { px: [...] }` sets the
 * thresholds.
 */
import * as THREE from 'three';

/** Standing height (m) the projected size is measured on. */
export const CHARACTER_HEIGHT = 1.8;
/** Root-frame height (m) of the point the distance is measured to (the hips). */
const CENTRE_Z = 0.9;

/**
 * px[k]: a character at least this many pixels tall draws LOD k (the first match); smaller ones draw the
 * last level. LOD k has about 2^-k of LOD0's triangles, so LOD1 and LOD2 hold most of the saving; LOD4 and
 * LOD5 (1.7 k / 0.9 k triangles for a body) are kept for characters under 64 / 32 px: at 80 px LOD4 changed
 * the shading inside the x-ray silhouette (Chalet R04, docs/units/46). LOD2 at ~230 px changed which inner
 * outline-hull lines show (Clubhouse R03), so LOD1 holds down to 200 px and LOD2 down to 120 px.
 */
export const CHAR_LOD_PX: readonly number[] = [400, 200, 120, 64, 32];

export const charLodFlags: { on: boolean; px: number[] } = { on: true, px: [...CHAR_LOD_PX] };

/**
 * Unit 107: the quality preset's scale on the projected height (`QualityPreset.charLod`; the engine sets it
 * with the preset): below 1 a character switches to its lower levels sooner (Low: 0.6). 1 = the thresholds
 * above. Not an `engine.experiment` switch, so a reset keeps it.
 */
export const charLodQuality = { scale: 1 };

/** Level for a projected height (px): the first k with height ≥ px[k], else px.length. */
export function lodForHeight(heightPx: number, px: readonly number[] = charLodFlags.px): number {
  for (let k = 0; k < px.length; k++) if (heightPx >= px[k]) return k;
  return px.length;
}

const _c = new THREE.Vector3();
const _cam = new THREE.Vector3();
const _fwd = new THREE.Vector3();

/** Per-frame projection state for `CharacterLodPicker.height`. */
export class CharacterLodPicker {
  private perspective = true;
  private p5 = 1;
  private halfH = 1;
  private unit = 1;
  private world: THREE.Object3D | null = null;

  /** Once per frame, after the camera is placed: `world` is the replay-frame root, `heightPx` the buffer's. */
  begin(camera: THREE.Camera, world: THREE.Object3D, heightPx: number): void {
    this.world = world;
    this.perspective = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    this.p5 = camera.projectionMatrix.elements[5];
    this.halfH = heightPx / 2;
    this.unit = world.matrixWorld.getMaxScaleOnAxis();
    camera.getWorldPosition(_cam);
    camera.getWorldDirection(_fwd);
  }

  /** Projected height (px) of a standing character with its feet at `pos` (replay frame). */
  height(pos: readonly number[]): number {
    const h = CHARACTER_HEIGHT * this.unit * this.p5 * this.halfH;
    if (!this.perspective || !this.world) return h;
    this.world.localToWorld(_c.set(pos[0], pos[1], pos[2] + CENTRE_Z));
    const depth = _c.sub(_cam).dot(_fwd);
    // behind the camera (drawn only in other views, e.g. shadows): by distance
    return h / Math.max(depth > 0.05 ? depth : _c.length(), 0.05);
  }

  /** LOD level for a character with its feet at `pos` (0 when the switch is off). */
  level(pos: readonly number[]): number {
    return charLodFlags.on ? lodForHeight(this.height(pos) * charLodQuality.scale) : 0;
  }
}
