/**
 * Player-model frustum culling (unit 46 follow-up: GPU frame time on real replays).
 *
 * Every mesh of a third-person pawn (skinned body and head, outline hulls, weapon, attachments, optics) has
 * `frustumCulled = false`: skinned bounds follow the bind pose, not the animated one, so three's own test
 * would drop visible limbs. The result was that all ten players were drawn by every scene render, behind the
 * camera too: on real Chalet R04 at 60 s, 1.26 M of the main view's 6.2 M triangles and 0.67 M in the
 * minimap's render.
 *
 * Here each pawn root (`characters` group children with `userData.playerIndex`; the root sits at the feet
 * with only a yaw) is tested as one conservative sphere, `PAWN_RADIUS` around a point `PAWN_CENTER_Z` above
 * the feet, against the frustum of the camera of each scene render; pawns entirely outside are hidden for
 * that render only and shown again right after (`restore`). No pose, rappel, prone or held item reaches past
 * the sphere, so nothing visible is ever dropped. Skipped while the static shadow map refreshes (the shadow
 * pass runs inside that render). Switch: `engine.experiment({ pawnCull })`.
 */
import * as THREE from 'three';

/** Sphere around each pawn, replay-frame metres: centre above the feet, radius. */
export const PAWN_CENTER_Z = 1;
export const PAWN_RADIUS = 2.5;

export interface PawnCullStats {
  enabled: boolean;
  renders: number;
  /** Last render: pawns tested / hidden. */
  pawns: number;
  hidden: number;
}

const _m = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _c = new THREE.Vector3();
const _s = new THREE.Sphere();

export class PawnCull {
  enabled = true;
  private readonly hidden: THREE.Object3D[] = [];
  readonly stats: PawnCullStats = { enabled: true, renders: 0, pawns: 0, hidden: 0 };

  /** Hide the pawns under `world`'s `characters` group that `camera` cannot see. False when nothing was done. */
  apply(camera: THREE.Camera, world: THREE.Object3D, shadowRefresh: boolean): boolean {
    this.stats.enabled = this.enabled;
    if (!this.enabled || shadowRefresh) return false;
    let group: THREE.Object3D | null = null;
    for (const c of world.children)
      if (c.name === 'characters') {
        group = c;
        break;
      }
    if (!group?.visible) return false;
    camera.updateMatrixWorld();
    _m.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_m, camera.coordinateSystem, camera.reversedDepth);
    let pawns = 0;
    for (const p of group.children) {
      if (!p.visible || p.userData.playerIndex === undefined) continue;
      pawns++;
      p.updateWorldMatrix(true, false);
      _c.set(0, 0, PAWN_CENTER_Z).applyMatrix4(p.matrixWorld);
      _s.set(_c, PAWN_RADIUS * p.matrixWorld.getMaxScaleOnAxis());
      if (_frustum.intersectsSphere(_s)) continue;
      p.visible = false;
      this.hidden.push(p);
    }
    this.stats.renders++;
    this.stats.pawns = pawns;
    this.stats.hidden = this.hidden.length;
    return this.hidden.length > 0;
  }

  /** Show what `apply` hid. */
  restore(): void {
    for (const p of this.hidden) p.visible = true;
    this.hidden.length = 0;
  }
}
