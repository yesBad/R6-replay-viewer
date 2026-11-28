/**
 * First-person viewmodel (fpv only): arms (fparms.glb, else proxy sleeves + gloves) and the held weapon,
 * attached to the active camera after it has been positioned (engine `frame` event), with bob, sway,
 * recoil, ADS and reload dip from `solveViewmodel`, a muzzle flash sprite and a flash point light.
 *
 * Rendering: everything is in the transparent list at renderOrder ≥ 1000; a tiny invisible mesh at 1000
 * clears the depth buffer in `onBeforeRender`, so the weapon never clips into walls. The view frame is
 * depth-compressed by tan(VM_FOV/2)/tan(camFov/2) so the weapon keeps a classic ~62° viewmodel framing
 * whatever the camera FOV (the user's DefaultFOV may be 90) or the ADS zoom. Only the arms and weapon sit
 * in that scaled frame; the flash sprite stays in the unscaled camera frame (sprites take their size from
 * the model matrix, so a non-uniform scale would squash it).
 */
import * as THREE from 'three';
import type { LoadedCharacter, LoadedWeapon } from './assets';
import {
  createFlashSprite,
  type JointPose,
  pickWeapon,
  SkinnedRig,
  showFlash,
  WeaponHolder,
} from './character';
import { asViewmodelMaterial, RENDER_ORDER } from './materials';
import { FP_VISIBLE, type RigPose, type WeaponKind } from './rig';
import { type RigSkeleton, resolveSkeleton } from './skeleton';

export const VM_FOV = 62;
const FP_SET = new Set(FP_VISIBLE);
const R_VIEW = new THREE.Matrix4().makeRotationX(-Math.PI / 2);

export class Viewmodel {
  /** Camera frame (unscaled): holds the flash sprite and the depth-compressed `scaled` group. */
  readonly root = new THREE.Group();
  private readonly scaled = new THREE.Group();
  readonly weapon: WeaponHolder;
  readonly flash: THREE.Sprite;
  readonly light: THREE.PointLight;
  private rig: SkinnedRig | null = null;
  private armsMat: THREE.MeshStandardMaterial;
  private clear: THREE.Mesh;
  private key = '';
  skeleton: RigSkeleton = resolveSkeleton();
  character: LoadedCharacter | undefined;
  visible = false;
  flashIntensity = 0;

