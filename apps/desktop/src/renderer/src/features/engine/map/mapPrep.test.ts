/**
 * Unit 98: the map worker path against the main-thread path. The worker job (mapPrep.ts `runMapPrep`) runs in
 * process here, with its request and every message passed through `structuredClone` with the same transfer
 * lists the worker uses, so what the loader receives is what it would get from the real worker. Both paths must
 * produce the same scene (objects in the same order with the same geometry, materials and draw settings, the
 * same culling / destruction data), the same BVHs and the same raycast hits; the loading progress must only
 * grow.
 */
import { createMockMapScene, type MapSceneManifest } from '@r6/shared';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { describe, expect, it, vi } from 'vitest';
import { addStressBreakables } from '../../destruction/testing/stressBreakables';
import { MAP_PHASES, phaseFraction } from '../../loading/stages';
import { loadMapSceneGroup, type MapLoadOptions, type MapSceneHandle } from '../mapLoader';
import { createStressMapScene } from '../testing/stressScene';
import { mapDigest } from './mapDigest';
import {
  fetchStreamed,
  type MapPrepMessage,
  type MapPrepRequest,
  manifestFingerprint,
  runMapPrep,
  transferables,
} from './mapPrep';
import { type WorkerPrepResult, WorkerPrepUnavailable } from './mapPrepClient';

/** Test switch: the in-process worker fails right after its first BVH progress message. */
let failAtRaycast = false;

/** In-process stand-in for the worker (structured clones with the worker's transfer lists). */
async function runInProcess(
  req: Omit<MapPrepRequest, 'id'>,
  opts: { onProgress?(phase: 'buffers' | 'merge' | 'raycast', done: number, total: number): void } = {},
): Promise<WorkerPrepResult> {
  const sent = structuredClone({ ...req, id: 7 }, { transfer: [...new Set(req.bufferData ?? [])] });
  let geometry: { geometry: WorkerPrepResult['geometry']; buffers: ArrayBuffer[] } | null = null;
  let result: WorkerPrepResult | null = null;
  const fail = failAtRaycast;
  if (fail) await new Promise((r) => setTimeout(r, 30)); // the textures finish first: the build share reports
  await runMapPrep(sent as MapPrepRequest, (m: MapPrepMessage, transfer) => {
    const c = structuredClone(m, { transfer });
    if ('progress' in c) {
      opts.onProgress?.(c.progress.phase, c.progress.done, c.progress.total);
      if (fail && c.progress.phase === 'raycast') throw new Error('worker died');
    } else if ('geometry' in c) geometry = { geometry: c.geometry, buffers: c.buffers };
    else if ('raycast' in c && geometry) result = { ...geometry, ...c.raycast };
  }).catch((e) => {
    throw new WorkerPrepUnavailable(String(e));
  });
  if (!result) throw new Error('no result');
  return result;
}

vi.mock('./mapPrepClient', async (orig) => {
  const actual = await orig<typeof import('./mapPrepClient')>();
  return { ...actual, mapWorkerAvailable: () => true, prepareInWorker: runInProcess };
});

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

/** The spec 90 digest (map/mapDigest.ts) of a loaded scene, without its timing. */
function digest(h: MapSceneHandle) {
  const { ms: _ms, ...d } = mapDigest(h.root, h.raycaster, {
    min: h.coreBounds.min.toArray(),
    max: h.coreBounds.max.toArray(),
  });
  return d;
}

/** FNV-1a over a typed array's bytes (+ its type and length). */
function hash(a: ArrayBufferView | null | undefined): string {
  if (!a) return 'null';
  const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193) >>> 0;
  return `${a.constructor.name}:${a.byteLength}:${h.toString(16)}`;
}

function geomKey(g: THREE.BufferGeometry) {
  const attrs = Object.fromEntries(
    Object.entries(g.attributes).map(([k, a]) => {
      const ba = a as THREE.BufferAttribute;
      return [
        k,
        { itemSize: ba.itemSize, normalized: ba.normalized, array: hash(ba.array as ArrayBufferView) },
      ];
    }),
  );
  return {
    attrs,
    index: hash(g.index?.array as ArrayBufferView | undefined),
    drawRange: { ...g.drawRange },
    sphere: g.boundingSphere ? [...g.boundingSphere.center.toArray(), g.boundingSphere.radius] : null,
    box: g.boundingBox ? [...g.boundingBox.min.toArray(), ...g.boundingBox.max.toArray()] : null,
  };
}

