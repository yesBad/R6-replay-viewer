import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { SkinnedRig } from './character';
import { createTeamMaterials } from './materials';
import {
  outlineShareFlags,
  outlineShareStats,
  releaseOutlines,
  resetOutlineShareStats,
} from './outlineShare';
import { resolveSkeleton } from './skeleton';

const tm = createTeamMaterials('#3388ff');

function rig(shareKey?: object, prepare?: (rig: SkinnedRig) => void): SkinnedRig {
  const r = new SkinnedRig(resolveSkeleton(), { outline: tm, material: (m) => m, renderOrder: 0, shareKey });
  r.addProxy(tm.body, [0, 1, 2]);
  r.addProxy(tm.body, [3, 4]);
  prepare?.(r);
  r.mergeOutlines();
  return r;
}

function outline(r: SkinnedRig): THREE.BufferGeometry {
  const m = r.group.children.find((c) => c.name === 'outline') as THREE.SkinnedMesh;
  return m.geometry;
}

function arrays(g: THREE.BufferGeometry) {
  const a = g.attributes;
  return {
    position: Array.from(a.position.array),
    normal: Array.from(a.normal.array),
    skinIndex: Array.from(a.skinIndex.array),
    skinWeight: Array.from(a.skinWeight.array),
    index: Array.from(g.index?.array ?? []),
  };
}

afterEach(() => {
  outlineShareFlags.on = true;
  resetOutlineShareStats();
});

describe('shared outline geometry (unit 111)', () => {
  it('one geometry per model: the second rig of the same model reuses it, the same values as its own', () => {
    const key = {};
    const a = rig(key);
    const b = rig(key);
    expect(outline(a)).toBe(outline(b));
    expect(outlineShareStats).toMatchObject({ built: 1, shared: 1 });
    const own = rig();
    expect(outline(own)).not.toBe(outline(a));
    expect(arrays(outline(own))).toEqual(arrays(outline(a)));
    a.dispose();
    b.dispose();
    own.dispose();
  });

  it('a rig never disposes the shared geometry; releasing the model does', () => {
    const key = {};
    const a = rig(key);
    const geo = outline(a);
    let disposed = 0;
    geo.addEventListener('dispose', () => disposed++);
    a.dispose();
    expect(disposed).toBe(0);
    const b = rig(key);
    expect(outline(b)).toBe(geo);
    b.dispose();
    releaseOutlines(key);
    expect(disposed).toBe(1);
    // built again after the release
    const c = rig(key);
    expect(outline(c)).not.toBe(geo);
    c.dispose();
    releaseOutlines(key);
  });

  it('sharing off: every rig builds and owns its geometry', () => {
    outlineShareFlags.on = false;
    const key = {};
    const a = rig(key);
    const b = rig(key);
    expect(outline(a)).not.toBe(outline(b));
    let disposed = 0;
    outline(a).addEventListener('dispose', () => disposed++);
    a.dispose();
    expect(disposed).toBe(1);
    b.dispose();
  });

  it('interleaved / normalized attributes merge to the same values as plain arrays (generic path)', () => {
    const plain = rig();
    const odd = rig(undefined, (r) => {
      for (const c of r.group.children) {
        const g = (c as THREE.Mesh).geometry;
        if (!g || g.userData.converted) continue;
        g.userData.converted = true;
        const p = g.attributes.position as THREE.BufferAttribute;
        const inter = new THREE.InterleavedBuffer(new Float32Array(p.array), 3);
        g.setAttribute('position', new THREE.InterleavedBufferAttribute(inter, 3, 0));
        const si = g.attributes.skinIndex as THREE.BufferAttribute;
        g.setAttribute('skinIndex', new THREE.Uint8BufferAttribute(new Uint8Array(si.array), 4));
      }
    });
    expect(arrays(outline(odd))).toEqual(arrays(outline(plain)));
    plain.dispose();
    odd.dispose();
  });
});
