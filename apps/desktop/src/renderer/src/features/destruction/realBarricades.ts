/**
 * Barricade model provider backed by unit 36's real gadget models (features/characters/devices.ts).
 *
 * The devices layer draws the intact barricade: the game's model posed by the replay entity (`misc.data.qx..qw`),
 * hidden by its own fold of despawn / `destruction` break and repair events. This provider therefore gives the
 * destruction layer (barricades.ts) an empty intact proxy (its raycast hits the real model) and the loose planks
 * that fly when it breaks: placed across the real model's bounds and textured with its material.
 *
 * A barricade the devices layer will not draw (no rotation in the replay, or no model after `WAIT_MS`) gets
 * `null`, so the PLACEHOLDER planks stay the fallback.
 */
import * as THREE from 'three';
import { barricades } from '../characters/devices';
import { allocFlags } from '../engine/allocFlags';
import { applyLightingHook, litCloneFlags } from '../engine/lightingShader';
import type { BarricadeModel, BarricadeModelProvider, BarricadeModelRequest } from './barricades';

/** How long to wait for the devices layer to know the barricade (it binds the round in the same frames). */
const KNOW_MS = 5_000;
/** How long to wait for its model (a cold cache builds gadget models on demand). */
const WAIT_MS = 120_000;
const POLL_MS = 250;
const PLANKS = 6;

const _inv = new THREE.Matrix4();
const _m = new THREE.Matrix4();
const _box = new THREE.Box3();

/**
 * Bounds of `object`'s meshes in the frame of `frame` (default: its own), and the first mesh material. The
 * devices layer's ownership light (`team-light`) is not part of the model.
 */
export function localBounds(
  object: THREE.Object3D,
  frame: THREE.Object3D = object,
): { box: THREE.Box3; material: THREE.Material | null } {
  frame.updateWorldMatrix(true, true);
  object.updateWorldMatrix(true, true);
  _inv.copy(frame.matrixWorld).invert();
  const box = new THREE.Box3();
  let material: THREE.Material | null = null;
  object.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || o.name === 'team-light') return;
    mesh.geometry.computeBoundingBox();
    const bb = mesh.geometry.boundingBox;
    if (!bb) return;
    _m.multiplyMatrices(_inv, mesh.matrixWorld);
    box.union(_box.copy(bb).applyMatrix4(_m));
    if (!material) material = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) ?? null;
  });
  return { box, material };
}

/**
 * Loose planks across a real barricade model: `PLANKS` boards stacked along the model's height (its local Y;
 * the panel hangs down −Y from the pivot), as wide as the wider of local X / Z. Rest poses are in the frame of
 * `world` (the replay frame the destruction layer draws in).
 */
export function planksFromModel(
  req: BarricadeModelRequest,
  object: THREE.Object3D,
  world: THREE.Object3D,
): BarricadeModel | null {
  const { box, material } = localBounds(object);
  if (box.isEmpty()) return null;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const alongX = size.x >= size.z;
  const width = alongX ? size.x : size.z;
  const thick = Math.min(0.06, Math.max(0.03, alongX ? size.z : size.x));
  const h = size.y / PLANKS;
  const mat = material
    ? material.clone()
    : new THREE.MeshStandardMaterial({ color: 0x6e4f33, roughness: 0.85, metalness: 0 });
  // unit 151: lit from the first draw (a clone of the model's hooked material carries its flag but not the hook;
  // the lighting rig's scan would hook it a frame after its first draw, which the warm-up never compiles)
  if (litCloneFlags.on) applyLightingHook(mat);
  const plank = new THREE.BoxGeometry(alongX ? width : thick, h * 0.86, alongX ? thick : width);
  // object frame → world (replay) frame
  world.updateWorldMatrix(true, false);
  const toWorld = new THREE.Matrix4().copy(world.matrixWorld).invert().multiply(object.matrixWorld);
  const pieces: THREE.Object3D[] = [];
  const geoms: THREE.BufferGeometry[] = [plank];
  for (let i = 0; i < PLANKS; i++) {
    // each board shows its own horizontal slice of the barricade texture (rows bottom to top), not all of it
    const g = plank.clone();
    const uv = g.getAttribute('uv') as THREE.BufferAttribute;
    for (let k = 0; k < uv.count; k++) uv.setY(k, (i + uv.getY(k)) / PLANKS);
    geoms.push(g);
    const m = new THREE.Mesh(g, mat);
    const tilt = (((i * 37) % 7) / 7 - 0.5) * 0.03;
    const local = new THREE.Matrix4().compose(
      new THREE.Vector3(center.x, box.min.y + h * (i + 0.5), center.z),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), tilt),
      new THREE.Vector3(1, 1, 1),
    );
    new THREE.Matrix4().multiplyMatrices(toWorld, local).decompose(m.position, m.quaternion, m.scale);
    m.castShadow = false;
    m.receiveShadow = true;
    m.name = `plank${i}`;
    pieces.push(m);
  }
  const proxy = new THREE.Group();
  proxy.name = `barricade-real:${req.entityId}`;
  proxy.userData.realModel = true;
  // the devices layer draws the intact model; rays through the destruction layer still hit it
  proxy.raycast = (rc: THREE.Raycaster, out: THREE.Intersection[]) => {
    // unit 104: every ray asks every barricade; `drawn` builds no state objects (frameScratch)
    if (allocFlags.frameScratch) {
      const o = barricades.drawn(req.entityId);
      if (o) rc.intersectObject(o, true, out);
      return;
    }
    const b = barricades.get(req.entityId);
    if (b?.visible && b.object) rc.intersectObject(b.object, true, out);
  };
  return {
    object: proxy,
    pieces,
    dispose() {
      for (const g of geoms) g.dispose();
      mat.dispose();
    },
  };
}

/** Provider over unit 36's barricade models (see the file comment). */
export function realBarricadeProvider(world: THREE.Object3D): BarricadeModelProvider {
  return {
    name: 'gadget-models',
    create(req) {
      return new Promise<BarricadeModel | null>((resolve) => {
        const t0 = performance.now();
        const tick = () => {
          const b = barricades.get(req.entityId);
          const waited = performance.now() - t0;
          if (!b) {
            if (waited > KNOW_MS) resolve(null);
            else setTimeout(tick, POLL_MS);
            return;
          }
          // without a decoded rotation the devices layer never draws it
          if (!b.q) return resolve(null);
          if (b.object) return resolve(planksFromModel(req, b.object, world));
          if (waited > WAIT_MS) resolve(null);
          else setTimeout(tick, POLL_MS);
        };
        tick();
      });
    },
  };
}
