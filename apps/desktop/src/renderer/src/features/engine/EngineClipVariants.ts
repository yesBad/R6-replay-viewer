/**
 * Clip-plane variants (unit 121, `engine.experiment({ keyFix })`).
 *
 * three keys a program on the number of clipping planes and keeps one current program per material, so a
 * material drawn with the clipping plane in one render and without it in the next re-derives its program
 * (`getProgram`: parameters, cache key, uniform list) every time it alternates. On real Chalet R04 in the
 * player views every program-key derivation of steady play was this one (spec 46 `keyNames`, reason `clip`):
 * the minimap's tile renders draw the map with the floor's clipping plane, and every map material they drew
 * re-derived twice, once in the tile and once back in the next main view (~360 materials, 2 × per tile).
 *
 * Here, every draw of the main scene made while `renderer.clippingPlanes` holds a plane goes through a clip
 * variant of its material (`makeVariant`, ./EngineVariants.ts: an `Object.create` with its own id, uuid and
 * listeners; every property, uniform value and `version` bump read live through the prototype). The variant
 * only ever draws clipped and the material only unclipped, so both keep their program. Their cache keys are
 * the ones the material had in each state, so the programs are the ones three already has (the map's clipped
 * programs are compiled ahead): nothing new compiles, and the same uniforms are uploaded.
 *
 * - Which draws: `renderBufferDirect` with the main scene and at least one clipping plane. Shadow passes (no
 *   scene), other scenes (the minimap's tiles and markers, the post chain's quads) and shader materials (they
 *   keep their uniforms on the material and three writes `uniformsNeedUpdate` on it) are left alone.
 * - Installed below the side variants (EngineSideVariants.ts): a transparent double-sided pass first gets its
 *   side variant, then the clip variant of that.
 * - Compiles with the clipping plane (Engine's `compileKeys`, the program gate's clipped warm-ups) build the
 *   variants' programs instead of the materials' (`view`): the variants arrive linked, and the materials are
 *   never switched to their clipped program by a compile.
 * - Disposing the material disposes its variant.
 */
import type * as THREE from 'three';
import { makeVariant } from './EngineVariants';

export const clipVariantFlags = { on: true };

type Mat = THREE.Material;
type RBD = THREE.WebGLRenderer['renderBufferDirect'];

export interface ClipVariantStats {
  /** Clipped draws redirected to a variant (since install). */
  redirected: number;
  /** Variants created. */
  variants: number;
}

export class ClipVariants {
  private byMat = new WeakMap<Mat, Mat>();
  readonly stats: ClipVariantStats = { redirected: 0, variants: 0 };

  /** The material a clipped draw of `m` uses. */
  pick(m: Mat): Mat {
    this.stats.redirected++;
    return this.variantOf(m);
  }

  /** `m`'s clip variant (shader materials: `m` itself, they are drawn as they are). */
  variantOf(m: Mat): Mat {
    if ((m as THREE.ShaderMaterial).isShaderMaterial === true) return m;
    let v = this.byMat.get(m);
    if (!v) {
      const nv = makeVariant(m);
      v = nv;
      this.byMat.set(m, nv);
      this.stats.variants++;
      const onDispose = () => {
        m.removeEventListener('dispose', onDispose);
        if (this.byMat.get(m) === nv) this.byMat.delete(m);
        nv.dispose();
      };
      m.addEventListener('dispose', onDispose);
    }
    return v;
  }

  /**
   * A stand-in for `root` in `renderer.compile` with the clipping plane: its traversal visits a copy of each
   * drawable (`Object.create`: same type, geometry, instancing) that holds the clip variants of its materials,
   * so the clipped programs are built for the variants that will draw them, and the materials keep their
   * unclipped program (a clipped compile of the material itself would make its next unclipped draw re-derive).
   * Lights are visited as they are.
   */
  view(root: THREE.Object3D): THREE.Object3D {
    const stand = Object.create(root) as THREE.Object3D;
    stand.traverse = (cb) => {
      root.traverse((o) => {
        const m = (o as THREE.Mesh).material as Mat | Mat[] | undefined;
        if (!m) {
          cb(o);
          return;
        }
        const p = Object.create(o) as THREE.Mesh;
        p.material = Array.isArray(m) ? m.map((x) => (x ? this.variantOf(x) : x)) : this.variantOf(m);
        cb(p);
      });
    };
    stand.traverseVisible = (cb) => root.traverseVisible(cb);
    return stand;
  }
}

/** Wrap `renderer.renderBufferDirect` for draws of `scene` (see the file comment). Returns the uninstaller. */
export function installClipVariants(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  cv: ClipVariants,
): () => void {
  const own = Object.hasOwn(renderer, 'renderBufferDirect');
  const rbd: RBD = renderer.renderBufferDirect;
  const wrapped: RBD = function (this: THREE.WebGLRenderer, camera, s, geometry, material, object, group) {
    const m =
      clipVariantFlags.on &&
      s === scene &&
      renderer.clippingPlanes.length > 0 &&
      (material as THREE.ShaderMaterial).isShaderMaterial !== true
        ? cv.pick(material)
        : material;
    return rbd.call(this, camera, s, geometry, m, object, group);
  };
  renderer.renderBufferDirect = wrapped;
  return () => {
    if (renderer.renderBufferDirect !== wrapped) return;
    if (own) renderer.renderBufferDirect = rbd;
    else delete (renderer as { renderBufferDirect?: unknown }).renderBufferDirect;
  };
}
