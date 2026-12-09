/**
 * Rig-frame skinning. A `SkinnedRig` writes every bone's matrix in the rig frame (the rig group's space)
 * itself, from the canonical pose, so its bones need no parents and no world matrices. Stock three skinning
 * made them scene objects anyway: each render walked them (8,800 bone objects for 10 characters on real
 * Chalet R04: every GLB part has its own bone set), multiplied their world matrices, then multiplied each by
 * its inverse bind again in `Skeleton.update` for every render (main view, minimap, other views): about
 * 28,000 of the frame's 30,000 matrix products (spec 46).
 *
 * Here the bones stay out of the scene graph, and the skin matrices are computed once per pose write:
 *   skin(j) = bone(j).matrix · inverseBind(j)        (rig frame)
 * The meshes sit at identity under the rig group and use the detached bind mode with an identity bind, so the
 * shader's `modelMatrix · bindMatrixInverse · skin · bindMatrix` is `group.matrixWorld · skin`, which is what
 * the scene bones gave (`bone.matrixWorld · inverseBind`, bone.matrixWorld = group.matrixWorld · bone.matrix).
 */
import * as THREE from 'three';

const _m = new THREE.Matrix4();

/** A skeleton of rig-frame bones (not in the scene graph): skin matrices recomputed only after `touch()`. */
export class RigFrameSkeleton extends THREE.Skeleton {
  private dirty = true;
  /** Skin matrix recomputations so far (tests, profiling). */
  updates = 0;

  /** The bones' matrices were written: recompute on the next update. */
  touch(): void {
    this.dirty = true;
  }

  override update(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.updates++;
    const bones = this.bones;
    const inverses = this.boneInverses;
    const out = this.boneMatrices;
    if (!out) return;
    for (let i = 0; i < bones.length; i++) {
      _m.multiplyMatrices(bones[i].matrix, inverses[i]);
      _m.toArray(out, i * 16);
    }
    if (this.boneTexture !== null) this.boneTexture.needsUpdate = true;
  }
}

/** A skinned mesh of a `RigFrameSkeleton`, at identity under its rig group. */
export class RigSkinnedMesh extends THREE.SkinnedMesh {
  constructor(
    geometry: THREE.BufferGeometry,
    material: THREE.Material | THREE.Material[],
    skeleton: RigFrameSkeleton,
  ) {
    super(geometry, material);
    this.bind(skeleton, new THREE.Matrix4());
    this.bindMode = THREE.DetachedBindMode;
  }

  /** CPU skinning (bounds, raycasts) in the mesh's own frame, from the rig-frame bone matrices. */
  override applyBoneTransform(index: number, vector: THREE.Vector3): THREE.Vector3;
  override applyBoneTransform(index: number, vector: THREE.Vector4): THREE.Vector4;
  override applyBoneTransform(
    index: number,
    vector: THREE.Vector3 | THREE.Vector4,
  ): THREE.Vector3 | THREE.Vector4 {
    const skeleton = this.skeleton;
    const attrs = this.geometry.attributes;
    const v4 = (vector as THREE.Vector4).isVector4 === true;
    _base.set(vector.x, vector.y, vector.z, v4 ? (vector as THREE.Vector4).w : 1);
    _sum.set(0, 0, 0, 0);
    for (let i = 0; i < 4; i++) {
      const w = attrs.skinWeight.getComponent(index, i);
      if (w === 0) continue;
      const b = attrs.skinIndex.getComponent(index, i);
      _m.multiplyMatrices(skeleton.bones[b].matrix, skeleton.boneInverses[b]);
      _sum.addScaledVector(_tmp.copy(_base).applyMatrix4(_m), w);
    }
    if (v4) (vector as THREE.Vector4).copy(_sum);
    else (vector as THREE.Vector3).set(_sum.x, _sum.y, _sum.z);
    return vector;
  }
}

const _base = new THREE.Vector4();
const _tmp = new THREE.Vector4();
const _sum = new THREE.Vector4();

/**
 * Skin matrices of several `RigFrameSkeleton`s side by side (bone `k` of part `p` at index offset(p) + k), for
 * one mesh merged from several parts (the character's outline, `SkinnedRig.mergeOutlines`). Copies the parts'
 * skin matrices when they changed; the parts compute them as usual.
 */
export class MergedRigSkeleton extends RigFrameSkeleton {
  private readonly seen: number[];

  constructor(private readonly parts: readonly RigFrameSkeleton[]) {
    super(
      parts.flatMap((p) => p.bones),
      parts.flatMap((p) => p.boneInverses),
    );
    this.seen = parts.map(() => -1);
  }

  override update(): void {
    const out = this.boneMatrices;
    if (!out) return;
    let off = 0;
    let changed = false;
    for (let i = 0; i < this.parts.length; i++) {
      const p = this.parts[i];
      p.update();
      const n = p.bones.length * 16;
      if (p.updates !== this.seen[i] && p.boneMatrices) {
        this.seen[i] = p.updates;
        out.set(p.boneMatrices.subarray(0, n), off);
        changed = true;
      }
      off += n;
    }
    if (changed) {
      this.updates++;
      if (this.boneTexture !== null) this.boneTexture.needsUpdate = true;
    }
  }
}
