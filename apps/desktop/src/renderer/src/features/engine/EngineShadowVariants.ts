/**
 * Shadow depth materials per object kind (unit 121, `engine.experiment({ keyFix })`).
 *
 * three's shadow pass draws every caster without a `customDepthMaterial` with one shared `MeshDepthMaterial`
 * (or a clone of it per alpha-tested source material). The map's instanced placements, the merged chunks and
 * the skinned characters all cast shadows, so that one material alternates between instanced, plain and
 * skinned draws, and each alternation makes `setProgram` re-derive its program (parameters, cache key,
 * uniform list) because its current program was built for the other kind. A shadow-map refresh paid it for
 * every change of kind along the caster list.
 *
 * Here each such draw goes through a variant of the depth material per object kind: `makeVariant`
 * (./EngineVariants.ts, an `Object.create` with its own id, uuid and listeners; `side` writes through, the
 * version follows the original). three sets the per-caster state (side, map, alpha test, clipping) on the
 * original right before the draw, and the variant reads it through its prototype, so each variant keeps one
 * program: the same cache key as the original's for that kind, so nothing new compiles.
 *
 * Which draws: `renderBufferDirect` with no scene (three's shadow pass passes null) and a `MeshDepthMaterial`,
 * drawn for an instanced, skinned or batched object. Plain and morphed objects keep the original (three's key
 * also holds the morph layout), and so do point-light shadows (`MeshDistanceMaterial`: three keeps the light
 * on that material's own renderer properties). Disposing the original disposes its variants.
 */
import type * as THREE from 'three';
import { kindBits, MORPH_BIT } from './EngineProgramGate';
import { makeVariant } from './EngineVariants';

export const shadowVariantFlags = { on: true };

type Mat = THREE.Material;
type RBD = THREE.WebGLRenderer['renderBufferDirect'];

export interface ShadowVariantStats {
  /** Depth draws redirected to a kind variant (since install). */
  redirected: number;
  /** Variants created. */
  variants: number;
}

export class ShadowVariants {
  private byMat = new WeakMap<Mat, Map<number, Mat>>();
  readonly stats: ShadowVariantStats = { redirected: 0, variants: 0 };

  /** The material a shadow-pass draw of `m` for `object` should use. */
  pick(m: Mat, object: THREE.Object3D): Mat {
    const k = kindBits(object);
    // morphed casters: three's key also holds the morph layout, which one variant cannot pin (left as before)
    if (k === 0 || k & MORPH_BIT) return m;
    let per = this.byMat.get(m);
    if (!per) {
      const fresh = new Map<number, Mat>();
      per = fresh;
      this.byMat.set(m, fresh);
      const onDispose = () => {
        m.removeEventListener('dispose', onDispose);
        if (this.byMat.get(m) === fresh) this.byMat.delete(m);
        for (const v of fresh.values()) v.dispose();
      };
      m.addEventListener('dispose', onDispose);
    }
    let v = per.get(k);
    if (!v) {
      v = makeVariant(m);
      per.set(k, v);
      this.stats.variants++;
    }
    this.stats.redirected++;
    return v;
  }
}

// not the point lights' MeshDistanceMaterial: three keeps the light on that material's own properties
const isDepth = (m: Mat | null | undefined): boolean =>
  (m as THREE.MeshDepthMaterial | null | undefined)?.isMeshDepthMaterial === true;

/** Wrap `renderer.renderBufferDirect` (see the file comment). Returns the uninstaller. */
export function installShadowVariants(renderer: THREE.WebGLRenderer, sv: ShadowVariants): () => void {
  const own = Object.hasOwn(renderer, 'renderBufferDirect');
  const rbd: RBD = renderer.renderBufferDirect;
  const wrapped: RBD = function (
    this: THREE.WebGLRenderer,
    camera,
    scene,
    geometry,
    material,
    object,
    group,
  ) {
    const m =
      shadowVariantFlags.on && scene === null && isDepth(material) ? sv.pick(material, object) : material;
    return rbd.call(this, camera, scene, geometry, m, object, group);
  };
  renderer.renderBufferDirect = wrapped;
  return () => {
    if (renderer.renderBufferDirect !== wrapped) return;
    if (own) renderer.renderBufferDirect = rbd;
    else delete (renderer as { renderBufferDirect?: unknown }).renderBufferDirect;
  };
}
