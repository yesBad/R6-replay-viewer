/**
 * Per-side variants for transparent double-sided materials (unit 105, `engine.experiment({ sideVariants })`).
 *
 * three draws a transparent `DoubleSide` material in two passes, back faces then front faces
 * (`renderObject`): it writes `material.side` and sets `needsUpdate` before each pass. The version bump makes
 * `setProgram` re-derive the program (`getProgram`: parameters, cache key, uniform list) on every pass, two
 * derivations per draw, every frame (unit 46: weapon-attachment glass, ~6 a frame on real rounds; it used to be
 * every glass pane before the map's glass went single-pass).
 *
 * Here those two passes draw through two variants of the material instead, one per side (an
 * `Object.create(material)` with its own id, uuid and listeners and a fixed `side`), so three keeps one stable
 * program per variant. Nothing else changes: the same object is drawn by the same `renderObject`, in the same
 * order, back then front; the variant's program has the same cache key as the original's pass (so it is the
 * same program, nothing compiles), and every property and uniform value is read live through the prototype.
 *
 * - Which draws: the renderer's `renderBufferDirect` is wrapped. A draw is a pass of the pair when its material
 *   was in this render's transparent list as `DoubleSide` (not `forceSinglePass`, not a ShaderMaterial, whose
 *   uniforms live on the material) and arrives with `side` Back or Front. The list is read when three finishes
 *   it (`renderList.finish`, before any draw of the render), so every material still has its own side.
 * - Version: three bumps the original's version once before each pass. The variant's version is the original's
 *   minus those bumps, so a real `needsUpdate` (texture loaded, lighting hook) still reaches it. Every render
 *   that draws through lists is covered (the minimap's tile renders too): a pass drawn without the variant would
 *   count as a real change and cost the variant one re-derivation (never a stale program).
 * - Per object kind (instanced, skinned, batched), so a material used by several kinds still keeps one program
 *   per variant (EngineVariants.ts handles the same for opaque materials).
 * - Disposing the original disposes its variants.
 */
import * as THREE from 'three';

export const sideVariantFlags = { on: true };

type Mat = THREE.Material;
type RBD = THREE.WebGLRenderer['renderBufferDirect'];

/** A fresh, unique material id (three's ids come from a private counter). */
function nextMaterialId(): number {
  return new THREE.Material().id;
}

interface Rec {
  /** Version bumps three made on the original for the two passes. */
  bumps: number;
  /** [kind * 2 + (side === FrontSide ? 1 : 0)] */
  v: (Mat | undefined)[];
}

/** Variant of `m` drawn with a fixed `side`; its version follows `m` minus the pass bumps in `rec`. */
export function makeSideVariant(m: Mat, side: THREE.Side, rec: { bumps: number }): Mat {
  const v = Object.create(m) as Mat;
  Object.defineProperties(v, {
    id: { value: nextMaterialId() },
    uuid: { value: THREE.MathUtils.generateUUID(), writable: true },
    _listeners: { value: {}, writable: true },
    side: { value: side, writable: true },
    forceSinglePass: { value: true, writable: true },
    version: {
      get: () => m.version - rec.bumps,
      set: () => {},
    },
  });
  return v;
}

function kindOf(o: THREE.Object3D): number {
  return (
    ((o as THREE.InstancedMesh).isInstancedMesh ? 1 : 0) |
    ((o as THREE.SkinnedMesh).isSkinnedMesh ? 2 : 0) |
    ((o as unknown as { isBatchedMesh?: boolean }).isBatchedMesh ? 4 : 0)
  );
}

export interface SideVariantStats {
  /** Pass draws redirected to a variant (since install). */
  redirected: number;
  /** Variants created. */
  variants: number;
  /** Pair materials in the last scanned render list. */
  pairs: number;
}

type ListLike = { transparent: { material: Mat }[] };

export class SideVariants {
  private recs = new WeakMap<Mat, Rec>();
  /** Materials three pair-draws in the current render (stamped per render). */
  private pair = new WeakMap<Mat, number>();
  private token = 0;
  readonly stats: SideVariantStats = { redirected: 0, variants: 0, pairs: 0 };

  /** A render list was just finished (its draws follow): stamp its pair-drawn materials. */
  scanList(list: ListLike): void {
    const token = ++this.token;
    let n = 0;
    for (const it of list.transparent) {
      const m = it.material;
      if (
        m.side === THREE.DoubleSide &&
        m.forceSinglePass === false &&
        (m as THREE.ShaderMaterial).isShaderMaterial !== true
      ) {
        if (this.pair.get(m) !== token) n++;
        this.pair.set(m, token);
      }
    }
    this.stats.pairs = n;
  }

  /** The variant to draw a pass of the pair with, or null when this draw is not one. */
  redirect(material: Mat, object: THREE.Object3D): Mat | null {
    if (this.pair.get(material) !== this.token) return null;
    const side = material.side;
    if (side !== THREE.BackSide && side !== THREE.FrontSide) return null;
    let rec = this.recs.get(material);
    if (!rec) {
      const r: Rec = { bumps: 0, v: [] };
      rec = r;
      this.recs.set(material, r);
      const onDispose = () => {
        material.removeEventListener('dispose', onDispose);
        if (this.recs.get(material) === r) this.recs.delete(material);
        for (const v of r.v) v?.dispose();
      };
      material.addEventListener('dispose', onDispose);
    }
    // three set `needsUpdate` on the original right before this pass
    rec.bumps++;
    const k = kindOf(object) * 2 + (side === THREE.FrontSide ? 1 : 0);
    let v = rec.v[k];
    if (!v) {
      v = makeSideVariant(material, side, rec);
      rec.v[k] = v;
      this.stats.variants++;
    }
    this.stats.redirected++;
    return v;
  }
}

/**
 * Wrap `renderer.renderBufferDirect` (once) so the passes of transparent double-sided materials draw through
 * their side variants while `sideVariantFlags.on`, and every render list's `finish` so the pairs of each render
 * are known before it draws. Returns the uninstaller.
 */
export function installSideVariants(renderer: THREE.WebGLRenderer, sides: SideVariants): () => void {
  let live = true;
  const lists = renderer.renderLists;
  const get = lists.get.bind(lists);
  const patched = new WeakSet<object>();
  lists.get = (scene: THREE.Scene, depth: number) => {
    const l = get(scene, depth);
    if (!patched.has(l)) {
      patched.add(l);
      const finish = l.finish.bind(l);
      l.finish = () => {
        finish();
        if (live && sideVariantFlags.on) sides.scanList(l as unknown as ListLike);
      };
    }
    return l;
  };
  const orig: RBD = renderer.renderBufferDirect;
  const wrapped = function (this: THREE.WebGLRenderer, camera, scene, geometry, material, object, group) {
    if (
      sideVariantFlags.on &&
      material.transparent === true &&
      material.side !== THREE.DoubleSide &&
      scene != null // shadow passes draw with no scene; aux renders (minimap tiles) pass their root object
    ) {
      const v = sides.redirect(material, object);
      if (v) material = v;
    }
    orig.call(this, camera, scene, geometry, material, object, group);
  } as RBD;
  renderer.renderBufferDirect = wrapped;
  return () => {
    live = false;
    if (renderer.renderBufferDirect === wrapped) renderer.renderBufferDirect = orig;
  };
}
