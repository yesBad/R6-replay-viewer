/**
 * Shadow-pass depth programs of a round's breakable chunks, compiled ahead (unit 110,
 * docs/units/110-round-destruction.md).
 *
 * A round change rebinds the breakable chunks' materials (runtime.ts `assignChunkMaterials`) and refreshes the
 * static sun shadow map. three draws each shadow caster with one shared depth material (the chunk's
 * `customDepthMaterial`, the destruction depth material of its mode, or three's own) after copying the chunk
 * material's side, map, alpha test and clipping onto it (`WebGLShadowMap` `getDepthMaterial`); a change of the
 * alpha-test class re-derives the program from that chunk's state. A chunk whose state makes a cache key no
 * draw built before compiles that program inside the shadow pass and blocks on it: on real Chalet one such
 * depth program held the round change's frame for 1.8 s.
 *
 * Here every (depth material, mesh shape, copied state) a round's shadow casters can make is compiled with
 * `compileAsync` (linked in parallel, never waited on by a frame) through a stand-in depth material with the
 * same program (shader.ts `depthStandIn`), under the shadow pass's render state: a render target bound (linear
 * output, no tone mapping) and no global clipping planes (three projects none in shadow passes). Every key the
 * pass can derive is one chunk's own state (it re-derives only at a chunk, from that chunk), so this covers it.
 */
import * as THREE from 'three';
import type { WarmItem } from './nextRoundWarm';
import { shapeKey, warmProxies } from './nextRoundWarm';
import type { DestructionGpu, VariantMode } from './shader';

const SHADOW_SIDE: Record<number, THREE.Side> = {
  [THREE.FrontSide]: THREE.BackSide,
  [THREE.BackSide]: THREE.FrontSide,
  [THREE.DoubleSide]: THREE.DoubleSide,
};

type ShadowMat = THREE.Material & {
  map?: THREE.Texture | null;
  alphaMap?: THREE.Texture | null;
  displacementMap?: THREE.Texture | null;
  displacementScale?: number;
  displacementBias?: number;
  wireframe?: boolean;
  wireframeLinewidth?: number;
  linewidth?: number;
};

/** What three's shadow pass copies from a caster's material onto its depth material (`getDepthMaterial`). */
export function applyShadowState(result: THREE.Material, material: THREE.Material, vsm: boolean): void {
  const r = result as ShadowMat;
  const m = material as ShadowMat;
  r.visible = m.visible;
  r.wireframe = m.wireframe ?? false;
  r.side = m.shadowSide !== null ? m.shadowSide : vsm ? m.side : SHADOW_SIDE[m.side];
  r.alphaMap = m.alphaMap ?? null;
  r.alphaTest = m.alphaToCoverage === true ? 0.5 : m.alphaTest;
  r.map = m.map ?? null;
  r.clipShadows = m.clipShadows;
  r.clippingPlanes = m.clippingPlanes;
  r.clipIntersection = m.clipIntersection;
  r.displacementMap = m.displacementMap ?? null;
  r.displacementScale = m.displacementScale ?? 1;
  r.displacementBias = m.displacementBias ?? 0;
  r.wireframeLinewidth = m.wireframeLinewidth ?? 1;
  r.linewidth = m.linewidth ?? 1;
}

/** The program-relevant part of a caster's shadow-pass state (one stand-in per distinct key). */
export function shadowStateKey(
  mesh: THREE.Mesh,
  material: THREE.Material,
  mode: VariantMode | null,
  vsm: boolean,
): string {
  const m = material as ShadowMat;
  const side = m.shadowSide !== null ? m.shadowSide : vsm ? m.side : SHADOW_SIDE[m.side];
  const at = m.alphaToCoverage === true ? 0.5 : m.alphaTest;
  const tex = (t: THREE.Texture | null | undefined) => (t ? `${t.channel}` : '-');
  return [
    mode ?? 'plain',
    shapeKey(mesh),
    side,
    at > 0 ? 1 : 0,
    tex(m.map),
    tex(m.alphaMap),
    tex(m.displacementMap),
    m.wireframe ? 1 : 0,
    m.clipShadows && m.clippingPlanes?.length
      ? `c${m.clippingPlanes.length}${m.clipIntersection ? 'i' : ''}`
      : '-',
  ].join('|');
}

