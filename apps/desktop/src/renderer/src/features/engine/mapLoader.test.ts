/**
 * Loader parsing tests (happy-dom, no GL): the mock scene and the synthetic stress scene go through the
 * full pipeline with a stub renderer that reports no compressed-texture extensions (→ CPU decode path).
 */
import { createMockMapScene, type MapSceneManifest, MOCK_FLOOR_Z } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { chunkOpenEdges, loadMapSceneGroup, type MapLoadOptions } from './mapLoader';
import { createStressMapScene } from './testing/stressScene';

function stubRenderer(exts: string[] = []): THREE.WebGLRenderer {
  return {
    getContext: () => ({ getExtension: (n: string) => (exts.includes(n) ? {} : null) }),
    capabilities: { getMaxAnisotropy: () => 16 },
  } as unknown as THREE.WebGLRenderer;
}

function source(files: Record<string, Uint8Array>): MapLoadOptions['fetchBytes'] {
  return async (uri) => {
    const f = files[uri];
    if (!f) throw new Error(`404 ${uri}`);
    return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
  };
}

function cameraAt(eye: [number, number, number], target: [number, number, number], world: THREE.Object3D) {
  // replay frame → three via the world root (rotation.x = −π/2)
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 2000);
  const e = new THREE.Vector3(...eye).applyMatrix4(world.matrixWorld);
  const t = new THREE.Vector3(...target).applyMatrix4(world.matrixWorld);
  cam.position.copy(e);
  cam.lookAt(t);
  cam.updateMatrixWorld();
  return cam;
}

function worldRoot(child: THREE.Object3D) {
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  world.add(child);
  world.updateMatrixWorld(true);
  return world;
}

