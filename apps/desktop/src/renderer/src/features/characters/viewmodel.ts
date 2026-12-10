/**
 * First-person viewmodel (fpv only): arms (fparms.glb, else proxy sleeves + gloves) and the held weapon,
 * attached to the active camera after it has been positioned (engine `frame` event), with bob, sway,
 * recoil, ADS and reload dip from `solveViewmodel`, a muzzle flash sprite and a flash point light.
 *
 * Rendering: everything is in the transparent list at renderOrder ≥ 1000; a tiny invisible mesh at 1000
 * clears the depth buffer in `onBeforeRender`, so the weapon never clips into walls. Unit 58: the same mesh
 * also gives the viewmodel its own near / far planes (`VM_NEAR`, `VM_FAR`): it swaps the camera's
 * projection depth terms for the viewmodel's, and a second invisible mesh at `VM_RESTORE_ORDER` puts the
 * camera's back (see `viewmodelProjection`). The x / y terms (the FOV) stay, so the image, the lighting
 * and the shadows are the same; only nothing near the eye is clipped any more. The view frame is
 * depth-compressed by tan(vmFov/2)/tan(camFov/2), so the arms and weapon are drawn at their own FOV
 * whatever the camera FOV (the user's DefaultFOV may be 90). Unit 56: like the game, that FOV is a fixed
 * 50° narrowed by the sight's ADS zoom (`viewmodelFov`); unit 26 used a fixed 62°. Only the arms and weapon
 * sit in that scaled frame; the flash sprite stays in the unscaled camera frame (sprites take their size
 * from the model matrix, so a non-uniform scale would squash it).
 */
import * as THREE from 'three';
import { keepWorldDepth } from '../engine/post/PostPipeline';
import { adsTuning } from './adsPolish';
import type { LoadedCharacter, LoadedWeapon } from './assets';
import {
  createFlashSprite,
  type JointPose,
  pickWeapon,
  proxyWeaponReason,
  SkinnedRig,
  showFlash,
  WeaponHolder,
} from './character';
import { asViewmodelMaterial, RENDER_ORDER } from './materials';
import { FP_VISIBLE, type RigPose, type WeaponKind } from './rig';
import { type RigSkeleton, resolveSkeleton } from './skeleton';

/** Unit 26's fixed viewmodel framing (the unit 56 A/B "before"). */
export const VM_FOV = 62;
/**
 * Unit 56: the game's viewmodel FOV (vertical degrees). Ubisoft (recoil overhaul, Sept 2017): the guns are
 * rendered at 50 FOV while the world is rendered at 60 (consoles) or 60–90 (PC). Aimed, the weapon narrows
 * with the sight's zoom like the world does: 50 × zoom fits the game's footage (holo window 0.17 of the
 * screen height at zoom 0.9, ACOG eyepiece 0.28–0.33 at 0.35–0.42, docs/units/56-ads-polish.md).
 */
export const GAME_VM_FOV = 50;

/** Unit 56: the FOV the arms and weapon are drawn at for a replay zoom (1 = hip). */
export function viewmodelFov(zoom: number): number {
  const z = Number.isFinite(zoom) && zoom > 0 ? Math.min(1, zoom) : 1;
  return (Number.isFinite(adsTuning.vmFovBase) ? adsTuning.vmFovBase : GAME_VM_FOV) * z;
}
/**
 * Unit 56: camera-space room (m) kept between the near plane and an aimed sight's rear lens, for the
 * housing behind the lens: 0.025 m before the 1x compression (0.48). Within 1.5 lens widths of the axis the
 * cached sights reach 0.004 (2.5x B) to 0.019 (EosHolo) to 0.04 m (RedDot, Reflex: their base, below the
 * window) behind the rear lens. Unit 58: used only with `vmPass.ownNear` off (the A/B "before").
 */
export const NEAR_LENS_MARGIN = 0.012;
/**
 * Unit 58: the viewmodel's own near and far planes (m, camera space, after the depth compression). The
 * camera's 0.05 m near plane clipped an aimed sight's rear housing; 0.004 m draws everything from
 * 0.01 m ahead of the eye at the strongest compression (0.4). The far plane only has to hold the weapon
 * (≤ 1.2 m at a compression ≤ 3); 24-bit depth over 0.004–6 m resolves 0.1 mm at 0.3 m.
 */
