import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { LoadedPart, SkinnedSource } from './assets';
import { outlineFlags, SkinnedRig } from './character';
import { CHARACTER_HEIGHT, CharacterLodPicker, charLodFlags, charLodQuality, lodForHeight } from './lod';
import { createTeamMaterials } from './materials';
import { resetCharCpuFlags, setCharCpuFlags } from './poseSkip';
import { resolveSkeleton } from './skeleton';

/** A skinned source of `tris` triangles on joints Hips / Spine with a named material. */
function source(
  tris: number,
  node: string,
  material: string,
  lod?: { level: number; node: string },
  spineZ = 1.2,
): SkinnedSource {
  const n = tris * 3;
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.BufferAttribute(
      new Float32Array(n * 3).map((_, i) => i * 0.01),
      3,
    ),
  );
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(n * 3).fill(1), 3));
  g.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint16Array(n * 4).fill(1), 4));
  g.setAttribute('skinWeight', new THREE.BufferAttribute(new Float32Array(n * 4).fill(0.25), 4));
  g.setIndex(Array.from({ length: n }, (_, i) => i));
  const m = new THREE.MeshStandardMaterial();
  m.name = material;
  return {
    geometry: g,
    material: m,
    jointNames: ['Hips', 'Spine'],
    boneInverses: [new THREE.Matrix4(), new THREE.Matrix4().makeTranslation(0, 0, -spineZ)],
    node,
    lod,
  };
}

function part(): LoadedPart {
  return {
    skinned: [
      source(8, 'body_0', 'skin'),
      source(4, 'body_0', 'gear'),
      // another binding: its own skeleton also with `charSkinShare` (unit 120)
      source(2, 'body_1', 'strap', undefined, 1.25),
    ],
    rigid: [],
    lods: {
      rigid: [],
      skinned: [
        source(4, 'body_0_lod1', 'skin', { level: 1, node: 'body_0' }),
        source(2, 'body_0_lod1', 'gear', { level: 1, node: 'body_0' }),
        source(1, 'body_0_lod2', 'skin', { level: 2, node: 'body_0' }),
        // a material the part does not have: skipped
        source(1, 'body_0_lod2', 'nope', { level: 2, node: 'body_0' }),
      ],
    },
  };
}

const tris = (m: THREE.Mesh) => (m.geometry.index?.count ?? 0) / 3;

afterEach(() => resetCharCpuFlags());

describe('character LODs', () => {
  it.each([true, false])(
    'draws the level asked for on the LOD0 skeletons, with the outline following (skin share %s)',
    (share) => {
      setCharCpuFlags({ charSkinShare: share });
      const tm = createTeamMaterials('#3388ff');
      const rig = new SkinnedRig(resolveSkeleton(), {
        outline: tm,
        material: (m) => m.clone(),
        renderOrder: 0,
      });
      rig.addPart(part(), 0);
      rig.mergeOutlines();
      rig.setOutline(true, true);
      const meshes = rig.group.children as THREE.SkinnedMesh[];
      const bodies = () =>
        meshes.filter(
          (m) => m.visible && m.name !== 'outline' && m.material !== tm.hull && m.material !== tm.xray,
        );
      const outline = meshes.find((m) => m.name === 'outline') as THREE.SkinnedMesh;
      const lod0 = bodies();
      expect(rig.lodLevels).toBe(2);
      expect(lod0.map(tris)).toEqual([8, 4, 2]);
      expect(outline.geometry.index?.count).toBe((8 + 4 + 2) * 3);

      rig.setLod(1);
      expect(rig.lod).toBe(1);
      const l1 = bodies();
      // body_0 at LOD1 (both primitives), body_1 has no LODs: its LOD0
      expect(l1.map(tris).sort()).toEqual([2, 2, 4]);
      const skin1 = l1.find((m) => tris(m) === 4) as THREE.SkinnedMesh;
      const skin0 = lod0[0];
      expect(skin1.skeleton).toBe(skin0.skeleton);
      expect(skin1.material).toBe(skin0.material);
      expect(skin1.castShadow).toBe(skin0.castShadow);
      expect(outline.geometry.index?.count).toBe((4 + 2 + 2) * 3);
      // bone indices of body_1 stay offset past body_0's bones (2 joints; once with the primitives sharing a
      // skeleton, unit 120, else once per primitive)
      const si = outline.geometry.attributes.skinIndex.array as Uint16Array;
      expect(si[si.length - 1]).toBe(1 + (share ? 2 : 4));

      rig.setLod(9); // clamped to 2; the stray material is skipped
      expect(rig.lod).toBe(2);
      expect(bodies().map(tris).sort()).toEqual([1, 2]);
      expect(outline.geometry.index?.count).toBe((1 + 2) * 3);

      // per-part outlines cannot follow a level: LOD0
      outlineFlags.merge = false;
      rig.setLod(2);
      expect(rig.lod).toBe(0);
      expect(bodies().length).toBe(3);
      outlineFlags.merge = true;
      rig.setLod(0);
      expect(bodies().map(tris)).toEqual([8, 4, 2]);
      rig.dispose();
    },
  );

  it('picks the level from the projected height', () => {
    expect(lodForHeight(1000, [480, 320, 200, 120, 64])).toBe(0);
    expect(lodForHeight(300, [480, 320, 200, 120, 64])).toBe(2);
    expect(lodForHeight(10, [480, 320, 200, 120, 64])).toBe(5);
    const cam = new THREE.PerspectiveCamera(90, 16 / 9, 0.1, 1000);
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -1);
    cam.updateMatrixWorld();
    const world = new THREE.Group();
    world.rotation.x = -Math.PI / 2; // replay Z up → three Y up (feet at replay z, depth along three −Z)
    world.updateMatrixWorld();
    const pick = new CharacterLodPicker();
    pick.begin(cam, world, 900);
    // replay (0, 10, -0.9): three (0, -0.9, -10) → hips at the camera height, 10 m ahead
    const h = pick.height([0, 10, -0.9]);
    expect(h).toBeCloseTo((CHARACTER_HEIGHT / 10) * 450, 3); // fov 90: tan 45° = 1
    // behind the camera: by distance
    expect(pick.height([0, -10, -0.9])).toBeCloseTo(h, 3);
    charLodFlags.on = false;
    expect(pick.level([0, 10, -0.9])).toBe(0);
    charLodFlags.on = true;
    expect(pick.level([0, 10, -0.9])).toBe(lodForHeight(h));
    // unit 107: the Low preset's scale picks lower levels sooner
    charLodQuality.scale = 0.6;
    try {
      expect(pick.level([0, 10, -0.9])).toBe(lodForHeight(h * 0.6));
      expect(pick.level([0, 10, -0.9])).toBeGreaterThan(lodForHeight(h));
    } finally {
      charLodQuality.scale = 1;
    }
  });
});
