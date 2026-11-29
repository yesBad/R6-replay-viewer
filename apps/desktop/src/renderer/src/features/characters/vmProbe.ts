/**
 * Unit 56: first-person sight diagnostics for the e2e (`characters.vmSight` hook). Measures the posed
 * viewmodel as drawn this frame, in screen pixels of the canvas:
 *   eyepiece   the rear lens (the glass at the weapon's eyepiece Y, else the nearest one in front of the
 *              eye): its height as a fraction of the screen height, the number footage comparisons use
 *              (game ACOG ADS: 0.28–0.33), from its camera-space extent over its depth (no projection of
 *              points behind the eye)
 *   vmFov      the FOV the viewmodel is effectively drawn at: 2·atan(compression · tan(fov / 2))
 *   reticle    where the collimated reticle centre lands (the screen point whose view ray is parallel to
 *              the sight axis, reticle.ts), whether it falls inside the window, and the sight axis angle
 *              from the camera axis
 *   aim        the sight's aim point projected (on the crosshair in a settled ADS pose)
 *   weapon     the weapon's screen box (framing at the hip)
 * Pure three.js maths on the objects' world matrices; nothing is rendered.
 */
import * as THREE from 'three';

export interface ScreenBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SightProbe {
  /** Canvas size (px). */
  width: number;
  height: number;
  /** Camera vertical FOV (deg) and the viewmodel's depth compression (1 = drawn at the camera FOV). */
  fov: number;
  compression: number;
  vmFov: number;
  eyepiece?: { fracH: number; fracW: number; center: [number, number]; distance: number };
  /** Every lens: holder-frame Y, eye depth (m, camera space) and height fraction. */
  lenses: { y: number; depth: number; fracH: number }[];
  reticles: {
    /** Screen point of the collimated reticle centre (px, y down). */
    center: [number, number];
    /** Sight axis vs camera axis (deg; + = right / up). */
    yaw: number;
    pitch: number;
    /** Reticle centre inside the aperture's screen box. */
    inWindow: boolean;
    window: ScreenBox;
    /** Height of the reticle quad on screen (px) at the current eye distance. */
    sizePx?: number;
  }[];
  aim?: [number, number];
  weapon?: ScreenBox;
}

const v = new THREE.Vector3();
const inv = new THREE.Matrix4();

function toPx(p: THREE.Vector3, cam: THREE.Camera, w: number, h: number): [number, number] {
  v.copy(p).project(cam);
  return [((v.x + 1) / 2) * w, ((1 - v.y) / 2) * h];
}

function projectBox(b: THREE.Box3, m: THREE.Matrix4, cam: THREE.Camera, w: number, h: number): ScreenBox {
  const out = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (let i = 0; i < 8; i++) {
    const p = new THREE.Vector3(
      i & 1 ? b.max.x : b.min.x,
      i & 2 ? b.max.y : b.min.y,
      i & 4 ? b.max.z : b.min.z,
    ).applyMatrix4(m);
    const [x, y] = toPx(p, cam, w, h);
    out.x0 = Math.min(out.x0, x);
    out.y0 = Math.min(out.y0, y);
    out.x1 = Math.max(out.x1, x);
    out.y1 = Math.max(out.y1, y);
  }
  return out;
}

/** Bounding box of the vertices a geometry's index (or draw range) uses. */
function indexedBox(g: THREE.BufferGeometry): THREE.Box3 | null {
  const pos = g.getAttribute('position');
  if (!pos) return null;
  const box = new THREE.Box3();
  const p = new THREE.Vector3();
  const idx = g.index;
  const start = g.drawRange.start;
  const end = Math.min(start + g.drawRange.count, idx ? idx.count : pos.count);
  for (let i = start; i < end; i++) box.expandByPoint(p.fromBufferAttribute(pos, idx ? idx.getX(i) : i));
  return box.isEmpty() ? null : box;
}