export const VM_NEAR = 0.004;
export const VM_FAR = 6;
/** Unit 58: render order of the mesh that restores the camera projection (after every viewmodel draw). */
export const VM_RESTORE_ORDER = RENDER_ORDER.flash + 8;
/** Unit 58 switch (e2e A/B): `ownNear` false = the camera's near plane and unit 56's push. */
export const vmPass = { ownNear: true };
/**
 * Unit 115 switch (`engine.experiment({ vmCache })`): the viewmodel keeps the arms rigs (`VM_RIG_CACHE`) and
 * weapon builds (`VM_WEAPON_CACHE`) it made, least recently used dropped, so a follow switch back to an
 * operator or weapon reattaches them instead of cloning and adapting their materials again. Off: rebuilt on
 * every change, as before.
 */
export const vmCacheFlags = { on: true };
/** Arms rigs kept besides the shown one (one per operator: a round has ten). */
export const VM_RIG_CACHE = 12;
/** Weapon builds kept per holder besides the shown one (a round's players hold 20–40 weapons). */
export const VM_WEAPON_CACHE = 32;

/**
 * Unit 58: `out` = `proj` with the depth terms of a perspective projection over [near, far] (three's
 * OpenGL clip space). The x / y terms (FOV, view offset) stay; an orthographic projection is copied as is.
 */
export function viewmodelProjection(
  out: THREE.Matrix4,
  proj: THREE.Matrix4,
  near = VM_NEAR,
  far = VM_FAR,
): THREE.Matrix4 {
  out.copy(proj);
  const e = out.elements;
  if (e[11] !== -1 || e[15] !== 0) return out;
  e[10] = -(far + near) / (far - near);
  e[14] = (-2 * far * near) / (far - near);
  return out;
}

/**
 * Unit 58: a mesh drawn only for its `onBeforeRender`, with a program of its own: drawing it always
 * switches programs, and three uploads the camera projection on every program switch, so the next draw
 * after it sees the projection its hook set.
 */
function hookMesh(tag: string, order: number): THREE.Mesh {
  const tri = new THREE.BufferGeometry();
  tri.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([0, 0.2, 0, 0.001, 0.2, 0, 0, 0.2, 0.001], 3),
  );
  const mesh = new THREE.Mesh(
    tri,
    new THREE.ShaderMaterial({
      vertexShader: `// r6 viewmodel ${tag}\nvoid main() { gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }`,
      fragmentShader: 'void main() { gl_FragColor = vec4( 0.0 ); }',
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      transparent: true,
    }),
  );
  mesh.renderOrder = order;
  mesh.frustumCulled = false;
  mesh.name = `viewmodel-${tag}`;
  return mesh;
}
const FP_SET = new Set(FP_VISIBLE);
const R_VIEW = new THREE.Matrix4().makeRotationX(-Math.PI / 2);