  constructor() {
    this.root.name = 'viewmodel';
    this.root.matrixAutoUpdate = false;
    this.root.visible = false;
    this.scaled.name = 'viewmodel-depth';
    this.scaled.matrixAutoUpdate = false;
    this.root.add(this.scaled);
    this.armsMat = asViewmodelMaterial(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.78,
        metalness: 0.04,
        name: 'r6-vm-arms',
      }),
    );
    this.weapon = new WeaponHolder(true, (m) => asViewmodelMaterial(m.clone()), RENDER_ORDER.viewmodel);
    this.flash = createFlashSprite(RENDER_ORDER.flash, true);
    this.light = new THREE.PointLight(0xffc27a, 0, 7, 2);
    this.light.castShadow = false;
    // depth clear trigger
    const tri = new THREE.BufferGeometry();
    tri.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0.2, 0, 0.001, 0.2, 0, 0, 0.2, 0.001], 3),
    );
    this.clear = new THREE.Mesh(
      tri,
      new THREE.MeshBasicMaterial({
        colorWrite: false,
        depthWrite: false,
        depthTest: false,
        transparent: true,
      }),
    );
    this.clear.renderOrder = RENDER_ORDER.viewmodelClear;
    this.clear.frustumCulled = false;
    this.clear.onBeforeRender = (renderer) => {
      renderer.state.buffers.depth.setMask(true);
      renderer.clearDepth();
    };
    // the light lives directly in the scene and stays visible (intensity 0 when idle) so the scene's light
    // count never changes → no shader recompiles when switching camera modes
    this.light.name = 'viewmodel-flash-light';
    this.scaled.add(this.clear, this.weapon.group);
    this.root.add(this.flash);
  }

  /** (Re)build the arms for a character (GLB fparms when present) and sleeve tint. */
  configure(character: LoadedCharacter | undefined, tint: THREE.Color): void {
    const key = `${character?.heroName ?? 'proxy'}:${character?.fpArms ? 'glb' : 'proxy'}`;
    this.armsMat.color.setRGB(1, 1, 1).lerp(tint, 0.18);
    if (key === this.key) return;
    this.key = key;
    this.rig?.dispose();
    if (this.rig) this.scaled.remove(this.rig.group);
    this.character = character;
    this.skeleton = character?.skeleton ?? resolveSkeleton();
    const rig = new SkinnedRig(this.skeleton, {
      material: (m) => asViewmodelMaterial(m.clone()),
      renderOrder: RENDER_ORDER.viewmodel,
    });
    if (character?.fpArms) rig.addPart(character.fpArms, FP_VISIBLE[0]);
    else rig.addProxy(this.armsMat, FP_VISIBLE);
    this.rig = rig;
    this.scaled.add(rig.group);
  }

  /** `real`: the replay weapon with its attachments (unit 55), preferred over the operator export. */
  setWeapon(kind: WeaponKind, slot?: number, itemUid?: string, real?: LoadedWeapon): void {
    this.weapon.set(kind, real ?? pickWeapon(this.character, slot, itemUid, kind));
  }

  get sightHeight(): number {
    return this.weapon.info.sightHeight;
  }

  hide(): void {
    this.visible = false;
    this.root.visible = false;
    this.light.intensity = 0;
    this.flash.visible = false;
    this.flashIntensity = 0;
  }

  /** Unit 54: the arms are the fparms GLB (the game's FP clips can pose its joints). */
  get armsGlb(): boolean {
    return !!this.rig && !!this.character?.fpArms;
  }

  /** Attach to the camera (call after the camera controller ran) and apply the pose. */
  update(camera: THREE.Camera, pose: RigPose, flash: { intensity: number; index: number } | null): void {
    const s = this.attach(camera);
    this.rig?.apply(pose.deltas, (d) => !FP_SET.has(d), pose.chest);
    this.placeWeapon(pose.weapon, s, flash);
  }

  /**
   * Unit 54: attach to the camera and pose the arms from the game's FP clips (`fpanim.ts`): joint
   * transforms relative to the clip camera bone = the view frame. Returns the arm joints matched.
   */
  updateJoints(
    camera: THREE.Camera,
    joints: JointPose,
    weapon: RigPose['weapon'],
    flash: { intensity: number; index: number } | null,
  ): number {
    const s = this.attach(camera);
    const n = this.rig?.applyJoints(joints) ?? 0;
    this.placeWeapon(weapon, s, flash);
    return n;
  }

  /** Camera frame + depth compression; returns the compression factor. */
  private attach(camera: THREE.Camera): number {
    this.visible = true;
    this.root.visible = true;
    camera.updateMatrixWorld();
    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
      ? (camera as THREE.PerspectiveCamera)
      : null;
    const fov = persp ? persp.fov : VM_FOV;
    const s = THREE.MathUtils.clamp(
      Math.tan(THREE.MathUtils.degToRad(VM_FOV) / 2) / Math.tan(THREE.MathUtils.degToRad(fov) / 2),
      0.2,
      3,
    );
    this.root.matrix.copy(camera.matrixWorld).multiply(R_VIEW);
    this.root.matrixWorldNeedsUpdate = true;
    this.scaled.matrix.makeScale(1, s, 1);
    this.scaled.matrixWorldNeedsUpdate = true;
    return s;
  }

  private placeWeapon(w: RigPose['weapon'], s: number, flash: { intensity: number; index: number } | null) {
    this.weapon.place(w);
    if (w && flash && flash.intensity > 0) {
      const m = this.weapon.muzzle(w);
      // muzzle in the depth-compressed frame → unscaled camera frame
      showFlash(this.flash, [m[0], (m[1] + 0.02) * s, m[2]], flash.intensity, flash.index, 0.3);
      this.light.position.set(m[0], (m[1] + 0.05) * s, m[2]).applyMatrix4(this.root.matrix);
      this.light.intensity = 18 * flash.intensity;
      this.flashIntensity = flash.intensity;
    } else {
      this.flash.visible = false;
      this.light.intensity = 0;
      this.flashIntensity = 0;
    }
  }

  dispose(): void {
    this.rig?.dispose();
    this.weapon.dispose();
    this.armsMat.dispose();
    (this.flash.material as THREE.Material).dispose();
    this.clear.geometry.dispose();
    (this.clear.material as THREE.Material).dispose();
    this.light.dispose();
    this.root.clear();
  }
}