describe('loadMapSceneGroup (mock scene)', () => {
  const mock = createMockMapScene();

  it('loads every placement, material and texture', async () => {
    const h = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
    });
    expect(h.empty).toBe(false);
    expect(h.instanceCount).toBe(mock.manifest.stats.instances);
    expect(h.stats.placements).toBe(mock.manifest.placements.length);
    expect(h.stats.droppedSubmeshes).toBe(0);
    // no s3tc extension on the stub → the BC1 brick texture is decoded on the CPU; rgba8 uploads raw
    expect(h.stats.textures.failed).toBe(0);
    expect(h.stats.textures['cpu-ts'] + h.stats.textures['cpu-wasm']).toBe(1);
    expect(h.stats.textures.raw).toBe(5);
    // merged + instanced draws are far fewer than placements × submeshes
    expect(h.meshCount).toBeLessThan(mock.manifest.placements.length);
    expect(h.stats.mergedChunks).toBeGreaterThan(0);
    // crates (8 instances, 2 LODs) stay instanced
    expect(h.stats.instancedGroups).toBeGreaterThanOrEqual(1);
    // dispose reaches every InstancedMesh (frees its instanceMatrix GPU buffer)
    let instanced = 0;
    let disposed = 0;
    h.root.traverse((o) => {
      if (!(o as THREE.InstancedMesh).isInstancedMesh) return;
      instanced++;
      o.addEventListener('dispose', () => disposed++);
    });
    h.dispose();
    expect(disposed).toBe(instanced);
    expect(h.root.children.length).toBe(0);
  });

  it('maps alpha modes, double-sided and hints to materials', async () => {
    const h = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb']),
      fetchBytes: source(mock.files),
    });
    expect(h.stats.textures.gpu).toBe(1); // BC1 → CompressedTexture
    const mats = new Map<string, THREE.MeshStandardMaterial>();
    h.root.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
      if (m?.name) mats.set(m.name, m);
    });
    const fence = [...mats.values()].find((m) => m.name.includes('fence'));
    const glass = [...mats.values()].find((m) => m.name.includes('glass'));
    const brick = [...mats.values()].find(
      (m) => (m.map as THREE.CompressedTexture | null)?.isCompressedTexture,
    );
    expect(fence?.alphaTest).toBeCloseTo(0.5);
    expect(fence?.side).toBe(THREE.DoubleSide);
    expect(fence?.transparent).toBe(false);
    expect(glass?.transparent).toBe(true);
    expect(glass?.depthWrite).toBe(false);
    expect(glass?.opacity).toBeCloseTo(0.3);
    expect(brick?.map?.colorSpace).toBe(THREE.SRGBColorSpace);
    expect(brick?.map?.flipY).toBe(false);
    expect((brick?.map as THREE.CompressedTexture | undefined)?.format).toBe(THREE.RGBA_S3TC_DXT1_Format);
    // blend never casts shadows; breakables tracked for toggling
    h.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && (m.material as THREE.Material).transparent) expect(m.castShadow).toBe(false);
    });
    expect(h.breakables.length).toBe(mock.manifest.placements.filter((p) => p.kind === 'breakable').length);
    h.dispose();
  });

  it('raycasts hit the building floors from above and the wall from inside', async () => {
    const h = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
    });
    while (!h.raycaster.prebuild(50));
    const down = h.raycaster.raycast([-5, -5, 30], [0, 0, -1], 100);
    expect(down?.point[2]).toBeCloseTo(MOCK_FLOOR_Z.R, 3);
    const inside = h.raycaster.raycast([-5, -5, MOCK_FLOOR_Z['1F'] + 1.5], [0, 0, -1], 100);
    expect(inside?.point[2]).toBeCloseTo(MOCK_FLOOR_Z['1F'], 3);
    // through the root's three.js raycast override (what ctx.raycast uses)
    const world = worldRoot(h.root);
    const rc = new THREE.Raycaster(
      new THREE.Vector3(-5, -5, 30).applyMatrix4(world.matrixWorld),
      new THREE.Vector3(0, 0, -1).transformDirection(world.matrixWorld),
    );
    const hits = rc.intersectObject(world, true);
    expect(hits.length).toBe(1);
    expect(hits[0].distance).toBeCloseTo(30 - MOCK_FLOOR_Z.R, 3);
    // hidden breakables stop blocking rays
    const b = mock.manifest.breakables?.[0].intact[0] as number; // the 1F soft wall
    const bp = mock.manifest.placements[b];
    const mid: [number, number, number] = [
      (bp.bounds.min[0] + bp.bounds.max[0]) / 2,
      (bp.bounds.min[1] + bp.bounds.max[1]) / 2,
      (bp.bounds.min[2] + bp.bounds.max[2]) / 2,
    ];
    const from: [number, number, number] = [mid[0] - 3, mid[1], mid[2]];
    expect(h.raycaster.raycast(from, [1, 0, 0], 10)?.distance).toBeLessThan(3.1);
    h.raycaster.disabled.add(b);
    const after = h.raycaster.raycast(from, [1, 0, 0], 10);
    expect(after === null || after.distance > 3.1).toBe(true);
    h.dispose();
  });

  it('culls by frustum / distance / clip height and switches crate LODs by distance', async () => {
    const h = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
    });
    const world = worldRoot(h.root);
    const view = (eye: [number, number, number], target: [number, number, number], extra = {}) => {
      h.culler.update({
        camera: cameraAt(eye, target, world),
        root: h.root,
        clipZ: Number.POSITIVE_INFINITY,
        maxDrawDistance: 600,
        lodBias: 1,
        showBreakables: true,
        ...extra,
      });
      return { ...h.culler.stats, lodCounts: [...h.culler.stats.lodCounts] };
    };
    const near = view([-12, 2, 1.6], [-12, 8, 0.5]);
    expect(near.lodCounts[0]).toBeGreaterThan(0);
    const far = view([-12, 200, 30], [-12, 8, 0.5]);
    expect(far.lodCounts[1] ?? 0).toBeGreaterThan(0);
    expect(far.lodCounts[0] ?? 0).toBe(0);
    const away = view([-12, 2, 1.6], [-12, -40, 1.6]);
    expect(away.visibleInstances).toBeLessThan(near.visibleInstances + far.visibleInstances);
    // floor clip below the 1F: crates on 2F/1F hidden, basement ones kept
    const clipped = view([0, 0, 60], [0, 0, 0], { clipZ: MOCK_FLOOR_Z['1F'] - 0.5 });
    const unclipped = view([0, 0, 60], [0, 0, 0]);
    expect(clipped.visibleInstances).toBeLessThan(unclipped.visibleInstances);
    expect(clipped.visibleChunks).toBeLessThan(unclipped.visibleChunks);
    // unchanged view → no work
    const n = h.culler.stats.updates;
    view([0, 0, 60], [0, 0, 0]);
    expect(h.culler.stats.updates).toBe(n);
    // shadow refresh: everything visible
    const all = view([0, 0, 60], [0, 0, 0], { all: true });
    expect(all.visibleInstances).toBe(8);
    h.dispose();
  });

  it('drops bad submeshes and empty scenes without throwing', async () => {
    const m: MapSceneManifest = structuredClone(mock.manifest);
    m.meshes[0].lods[0].submeshes.push({ start: 30, count: 999, slot: 0 });
    const h = await loadMapSceneGroup(m, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
    });
    expect(h.stats.droppedSubmeshes).toBe(1);
    h.dispose();
    const empty = await loadMapSceneGroup(
      { ...mock.manifest, placements: [] },
      { baseUrl: 'mem://', renderer: stubRenderer(), fetchBytes: source(mock.files) },
    );
    expect(empty.empty).toBe(true);
    empty.dispose();
  });

  it('aborts cleanly', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      loadMapSceneGroup(mock.manifest, {
        baseUrl: 'mem://',
        renderer: stubRenderer(),
        fetchBytes: source(mock.files),
        signal: ac.signal,
      }),
    ).rejects.toThrow();
  });
});

