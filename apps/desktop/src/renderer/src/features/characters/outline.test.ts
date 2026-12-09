import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { outlineFlags, SkinnedRig } from './character';
import { createTeamMaterials } from './materials';
import { MergedRigSkeleton, RigFrameSkeleton } from './rigSkin';
import { CANON, resolveSkeleton } from './skeleton';

describe('merged outlines', () => {
  it('one hull and one x-ray mesh over every part, the per-part ones hidden', () => {
    const tm = createTeamMaterials('#3388ff');
    const rig = new SkinnedRig(resolveSkeleton(), {
      outline: tm,
      material: (m) => m,
      renderOrder: 0,
    });
    rig.addProxy(tm.body, [0, 1, 2]);
    rig.addProxy(tm.body, [3, 4]);
    const before = rig.group.children.length;
    rig.mergeOutlines();
    const outlines = rig.group.children.filter((c) => c.name === 'outline') as THREE.SkinnedMesh[];
    expect(rig.group.children.length).toBe(before + 2);
    expect(outlines).toHaveLength(2);
    // the merged geometry holds both parts, bone indices offset into the second part's bones
    const parts = rig.group.children.filter((c) => c.name !== 'outline') as THREE.SkinnedMesh[];
    const v = parts[0].geometry.attributes.position.count;
    const geo = outlines[0].geometry;
    expect(geo.attributes.position.count).toBe(v + parts[3].geometry.attributes.position.count);
    const maxIndex = Math.max(...(geo.attributes.skinIndex.array as Uint16Array));
    expect(maxIndex).toBeGreaterThanOrEqual(CANON.length);
    rig.setOutline(true, true);
    expect(outlines.every((o) => o.visible)).toBe(true);
    expect(parts.filter((p) => p.visible).length).toBe(2); // the two bodies
    outlineFlags.merge = false;
    rig.setOutline(true, true);
    expect(outlines.some((o) => o.visible)).toBe(false);
    expect(parts.filter((p) => p.visible).length).toBe(6);
    outlineFlags.merge = true;
    rig.dispose();
  });

  it('MergedRigSkeleton holds each part’s skin matrices at its bone offset', () => {
    const a = new RigFrameSkeleton([new THREE.Bone()], [new THREE.Matrix4()]);
    const b = new RigFrameSkeleton(
      [new THREE.Bone(), new THREE.Bone()],
      [new THREE.Matrix4(), new THREE.Matrix4()],
    );
    const m = new MergedRigSkeleton([a, b]);
    b.bones[1].matrix.makeTranslation(1, 2, 3);
    b.touch();
    m.update();
    expect(Array.from(m.boneMatrices?.subarray(2 * 16 + 12, 2 * 16 + 15) ?? [])).toEqual([1, 2, 3]);
    const u = m.updates;
    m.update(); // nothing touched: no copy
    expect(m.updates).toBe(u);
  });
});