/** A shadow caster of a round: its chunk mesh, the material it is drawn with, its destruction depth mode. */
export interface ShadowCaster {
  mesh: THREE.Mesh;
  material: THREE.Material;
  /** Destruction depth material mode (`customDepthMaterial`), `null` = three's own depth material. */
  mode: VariantMode | null;
}

/** One compile stand-in per shadow-pass state key, kept per map (`DestructionGpu`). */
export class ShadowDepthWarm {
  private standIns = new Map<string, THREE.Material>();

  constructor(private readonly gpu: DestructionGpu) {}

  /** Stand-ins (with the chunk mesh each draws) for the casters' distinct states; reused across rounds. */
  items(casters: readonly ShadowCaster[], vsm: boolean): WarmItem[] {
    const out = new Map<string, WarmItem>();
    for (const c of casters) {
      if (!c.mesh.castShadow || !c.material.visible) continue;
      const key = shadowStateKey(c.mesh, c.material, c.mode, vsm);
      if (out.has(key)) continue;
      let m = this.standIns.get(key);
      if (!m) {
        m = this.gpu.depthStandIn(c.mode);
        applyShadowState(m, c.material, vsm);
        this.standIns.set(key, m);
      }
      out.set(key, { mesh: c.mesh, material: m });
    }
    return [...out.values()];
  }

  get size(): number {
    return this.standIns.size;
  }
}

/** Whether a warm item is a shadow-pass depth stand-in. */
export function isShadowDepth(it: WarmItem): boolean {
  return it.material.userData.r6ShadowDepth === true;
}

/** A render target of the scene's shadow pass (the first shadow map in it), or null: no shadow pass yet. */
export function shadowTarget(scene: THREE.Object3D): THREE.WebGLRenderTarget | null {
  let target: THREE.WebGLRenderTarget | null = null;
  scene.traverseVisible((o) => {
    if (target) return;
    const l = o as THREE.DirectionalLight;
    if (l.isLight && l.castShadow && l.shadow?.map) target = l.shadow.map as THREE.WebGLRenderTarget;
  });
  return target;
}

/**
 * Compile depth stand-ins under the shadow pass's state: a render target bound, no global clipping planes, and
 * no fog or environment (the pass draws with no scene: three's empty scene). The lights are the scene's, as in
 * the pass. Restores the renderer and the scene. Resolves once they are linked; at once without a shadow pass.
 */
export function compileShadowDepth(
  renderer: THREE.WebGLRenderer,
  items: readonly WarmItem[],
  camera: THREE.Camera,
  scene: THREE.Scene,
): Promise<unknown> {
  if (!items.length || !renderer.shadowMap.enabled || typeof renderer.compileAsync !== 'function')
    return Promise.resolve();
  const target = shadowTarget(scene);
  if (!target) return Promise.resolve();
  const prevTarget = renderer.getRenderTarget();
  const prevFace = renderer.getActiveCubeFace();
  const prevLevel = renderer.getActiveMipmapLevel();
  const prevClip = renderer.clippingPlanes;
  const { fog, environment } = scene;
  renderer.setRenderTarget(target);
  renderer.clippingPlanes = [];
  scene.fog = null;
  scene.environment = null;
  try {
    return renderer.compileAsync(warmProxies(items), camera, scene);
  } finally {
    scene.fog = fog;
    scene.environment = environment;
    renderer.clippingPlanes = prevClip;
    renderer.setRenderTarget(prevTarget, prevFace, prevLevel);
  }
}