describe('stress scene', () => {
  it('builds a Clubhouse-shaped scene and batches it into a bounded number of draws', async () => {
    const s = createStressMapScene({ instances: 3000, meshes: 600, materials: 80, textureSize: 32 });
    expect(s.manifest.stats.instances).toBeGreaterThanOrEqual(3000);
    const h = await loadMapSceneGroup(s.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb']),
      fetchBytes: source(s.files),
      forceCpuTextures: false,
    });
    expect(h.instanceCount).toBe(s.manifest.stats.instances);
    expect(h.stats.instancedTris).toBe(s.manifest.stats.triangles);
    expect(h.stats.textures.failed).toBe(0);
    // BC5/BC4/BC7 lack extensions on this stub → CPU; BC1/BC3 on "GPU"
    expect(h.stats.textures.gpu).toBeGreaterThan(0);
    expect(h.stats.textures['cpu-ts'] + h.stats.textures['cpu-wasm']).toBeGreaterThan(0);
    expect(h.meshCount).toBeLessThan(2500);
    // manifest cells when they fit the merged-draw budget, else the adaptive grid (or per-material + split)
    expect(['manifest', 'grid', 'mixed']).toContain(h.stats.chunking.mode);
    expect(h.stats.chunking.draws).toBeLessThanOrEqual(700);
    h.dispose();
  });
});

describe('chunkOpenEdges', () => {
  const item = (mesh: number, tris: number) =>
    ({ p: { mesh: { id: mesh } }, sub: { count: tris * 3 } }) as unknown as Parameters<
      typeof chunkOpenEdges
    >[0][number];
  const meshes = [{ openEdges: 0.4 }, { openEdges: 0 }, {}] as unknown as Parameters<
    typeof chunkOpenEdges
  >[1];

  it('weights parts by triangles; unknown when any part predates the field', () => {
    expect(chunkOpenEdges([item(0, 300), item(1, 100)], meshes)).toBeCloseTo(0.3, 6);
    expect(chunkOpenEdges([item(0, 10), item(2, 10)], meshes)).toBeUndefined();
    expect(chunkOpenEdges([], meshes)).toBeUndefined();
  });
});
