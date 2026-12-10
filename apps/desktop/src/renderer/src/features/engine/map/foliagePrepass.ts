/**
 * Depth pre-pass for the map (unit 46 "GPU per pass", `engine.experiment({ foliagePrepass })`).
 *
 * The lit map program (GI probes with visibility, clustered lights) is the frame's cost, and the opaque pass
 * is sorted by program, not by depth, so hidden surfaces were shaded and then overdrawn: tree crowns behind
 * walls, rooms behind rooms. Spec 46 showed it by reordering: drawing the chunks first moved ~14 ms from the
 * props to the chunks instead of saving it. Here the main camera first lays down depth for the merged chunks
 * (walls, floors) and the cut-out cards, with a cheap depth-only program; the real draws then shade only what
 * is in front.
 *
 * Each covered mesh gets a child that draws first (render order − 1): the same geometry, instance buffer (and
 * for cut-outs the map, UV transform and alpha), colour writes off, depth pushed back by a polygon offset so
 * the real draw of the same surface still passes its depth test while surfaces behind it fail before
 * shading. The real draws write the final depth, so colour and depth come out as without the pre-pass.
 *
 * Cut-out cards (`alphaMode: 'mask'`, double-sided, alpha to coverage) write pre-pass depth only where the
 * real draw is sure to cover every geometric sample: alpha ≥ alphaTest + fwidth(alpha) (where three's alpha
 * to coverage reaches full coverage) plus a margin. Leaf edges (partial coverage) draw as before.
 *
 * Not for breakable chunks or groups (destruction variants discard destroyed elements), transparent
 * materials, cut-outs without a map, or opaque materials with their own offset or displacement.
 */
import * as THREE from 'three';
import { prepassBatchFlags, registerDepthMember, setDepthBatchChunks } from './depthBatch';

/**
 * Which map surfaces get the pre-pass, a bit mask: 1 = cut-out cards, 2 = opaque instanced props, 4 = opaque
 * merged chunks (walls, floors). 0 = off.
 */
export type PrepassMode = number;
export const PREPASS_CUTOUT = 1;
export const PREPASS_INSTANCED = 2;
export const PREPASS_CHUNKS = 4;
/** Cut-outs and chunks (the props add draws for no further gain: unit 46 "GPU per pass"). */
export const FOLIAGE_PREPASS_DEFAULT: PrepassMode = PREPASS_CUTOUT | PREPASS_CHUNKS;
export const foliagePrepassFlags: { mode: PrepassMode } = { mode: FOLIAGE_PREPASS_DEFAULT };

/**
 * The pre-pass children live on this layer alone, and only the main (perspective) camera enables it: the
 * overhead and minimap cameras look down at floors where hidden surfaces are rare (the full pre-pass measured a
 * net loss there), and the sun's shadow and relight cameras never need it. The orthographic overhead can take
 * the chunk batches alone, limited to the viewed floor (`SLAB_PREPASS_LAYER`, `setDepthSlab`: ./depthBatch.ts,
 * unit 118 `engine.experiment({ overheadPrepass })`).
 */
export const PREPASS_LAYER = 5;
export { SLAB_PREPASS_LAYER } from './depthBatch';

/** Alpha above the full-coverage point a texel must have to be pre-passed (texture and derivative noise). */
export const PREPASS_ALPHA_MARGIN = 0.04;

/** Live pre-pass children (weak: a disposed map's meshes go with it). */
const kids = new Set<WeakRef<THREE.Mesh>>();
const cache = new WeakMap<THREE.Material, THREE.MeshBasicMaterial | null>();
/** Mode 2's depth-only materials for opaque surfaces, one per side. */
const opaque = new Map<THREE.Side, THREE.MeshBasicMaterial>();

/** A plain opaque map material (no cut-out, no blending, no vertex tricks): any depth-only program will do. */
function isPlainOpaque(s: THREE.MeshStandardMaterial): boolean {
  return (
    s.isMeshStandardMaterial === true &&
    !(s.alphaTest > 0) &&
    !s.transparent &&
    s.depthWrite &&
    s.depthTest &&
    s.colorWrite &&
    !s.alphaToCoverage &&
    !s.displacementMap &&
    !s.polygonOffset
  );
}

function opaqueMaterial(side: THREE.Side): THREE.MeshBasicMaterial {
  let m = opaque.get(side);
  if (!m) {
    m = new THREE.MeshBasicMaterial({
      side,
      colorWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 2,
      fog: false,
      toneMapped: false,
    });
    m.name = 'opaque-prepass';
    opaque.set(side, m);
  }
  return m;
}

