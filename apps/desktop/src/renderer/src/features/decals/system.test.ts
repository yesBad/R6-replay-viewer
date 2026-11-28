/** DecalSystem without GL (happy-dom): in-memory library, stub engine context, plane raycasts. */
import type { DecalLibrary, MiscObject, RoundData, Vec3 } from '@r6/shared';
import { decalLibraryUrl } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { EngineContext } from '../engine/context';
import { DecalSystem } from './system';

const IMPACT = 0x024d7f5f4an.toString();
const BLOOD = 0x03f51ceb4cn.toString();
const NORMAL_ONLY = 0x024d7f5effn.toString();

function rgbaTexture(id: number) {
  const data = new Uint8Array(4 * 4 * 4 + 2 * 2 * 4 + 4).fill(200);
  return {
    meta: {
      id,
      uri: `textures/${id}.bin`,
      format: 'rgba8' as const,
      width: 4,
      height: 4,
      srgb: true,
      role: 'albedo' as const,
      mips: [
        { byteOffset: 0, byteLength: 64, width: 4, height: 4 },
        { byteOffset: 64, byteLength: 16, width: 2, height: 2 },
        { byteOffset: 80, byteLength: 4, width: 1, height: 1 },
      ],
    },
    data,
  };
}

function library(): { lib: DecalLibrary; files: Map<string, ArrayBuffer> } {
  const t0 = rgbaTexture(0);
  const t1 = rgbaTexture(1);
  const lib: DecalLibrary = {
    format: 'r6-decals',
    version: 2,
    builtAt: 'now',
    textureTier: 0,
    defs: [
      { uid: IMPACT, material: 0, size: 0.06, jitter: 0, depth: 0.1, atlas: [2, 2], tinted: false, flags: 0 },
      { uid: BLOOD, material: 1, size: 1, jitter: 0.15, depth: 1, atlas: [2, 2], tinted: true, flags: 0 },
      {
        uid: NORMAL_ONLY,
        material: 2,
        size: 0.06,
        jitter: 0,
        depth: 0.1,
        atlas: [2, 2],
        tinted: false,
        flags: 0,
      },
    ],
    materials: [
      { id: 0, uid: '1', albedo: 0, color: [1, 1, 1, 1], alphaMode: 'blend' },
      { id: 1, uid: '2', albedo: 1, color: [1, 1, 1, 1], alphaMode: 'blend' },
      { id: 2, uid: '3', color: [1, 1, 1, 1], alphaMode: 'blend' },
    ],
    textures: [t0.meta, t1.meta],
    stats: {
      defs: 3,
      textured: 2,
      materials: 3,
      textures: 2,
      textureBytes: 0,
      unresolvedMaterials: 0,
      unresolvedTextures: 0,
      ms: 0,
    },
  };
  const files = new Map<string, ArrayBuffer>();
  files.set(decalLibraryUrl(), new TextEncoder().encode(JSON.stringify(lib)).buffer as ArrayBuffer);
  for (const t of [t0, t1]) files.set(decalLibraryUrl(t.meta.uri), t.data.buffer as ArrayBuffer);
  return { lib, files };
}

const decal = (t: number, pos: Vec3, def: 'impact' | 'blood' | 'normal', target?: string): MiscObject => ({
  kind: def === 'blood' ? 'blood' : 'impact',
  t,
  pos,
  ...(target ? { entityId: target } : {}),
  data: {
    k: def === 'blood' ? 3 : 2,
    type: def === 'blood' ? 'F51CEB4C' : def === 'normal' ? '4D7F5EFF' : '4D7F5F4A',
    nx: 0,
    ny: 0,
    nz: 1,
    size: 0.05,
  },
});

function stubCtx(round: Partial<RoundData>, floor: (x: number, y: number) => number | null = () => 0) {
  const world = new THREE.Group();
  const ctx = {
    world,
    renderer: {
      getContext: () => ({ getExtension: () => null }),
      capabilities: { getMaxAnisotropy: () => 8 },
    },
    settings: { render: { quality: 'high', showBreakables: true } },
    time: 0,
    round: { events: [], misc: [], devices: [], tracks: [], ...round } as unknown as RoundData,
    map: { manifest: { breakables: [{ entityUid: '77' }] }, baseUrl: '', root: new THREE.Group() },
    raycast: (o: Vec3, d: Vec3, far: number) => {
      const h = floor(o[0], o[1]);
      if (h === null || d[2] > -0.99) return null;
      const dist = o[2] - h;
      return dist >= 0 && dist <= far ? { distance: dist, point: [o[0], o[1], h] as Vec3 } : null;
    },
  };
  return ctx as unknown as EngineContext & {
    time: number;
    settings: { render: { showBreakables: boolean } };
  };
}