export class Viewmodel {
  /** Camera frame (unscaled): holds the flash sprite and the depth-compressed `scaled` group. */
  readonly root = new THREE.Group();
  private readonly scaled = new THREE.Group();
  readonly weapon: WeaponHolder;
  /** Unit 71: the left hand's item (the knife during a melee swing), view frame like the weapon. */
  readonly held: WeaponHolder;
  /** Unit 83: a carrier's shield on the left hand, view frame like the weapon. */
  readonly shield: WeaponHolder;
  readonly flash: THREE.Sprite;
  readonly light: THREE.PointLight;
  private rig: SkinnedRig | null = null;
  /** Unit 115: rigs built for earlier keys, with the character they were built from (LRU: Map order). */
  private rigs = new Map<string, { rig: SkinnedRig; character: LoadedCharacter | undefined }>();
  /** Rigs built (tests / stats). */
  rigBuilds = 0;
  private armsMat: THREE.MeshStandardMaterial;
  private clear: THREE.Mesh;
  /** Unit 58: restores the camera projection after the viewmodel (`VM_RESTORE_ORDER`). */
  private restore: THREE.Mesh;
  /** Unit 58: the camera the viewmodel is attached to (the projection swap applies to it only). */
  private camera: THREE.Camera | null = null;
  private readonly savedProj = new THREE.Matrix4();
  private readonly vmProj = new THREE.Matrix4();
  private swapped: THREE.PerspectiveCamera | null = null;
  /** Unit 58: projection swaps this session (stats / e2e). */
  swaps = 0;
  private key = '';
  skeleton: RigSkeleton = resolveSkeleton();
  character: LoadedCharacter | undefined;
  visible = false;
  flashIntensity = 0;
  /**
   * Unit 56: the replay zoom (1 = hip, 0.9 holo / red dot / irons, 0.42 for a 2.5x) driving the viewmodel
   * FOV (`viewmodelFov`); NaN keeps unit 26's fixed 62° framing (A/B switch).
   */
  zoom = 1;
  /** Depth compression of the last frame (1 = the camera's own FOV). */
  compression = 1;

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
    const keep = () => (vmCacheFlags.on ? VM_WEAPON_CACHE : 0);
    this.weapon = new WeaponHolder(true, (m) => asViewmodelMaterial(m.clone()), RENDER_ORDER.viewmodel, keep);
    this.weapon.proxyWhy = () => proxyWeaponReason(this.character); // unit 124
    this.held = new WeaponHolder(true, (m) => asViewmodelMaterial(m.clone()), RENDER_ORDER.viewmodel, keep);
    // the window glass (unit 83 `shieldGlass`) keeps its opacity: the viewmodel pass sees through it
    this.shield = new WeaponHolder(
      true,
      (m) => (m.userData.shieldGlass ? m.clone() : asViewmodelMaterial(m.clone())),
      RENDER_ORDER.viewmodel,
      keep,
    );
    this.flash = createFlashSprite(RENDER_ORDER.flash, true);
    this.light = new THREE.PointLight(0xffc27a, 0, 7, 2);
    this.light.castShadow = false;
    // depth clear trigger; unit 58: and the viewmodel's own near plane (projection swap)
    this.clear = hookMesh('clear', RENDER_ORDER.viewmodelClear);
    this.clear.onBeforeRender = (renderer, _scene, camera) => {
      const cam = camera as THREE.PerspectiveCamera;
      const own = vmPass.ownNear && camera === this.camera && !this.swapped && cam.isPerspectiveCamera;
      // unit 60: the post chain keeps the world's depth for its SSAO before the clear wipes it
      keepWorldDepth(
        renderer,
        own ? viewmodelProjection(this.vmProj, cam.projectionMatrix) : cam.projectionMatrix,
      );
      renderer.state.buffers.depth.setMask(true);
      renderer.clearDepth();
      if (!own) return;
      this.savedProj.copy(cam.projectionMatrix);
      cam.projectionMatrix.copy(this.vmProj);
      this.swapped = cam;
      this.swaps++;
    };
    this.restore = hookMesh('restore', VM_RESTORE_ORDER);
    this.restore.onBeforeRender = () => this.unswap();
    // the light lives directly in the scene and stays visible (intensity 0 when idle) so the scene's light
    // count never changes → no shader recompiles when switching camera modes
    this.light.name = 'viewmodel-flash-light';
    this.scaled.add(this.clear, this.restore, this.weapon.group, this.held.group, this.shield.group);
    this.root.add(this.flash);
  }

  /** (Re)build the arms for a character (GLB fparms when present) and sleeve tint. */
  configure(character: LoadedCharacter | undefined, tint: THREE.Color): void {
    const key = `${character?.heroName ?? 'proxy'}:${character?.fpArms ? 'glb' : 'proxy'}`;
    if (!vmCacheFlags.on && this.rigs.size) this.trimRigs(0); // switched off: release what was kept
    this.armsMat.color.setRGB(1, 1, 1).lerp(tint, 0.18);
    if (key === this.key) return;
    if (this.rig) {
      this.scaled.remove(this.rig.group);
      // unit 115: kept for a later switch back (vmCacheFlags), else disposed as before
      if (vmCacheFlags.on) this.rigs.set(this.key, { rig: this.rig, character: this.character });
      else this.rig.dispose();
    }
    this.key = key;
    this.character = character;
    this.skeleton = character?.skeleton ?? resolveSkeleton();
    const kept = this.rigs.get(key);
    this.rigs.delete(key);
    let rig: SkinnedRig;
    if (kept && kept.character === character && vmCacheFlags.on) rig = kept.rig;
    else {
      kept?.rig.dispose();
      rig = new SkinnedRig(this.skeleton, {
        material: (m) => asViewmodelMaterial(m.clone()),
        renderOrder: RENDER_ORDER.viewmodel,
      });
      if (character?.fpArms) rig.addPart(character.fpArms, FP_VISIBLE[0]);
      else rig.addProxy(this.armsMat, FP_VISIBLE);
      this.rigBuilds++;
    }
    this.rig = rig;
    this.scaled.add(rig.group);
    this.trimRigs(vmCacheFlags.on ? VM_RIG_CACHE : 0);
  }

  /** Dispose the least recently used kept rigs beyond `keep`. */
  private trimRigs(keep: number): void {
    for (const [k, e] of this.rigs) {
      if (this.rigs.size <= keep) break;
      e.rig.dispose();
      this.rigs.delete(k);
    }
  }

  /** Rigs kept besides the shown one (tests / stats). */
  get keptRigs(): number {
    return this.rigs.size;
  }

  /** Unit 115: drop the kept weapon builds (a new round composes its replay weapons anew). */
  forgetWeapons(): void {
    for (const h of [this.weapon, this.held, this.shield]) h.forget();
  }

  /** Unit 115: drop the kept arms rig of an operator whose character was released. */
  forgetHero(hero: string): void {
    for (const [k, e] of this.rigs)
      if (e.character?.heroName === hero) {
        e.rig.dispose();
        this.rigs.delete(k);
      }
  }

  /** Unit 115: drop every kept rig and weapon build (the characters they were built from are released). */
  forget(): void {
    this.trimRigs(0);
    this.forgetWeapons();
  }

  /** `real`: the replay weapon with its attachments (unit 55), preferred over the operator export. */
  setWeapon(kind: WeaponKind, slot?: number, itemUid?: string, real?: LoadedWeapon): void {
    this.weapon.set(kind, real ?? pickWeapon(this.character, slot, itemUid, kind));
  }

  /** Unit 71: the left hand's item model and its view-frame transform (null / no model: hidden). */
  setHeld(model: LoadedWeapon | undefined, frame: RigPose['weapon']): void {
    // no model: hidden, the meshes kept (no rebuild when the next swing shows it again)
    if (model) this.held.set('rifle', model);
    this.held.place(model ? frame : null);
  }

  /** Unit 83: the shield model and its view-frame transform (null / no model: hidden). */
  setShield(model: LoadedWeapon | undefined, frame: RigPose['weapon']): void {
    if (model) this.shield.set('rifle', model);
    this.shield.place(model ? frame : null);
  }

  get sightHeight(): number {
    return this.weapon.info.sightHeight;
  }

  /** Unit 58: put the camera's projection back (after the viewmodel draws, or at the next attach). */
  private unswap(): void {
    const cam = this.swapped;
    if (!cam) return;
    cam.projectionMatrix.copy(this.savedProj);
    this.swapped = null;
  }

  hide(): void {
    this.unswap();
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

  /** The depth compression for a camera at the current `zoom` (no side effects). */
  compressionFor(camera: THREE.Camera): number {
    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
      ? (camera as THREE.PerspectiveCamera)
      : null;
    const fov = persp ? persp.fov : VM_FOV;
    const vmFov = Number.isNaN(this.zoom) ? VM_FOV : viewmodelFov(this.zoom);
    return THREE.MathUtils.clamp(
      Math.tan(THREE.MathUtils.degToRad(vmFov) / 2) / Math.tan(THREE.MathUtils.degToRad(fov) / 2),
      0.2,
      3,
    );
  }

  /**
   * Unit 56: the least eye distance (m, viewmodel frame before the depth compression) that is drawn: the
   * camera's near plane plus `NEAR_LENS_MARGIN`, over the compression. Aimed at 1x (s 0.48) the 0.05 m
   * near plane clips everything closer than 0.104 m, so a sight nearer the eye loses its rear housing,
   * lens and reticle (Maestro's ALDA holo, Outback R02: nothing of the holo drawn). Unit 58: undefined
   * with the viewmodel's own near plane (`vmPass.ownNear`), which draws everything from `VM_NEAR` on.
   */
  nearClear(camera: THREE.Camera): number | undefined {
    if (vmPass.ownNear) return undefined;
    const near = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
      ? (camera as THREE.PerspectiveCamera).near
      : 0;
    return (near + NEAR_LENS_MARGIN) / this.compressionFor(camera);
  }

  /** Camera frame + depth compression; returns the compression factor. */
  private attach(camera: THREE.Camera): number {
    // a render that never reached the restore mesh must not leave the viewmodel projection behind
    this.unswap();
    this.camera = camera;
    this.visible = true;
    this.root.visible = true;
    camera.updateMatrixWorld();
    const s = this.compressionFor(camera);
    this.compression = s;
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
    this.trimRigs(0);
    this.weapon.dispose();
    this.held.dispose();
    this.shield.dispose();
    this.armsMat.dispose();
    (this.flash.material as THREE.Material).dispose();
    this.unswap();
    for (const m of [this.clear, this.restore]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.light.dispose();
    this.root.clear();
  }
}