/** Diagnostics of the viewmodel weapon group (posed and attached this frame). */
export function probeSight(
  weapon: THREE.Group,
  aim: readonly [number, number, number] | undefined,
  camera: THREE.Camera,
  size: { width: number; height: number },
  compression: number,
  eyepieceY?: number,
): SightProbe {
  const { width: w, height: h } = size;
  camera.updateMatrixWorld();
  weapon.updateWorldMatrix(true, true);
  const camPos = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld);
  inv.copy(camera.matrixWorld).invert();
  const out: SightProbe = {
    width: w,
    height: h,
    fov: (camera as THREE.PerspectiveCamera).fov ?? 0,
    compression,
    vmFov: THREE.MathUtils.radToDeg(
      2 *
        Math.atan(
          compression * Math.tan(THREE.MathUtils.degToRad((camera as THREE.PerspectiveCamera).fov ?? 0) / 2),
        ),
    ),
    lenses: [],
    reticles: [],
  };
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(out.fov) / 2);
  // lenses in camera space: extent over depth (thin, upright at ADS); the rear one is at the eyepiece Y
  const weaponInv = new THREE.Matrix4().copy(weapon.matrixWorld).invert();
  const toCam = new THREE.Matrix4();
  const toWeapon = new THREE.Matrix4();
  let best:
    | { score: number; fracH: number; fracW: number; center: [number, number]; distance: number }
    | undefined;
  weapon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m.name !== 'r6-lens') return;
    // the glass primitives share the sight's vertex buffer: bound only the vertices their index uses
    const box = indexedBox(m.geometry);
    if (!box) return;
    toCam.multiplyMatrices(inv, m.matrixWorld);
    toWeapon.multiplyMatrices(weaponInv, m.matrixWorld);
    const cam = new THREE.Box3();
    for (let i = 0; i < 8; i++)
      cam.expandByPoint(
        new THREE.Vector3(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
        ).applyMatrix4(toCam),
      );
    const c = box.getCenter(new THREE.Vector3());
    const y = c.clone().applyMatrix4(toWeapon).y;
    const cc = c.applyMatrix4(toCam);
    const depth = -cc.z;
    if (depth <= 0.01) return;
    const fracH = (cam.max.y - cam.min.y) / (depth * 2 * tanHalf);
    const fracW = (cam.max.x - cam.min.x) / (depth * 2 * tanHalf);
    out.lenses.push({ y, depth, fracH });
    const score = eyepieceY !== undefined ? Math.abs(y - eyepieceY) : depth;
    if (!best || score < best.score) {
      const [px, py] = toPx(c.applyMatrix4(camera.matrixWorld), camera, w, h);
      best = { score, fracH, fracW, center: [px, py], distance: depth };
    }
  });
  const lens = best as typeof best | undefined;
  if (lens)
    out.eyepiece = { fracH: lens.fracH, fracW: lens.fracW, center: lens.center, distance: lens.distance };
  weapon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m.name !== 'r6-reticle-vm') return;
    // view ray parallel to the mount +Y axis (object space includes the depth compression)
    const dir = new THREE.Vector3().setFromMatrixColumn(m.matrixWorld, 1).normalize();
    const [cx, cy] = toPx(camPos.clone().add(dir), camera, w, h);
    const local = dir.clone().transformDirection(inv);
    const yaw = THREE.MathUtils.radToDeg(Math.atan2(local.x, -local.z));
    const pitch = THREE.MathUtils.radToDeg(Math.atan2(local.y, Math.hypot(local.x, local.z)));
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    const win = m.geometry.boundingBox
      ? projectBox(m.geometry.boundingBox, m.matrixWorld, camera, w, h)
      : { x0: 0, y0: 0, x1: 0, y1: 0 };
    // collimated quad: angular height = size / (compression · eye distance to the reticle plane)
    const mat = m.material as THREE.ShaderMaterial;
    const info = mat.userData?.r6Reticle as { size: [number, number] } | undefined;
    const eye = mat.uniforms?.uEye?.value as THREE.Vector3 | undefined;
    const ctr = mat.uniforms?.uCenter?.value as THREE.Vector3 | undefined;
    const d = eye && ctr ? ctr.y - eye.y : 0;
    out.reticles.push({
      center: [cx, cy],
      yaw,
      pitch,
      inWindow: cx >= win.x0 && cx <= win.x1 && cy >= win.y0 && cy <= win.y1,
      window: win,
      sizePx: info && d > 0 ? (info.size[1] / (compression * d) / (2 * tanHalf)) * h : undefined,
    });
  });
  if (aim) out.aim = toPx(new THREE.Vector3(...aim).applyMatrix4(weapon.matrixWorld), camera, w, h);
  // weapon screen box from its vertices in front of the eye (sampled), clamped to the canvas
  const wb = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const mv = new THREE.Matrix4();
  weapon.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || m.name === 'r6-reticle-vm' || m.name === 'r6-lens') return;
    const pos = m.geometry.getAttribute('position');
    if (!pos) return;
    mv.multiplyMatrices(inv, m.matrixWorld);
    const step = Math.max(1, Math.floor(pos.count / 1500));
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mv);
      if (v.z > -0.02) continue;
      v.applyMatrix4((camera as THREE.PerspectiveCamera).projectionMatrix);
      const x = THREE.MathUtils.clamp(((v.x + 1) / 2) * w, 0, w);
      const y = THREE.MathUtils.clamp(((1 - v.y) / 2) * h, 0, h);
      wb.x0 = Math.min(wb.x0, x);
      wb.y0 = Math.min(wb.y0, y);
      wb.x1 = Math.max(wb.x1, x);
      wb.y1 = Math.max(wb.y1, y);
    }
  });
  if (Number.isFinite(wb.x0)) out.weapon = wb;
  return out;
}