async function ready(sys: DecalSystem, ctx: { time: number }, t: number) {
  ctx.time = t;
  for (let i = 0; i < 50; i++) {
    sys.update();
    await new Promise((r) => setTimeout(r, 0));
    if (sys.stats().settled) break;
  }
  sys.update();
  return sys.stats();
}

describe('DecalSystem', () => {
  it('draws decals at their time, removes them on seek back, conforms large ones', async () => {
    const { files } = library();
    const ctx = stubCtx({
      misc: [
        decal(1, [0, 0, 0], 'impact'),
        decal(2, [1, 0, 0], 'impact', '77'),
        decal(3, [5, 0, 0], 'blood'),
        decal(4, [9, 0, 0], 'normal'),
        decal(5, [3, 0, 0], 'impact', '404'),
      ],
      events: [{ kind: 'destruction', t: 6, action: 'break', target: '404' } as never],
    });
    const sys = new DecalSystem(ctx, { fetchBytes: async (u) => files.get(u) ?? null });
    sys.onMap();
    await sys.loadLibrary();
    let s = await ready(sys, ctx, 0.5);
    expect(s.library).toBe('loaded');
    expect(s.visible).toBe(0);
    s = await ready(sys, ctx, 3.5);
    expect(s).toMatchObject({
      visible: 3,
      drawn: 3,
      conformed: 1,
      drawnConformed: 1,
      undrawable: 1,
      unknownDefs: 0,
    });
    expect(s.conformRays).toBeGreaterThan(50);
    s = await ready(sys, ctx, 5.5);
    expect(s).toMatchObject({ visible: 5, drawn: 4 });
    s = await ready(sys, ctx, 6.2); // the impact on 404 is gone with its target (break at 6)
    expect(s).toMatchObject({ visible: 4, drawn: 3 });
    s = await ready(sys, ctx, 5.9);
    expect(s).toMatchObject({ visible: 5, drawn: 4 });
    s = await ready(sys, ctx, 1.5); // seek back
    expect(s).toMatchObject({ visible: 1, drawn: 1, drawnConformed: 0 });
    const meshes = sys.group.children.filter(
      (o) => (o as THREE.InstancedMesh).isInstancedMesh,
    ) as THREE.InstancedMesh[];
    expect(meshes.reduce((n, m) => n + m.count, 0)).toBe(1);
    // the instance sits on the floor (lifted) with its normal up
    const m = new THREE.Matrix4();
    const impact = meshes.find((x) => x.count === 1) as THREE.InstancedMesh;
    impact.getMatrixAt(0, m);
    const p = new THREE.Vector3().setFromMatrixPosition(m);
    expect(p.z).toBeGreaterThan(0);
    expect(p.z).toBeLessThan(0.01);
    sys.dispose();
    expect(ctx.world.children).not.toContain(sys.group);
  });

  it('hides decals on breakables when breakables are hidden, and respects the cap', async () => {
    const { files } = library();
    const ctx = stubCtx({
      misc: [
        decal(1, [0, 0, 0], 'impact', '77'),
        ...Array.from({ length: 20 }, (_, i) => decal(2 + i * 0.1, [i, 1, 0], 'impact')),
      ],
    });
    const sys = new DecalSystem(ctx, { fetchBytes: async (u) => files.get(u) ?? null, cap: 8 });
    sys.onMap();
    await sys.loadLibrary();
    let s = await ready(sys, ctx, 1.5);
    expect(s.visible).toBe(1);
    ctx.settings.render.showBreakables = false;
    s = await ready(sys, ctx, 1.5);
    expect(s).toMatchObject({ visible: 0, hiddenBreakable: 1 });
    s = await ready(sys, ctx, 100);
    expect(s.visible).toBe(8);
    sys.dispose();
  });

  it('injects decals for tests and waits for a missing library', async () => {
    const { files } = library();
    let calls = 0;
    const ctx = stubCtx({});
    const sys = new DecalSystem(ctx, {
      fetchBytes: async (u) => {
        calls++;
        return calls > 1 ? (files.get(u) ?? null) : null;
      },
    });
    expect(sys.inject([decal(0, [0, 0, 0], 'impact')])).toBe(1);
    const load = sys.loadLibrary();
    expect(sys.stats().library).not.toBe('loaded');
    await load;
    const s = await ready(sys, ctx, 1);
    expect(s).toMatchObject({ library: 'loaded', visible: 1, drawn: 1 });
    sys.dispose();
  }, 20_000);
});