function matKey(m: THREE.Material | THREE.Material[]) {
  const one = (x: THREE.Material) => {
    const s = x as THREE.MeshStandardMaterial;
    return {
      type: x.type,
      name: x.name,
      side: x.side,
      transparent: x.transparent,
      alphaTest: x.alphaTest,
      depthWrite: x.depthWrite,
      map: s.map?.userData.mapTextureId ?? null,
      normalMap: s.normalMap?.userData.mapTextureId ?? null,
    };
  };
  return Array.isArray(m) ? m.map(one) : one(m);
}

/** Everything the scene draws and the runtime reads, without GL ids, uuids or timings. */
function snapshot(h: MapSceneHandle) {
  const objects: unknown[] = [];
  h.root.traverse((o) => {
    const m = o as THREE.Mesh & THREE.InstancedMesh;
    const userData = { ...o.userData };
    delete userData.breakables;
    delete userData.stats;
    // unit 105: the chunk pre-pass batches hold three objects (random uuids); compare their stats instead
    if (userData.r6DepthBatches)
      userData.r6DepthBatches = { ...(userData.r6DepthBatches as { stats: object }).stats };
    objects.push({
      name: o.name,
      type: o.type,
      parent: o.parent?.name,
      visible: o.visible,
      renderOrder: o.renderOrder,
      castShadow: o.castShadow,
      receiveShadow: o.receiveShadow,
      frustumCulled: o.frustumCulled,
      matrix: o.matrix.toArray(),
      userData,
      ...(m.isMesh ? { material: matKey(m.material), geometry: geomKey(m.geometry) } : {}),
      ...(m.isInstancedMesh
        ? {
            count: m.count,
            sphere: m.boundingSphere ? [...m.boundingSphere.center.toArray(), m.boundingSphere.radius] : null,
            box: m.boundingBox ? [...m.boundingBox.min.toArray(), ...m.boundingBox.max.toArray()] : null,
            instanceMatrix: hash(m.instanceMatrix.array),
          }
        : {}),
    });
  });
  const culler = h.culler as unknown as {
    cells: unknown[];
    groups: {
      matrices: Float32Array;
      spheres: Float32Array;
      minZ: Float32Array;
      lodR?: Float32Array;
      elems?: Int32Array;
      lods: { maxDistance: number; game?: number; tris?: number; meshes: THREE.Object3D[] }[];
    }[];
    chunks: { mesh: THREE.Mesh; lod?: { data: unknown; len: number }; cell: number; sphere: number[] }[];
  };
  const { loadMs: _l, phases: _p, ...stats } = h.stats;
  const d = h.destruction;
  return {
    objects,
    stats,
    coreBounds: [...h.coreBounds.min.toArray(), ...h.coreBounds.max.toArray()],
    breakables: h.breakables,
    cells: culler.cells,
    groups: culler.groups.map((g) => ({
      ...g,
      matrices: hash(g.matrices),
      spheres: hash(g.spheres),
      minZ: hash(g.minZ),
      lodR: hash(g.lodR),
      elems: hash(g.elems),
      elemVisible: undefined,
      lods: g.lods.map((l) => ({
        maxDistance: l.maxDistance,
        game: l.game,
        tris: l.tris,
        n: l.meshes.length,
      })),
    })),
    chunks: culler.chunks.map((c) => ({
      name: c.mesh.name,
      cell: c.cell,
      sphere: c.sphere,
      lod: c.lod ? { len: c.lod.len, data: c.lod.data } : null,
    })),
    destruction: {
      index: d.index,
      elemBox: hash(d.elemBox),
      visible: hash(d.visible),
      instanced: hash(d.instanced),
      chunks: d.chunks.map((c) => ({
        name: c.rt.mesh.name,
        elems: c.elems,
        pieces: c.pieces,
        procedural: c.procedural,
      })),
    },
  };
}