/** The depth-only material for `src`, or null when `src` is not a pre-passable cut-out. */
export function prepassMaterial(src: THREE.Material): THREE.MeshBasicMaterial | null {
  if (cache.has(src)) return cache.get(src) ?? null;
  const s = src as THREE.MeshStandardMaterial;
  const ok =
    s.isMeshStandardMaterial === true &&
    s.alphaTest > 0 &&
    !s.transparent &&
    !!s.map &&
    s.depthWrite &&
    s.depthTest &&
    s.colorWrite &&
    !s.vertexColors &&
    !s.alphaMap;
  if (!ok) {
    cache.set(src, null);
    return null;
  }
  const m = new THREE.MeshBasicMaterial({
    map: s.map,
    side: s.side,
    alphaTest: s.alphaTest,
    opacity: s.opacity,
    colorWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 2,
    fog: false,
    toneMapped: false,
  });
  m.name = 'foliage-prepass';
  // the real material's main-layer UV transform (map/shaderChunks.ts R6_UV_VERTEX), shared by reference
  const uv = (s.userData.r6UvA as THREE.IUniform | undefined) ?? { value: [1, 1, 0, 0] };
  m.onBeforeCompile = (sh) => {
    sh.uniforms.r6UvA = uv;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform vec4 r6UvA;')
      .replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\n#ifdef USE_MAP\n\tvMapUv = vMapUv * r6UvA.xy + r6UvA.zw;\n#endif',
      );
    sh.fragmentShader = sh.fragmentShader.replace(
      '#include <alphatest_fragment>',
      `if ( diffuseColor.a < alphaTest + fwidth( diffuseColor.a ) + ${PREPASS_ALPHA_MARGIN.toFixed(3)} ) discard;`,
    );
  };
  m.customProgramCacheKey = () => 'r6prez-1';
  src.addEventListener('dispose', () => m.dispose());
  cache.set(src, m);
  return m;
}

/**
 * Add the depth pre-pass child to a map mesh (instanced or plain) when its material is a pre-passable cut-out.
 * The child shares the geometry and the instance buffer, draws the parent's instance count, and is hidden
 * with its parent.
 */
export function addPrepass(mesh: THREE.Mesh | THREE.InstancedMesh): THREE.Mesh | null {
  if (Array.isArray(mesh.material)) return null;
  const cut = prepassMaterial(mesh.material);
  const pm =
    cut ??
    (isPlainOpaque(mesh.material as THREE.MeshStandardMaterial) ? opaqueMaterial(mesh.material.side) : null);
  if (!pm) return null;
  const kind = cut
    ? PREPASS_CUTOUT
    : (mesh as THREE.InstancedMesh).isInstancedMesh
      ? PREPASS_INSTANCED
      : PREPASS_CHUNKS;
  let kid: THREE.Mesh;
  const im = mesh as THREE.InstancedMesh;
  if (im.isInstancedMesh) {
    const k = new THREE.InstancedMesh(mesh.geometry, pm, 0);
    k.instanceMatrix = im.instanceMatrix;
    k.boundingSphere = im.boundingSphere;
    k.boundingBox = im.boundingBox;
    k.onBeforeRender = () => {
      k.count = im.count;
    };
    kid = k;
  } else kid = new THREE.Mesh(mesh.geometry, pm);
  kid.frustumCulled = mesh.frustumCulled;
  kid.castShadow = false;
  kid.receiveShadow = false;
  kid.renderOrder = mesh.renderOrder - 1;
  kid.raycast = () => {};
  kid.layers.set(PREPASS_LAYER);
  kid.matrixAutoUpdate = false;
  kid.name = `prez:${mesh.name}`;
  kid.visible = (foliagePrepassFlags.mode & kind) !== 0;
  kid.userData = { prepass: kind };
  mesh.add(kid);
  kids.add(new WeakRef(kid));
  // opaque chunks: their depth goes through the map's few batch meshes once the load finished (./depthBatch.ts)
  if (kind === PREPASS_CHUNKS) registerDepthMember(mesh, kid);
  return kid;
}

/** Show the pre-pass children of the kinds in `mode` (`PREPASS_*` bits). */
export function setFoliagePrepass(mode: PrepassMode): void {
  foliagePrepassFlags.mode = mode & 7;
  for (const r of [...kids]) {
    const k = r.deref();
    if (!k) kids.delete(r);
    else
      k.visible =
        (foliagePrepassFlags.mode & (k.userData.prepass as number)) !== 0 &&
        !(k.userData.batched && prepassBatchFlags.on);
  }
  setDepthBatchChunks((foliagePrepassFlags.mode & PREPASS_CHUNKS) !== 0);
}

/** Pre-pass children alive (stats). */
export function prepassCount(): number {
  let n = 0;
  for (const r of [...kids]) {
    if (r.deref()?.parent) n++;
    else kids.delete(r);
  }
  return n;
}