/** Every BLAS as (mesh → serialized roots + index hashes), building the lazy ones first. */
function blasKeys(h: MapSceneHandle): Map<number, string> {
  while (!h.raycaster.prebuild(50));
  const rc = h.raycaster as unknown as {
    blas: Map<number, MeshBVH | null>;
    built: Map<number, { roots: ArrayBuffer[]; index: Uint32Array; position: Float32Array }>;
  };
  const out = new Map<number, string>();
  for (const [mesh, b] of rc.built)
    out.set(
      mesh,
      [...b.roots.map((r) => hash(new Uint8Array(r))), hash(b.index), hash(b.position)].join('|'),
    );
  for (const [mesh, bvh] of rc.blas) {
    if (!bvh) continue;
    const s = MeshBVH.serialize(bvh);
    const pos = bvh.geometry.getAttribute('position').array as Float32Array;
    out.set(mesh, [...s.roots.map((r) => hash(new Uint8Array(r))), hash(s.index), hash(pos)].join('|'));
  }
  return out;
}

function rays(h: MapSceneHandle, seed: number, n: number, bounds: THREE.Box3) {
  let s = seed;
  const rnd = () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    return s / 4294967296;
  };
  const size = bounds.getSize(new THREE.Vector3());
  const out: unknown[] = [];
  for (let k = 0; k < n; k++) {
    const o: [number, number, number] = [
      bounds.min.x + rnd() * size.x,
      bounds.min.y + rnd() * size.y,
      bounds.min.z + rnd() * size.z,
    ];
    const d: [number, number, number] = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
    const hit = h.raycaster.raycast(o, d, 200);
    out.push(hit ? [hit.distance, ...hit.point, hit.placement, hit.mesh] : null);
  }
  return out;
}

async function loadBoth(
  manifest: MapSceneManifest,
  files: Record<string, Uint8Array>,
  exts: string[] = [],
): Promise<{ main: MapSceneHandle; worker: MapSceneHandle; progress: Record<string, unknown[][]> }> {
  const progress: Record<string, unknown[][]> = { main: [], worker: [] };
  const opts = (k: 'main' | 'worker'): MapLoadOptions => ({
    baseUrl: 'mem://',
    renderer: stubRenderer(exts),
    fetchBytes: source(files),
    worker: k === 'worker',
    onProgress: (p) => progress[k].push([p.phase, p.done, p.total, p.detail]),
  });
  const main = await loadMapSceneGroup(manifest, opts('main'));
  const worker = await loadMapSceneGroup(manifest, opts('worker'));
  return { main, worker, progress };
}

/** Stage fraction of the map stage (stages.ts) over a progress log: must never fall. */
function expectMonotonic(log: unknown[][]) {
  let prev = -1;
  for (const [phase, done, total] of log) {
    const f = phaseFraction(MAP_PHASES, phase as string, done as number, total as number) ?? -1;
    expect(f).toBeGreaterThanOrEqual(prev);
    prev = f;
  }
  expect(log[0]?.[0]).toBe('textures');
  expect(log[0]?.[1]).toBe(0);
  const last = log[log.length - 1];
  expect(last[0]).toBe('merge');
  expect(last[1]).toBe(last[2]);
}

describe('map worker path ≡ main-thread path', () => {
  it('mock scene: same objects, culling and destruction data, BVHs and raycast hits', async () => {
    const mock = createMockMapScene();
    const { main, worker, progress } = await loadBoth(mock.manifest, mock.files);
    expect(worker.stats.phases.worker).toBeGreaterThanOrEqual(0);
    expect(worker.stats.phases.workerFallback).toBeUndefined();
    expect(main.stats.phases.worker).toBeUndefined();
    const snap = snapshot(main);
    expect(snap.objects.length).toBeGreaterThan(10);
    expect(snapshot(worker)).toEqual(snap);
    // the snapshot is sensitive: another merge budget gives another scene
    const other = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
      worker: true,
      mergedDrawBudget: 1,
    });
    expect(snapshot(other)).not.toEqual(snap);
    const otherDigest = digest(other);
    other.dispose();
    // BVHs: built ahead by the worker, complete before the scene is returned
    expect(worker.raycaster.ready).toBe(true);
    expect(main.raycaster.ready).toBe(false);
    const wb = blasKeys(worker);
    expect(wb).toEqual(blasKeys(main));
    expect(wb.size).toBeGreaterThan(0);
    expect(worker.raycaster.builtTris).toBe(main.raycaster.builtTris);
    expect(rays(worker, 3, 400, worker.coreBounds)).toEqual(rays(main, 3, 400, main.coreBounds));
    expectMonotonic(progress.main);
    expectMonotonic(progress.worker);
    // the spec 90 digest agrees, and tells the other merge budget apart
    const d = digest(main);
    expect(digest(worker)).toEqual(d);
    expect(otherDigest.objects).not.toBe(d.objects);
    // …and one changed vertex
    let pos: THREE.BufferAttribute | undefined;
    worker.root.traverse((o) => {
      pos ??= (o as THREE.Mesh).geometry?.attributes.position as THREE.BufferAttribute | undefined;
    });
    expect(pos).toBeDefined();
    if (pos) (pos.array as Float32Array)[0] += 1;
    expect(digest(worker).geometry).not.toBe(d.geometry);
    main.dispose();
    worker.dispose();
  });

  it('stress scene with breakables (merged, instanced, piece chunks, per-item LODs)', async () => {
    const s = createStressMapScene({ instances: 3000, meshes: 400, materials: 40, textureSize: 32 });
    addStressBreakables(s, { objects: 200, pieces: 11 });
    const exts = ['WEBGL_compressed_texture_s3tc', 'WEBGL_compressed_texture_s3tc_srgb'];
    const { main, worker, progress } = await loadBoth(s.manifest, s.files, exts);
    expect(main.stats.breakables.pieceChunks).toBeGreaterThan(0);
    expect(main.stats.instancedGroups).toBeGreaterThan(0);
    expect(main.stats.mergedChunks).toBeGreaterThan(0);
    expect(snapshot(worker)).toEqual(snapshot(main));
    expect(blasKeys(worker)).toEqual(blasKeys(main));
    expect(rays(worker, 11, 600, worker.coreBounds)).toEqual(rays(main, 11, 600, main.coreBounds));
    expectMonotonic(progress.main);
    expectMonotonic(progress.worker);
    expect(digest(worker)).toEqual(digest(main));
    main.dispose();
    worker.dispose();
  });

  it('a worker failing mid-build falls back to the main thread; the bar never goes back', async () => {
    const mock = createMockMapScene();
    const main = await loadMapSceneGroup(mock.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: source(mock.files),
      worker: false,
    });
    const log: unknown[][] = [];
    failAtRaycast = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // a clock 60 ms ahead at every read: no progress event falls under the loader's 50 ms throttle
    let clock = performance.now();
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 60));
    try {
      const h = await loadMapSceneGroup(mock.manifest, {
        baseUrl: 'mem://',
        renderer: stubRenderer(),
        fetchBytes: source(mock.files),
        worker: true,
        onProgress: (p) => log.push([p.phase, p.done, p.total, p.detail]),
      });
      expect(h.stats.phases.workerFallback).toBe(1);
      expect(warn).toHaveBeenCalled();
      // the worker had reached its BVHs (past the merge) before it failed, and the main thread merged again
      expect(log.some((e) => e[3] === 'Building collision')).toBe(true);
      expectMonotonic(log);
      expect(snapshot(h)).toEqual(snapshot(main));
      h.dispose();
    } finally {
      failAtRaycast = false;
      now.mockRestore();
      warn.mockRestore();
      main.dispose();
    }
  });

  it('fetches the manifest and the buffers itself (URL route), streamed with byte progress', async () => {
    const mock = createMockMapScene();
    const base = 'r6asset://cache/mapscene/x/';
    const body = JSON.stringify(mock.manifest);
    const fetchMock = vi.fn(async (url: string) => {
      const rel = url.slice(base.length);
      if (rel === 'manifest.json') return fakeResponse(new TextEncoder().encode(body), 3);
      const f = mock.files[rel];
      return f ? fakeResponse(f, 3) : fakeResponse(new Uint8Array(0), 1, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const log: unknown[][] = [];
      const r = await runInProcess(
        {
          manifestUrl: `${base}manifest.json`,
          fingerprint: manifestFingerprint(mock.manifest),
          baseUrl: base,
          buffers: mock.manifest.buffers,
          input: {
            canon: new Map(mock.manifest.materials.map((m) => [m.id, m.id])),
            blend: new Set(),
            glass: new Set(),
            chunkItemLods: true,
          },
        },
        { onProgress: (...a) => log.push(a) },
      );
      expect(r.geometry.instanceCount).toBe(mock.manifest.stats.instances);
      expect(r.blas?.length).toBeGreaterThan(0);
      const bufLog = log.filter((x) => x[0] === 'buffers');
      expect(bufLog.length).toBeGreaterThan(0);
      const total = mock.manifest.buffers.reduce((a, b) => a + b.byteLength, 0);
      expect(bufLog[bufLog.length - 1]).toEqual(['buffers', total, total]);
      // a manifest that changed since the main thread read it: the main thread takes over
      await expect(
        runInProcess({
          manifestUrl: `${base}manifest.json`,
          fingerprint: 'stale',
          baseUrl: base,
          buffers: mock.manifest.buffers,
          input: { canon: new Map(), blend: new Set(), glass: new Set(), chunkItemLods: true },
        }),
      ).rejects.toThrow(/manifest changed/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

function fakeResponse(bytes: Uint8Array, chunks: number, status = 200, length = bytes.byteLength) {
  return {
    ok: status === 200,
    status,
    headers: { get: (k: string) => (k.toLowerCase() === 'content-length' ? String(length) : null) },
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    arrayBuffer: async () => bytes.slice().buffer,
    body: {
      getReader() {
        const size = Math.ceil(bytes.byteLength / chunks) || 1;
        let at = 0;
        return {
          read: async () => {
            if (at >= bytes.byteLength) return { done: true, value: undefined };
            const value = bytes.slice(at, at + size);
            at += size;
            return { done: false, value };
          },
        };
      },
    },
  } as unknown as Response;
}

describe('fetchStreamed', () => {
  it('assembles the chunks and reports every byte, whatever the announced length', async () => {
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i & 255);
    try {
      for (const length of [1000, 600, 0]) {
        vi.stubGlobal('fetch', async () => fakeResponse(bytes, 7, 200, length));
        let got = 0;
        const out = await fetchStreamed('x', 1000, (n) => {
          got += n;
        });
        expect(new Uint8Array(out)).toEqual(bytes);
        expect(got).toBe(1000);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('BLASes and transfer lists', () => {
  it('every BLAS travels with its own arrays, and transfer lists hold every buffer once', async () => {
    const mock = createMockMapScene();
    const files = mock.files;
    const r = await runInProcess({
      manifest: mock.manifest,
      baseUrl: 'mem://',
      buffers: mock.manifest.buffers,
      bufferData: await Promise.all(
        mock.manifest.buffers.map((b) => (source(files) as NonNullable<MapLoadOptions['fetchBytes']>)(b.uri)),
      ),
      input: {
        canon: new Map(mock.manifest.materials.map((m) => [m.id, m.id])),
        blend: new Set(),
        glass: new Set(),
        chunkItemLods: true,
      },
    });
    const list = r.blas ?? [];
    expect(list.length).toBeGreaterThan(0);
    const owners = new Set<ArrayBuffer>();
    for (const b of list) {
      expect(b.index.length % 3).toBe(0);
      expect(b.index.length / 3).toBe(b.tris);
      expect(b.roots.length).toBeGreaterThan(0);
      expect(b.position.length % 3).toBe(0);
      // not views into the geometry buffers (those leave with the first message)
      for (const a of [b.position, b.index]) {
        expect(a.byteLength).toBe(a.buffer.byteLength);
        expect(owners.has(a.buffer as ArrayBuffer)).toBe(false);
        owners.add(a.buffer as ArrayBuffer);
      }
    }
    const a = new Float32Array(8);
    const v = new Uint8Array(a.buffer, 4, 4);
    expect(transferables({ a, v, m: new Map([[1, a]]), l: [v] })).toEqual([a.buffer]);
  });
});
