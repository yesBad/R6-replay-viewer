import { describe, expect, it } from 'vitest';
import type { Forge } from '../core/forge';
import { decodeMeshPayload, MeshDecodeError } from './decode';
import { floatToHalf, halfToFloat, MESH_OBJECT_KIND, parseMeshHeader } from './format';
import { decodeMesh, decodeMeshSync, readMeshPayload } from './index';
import { meshToObj } from './obj';
import { renderMeshSheet } from './preview';
import { formatSweepStats, spread, sweepMeshes } from './sweep';
import { buildMeshPayload, type SynthMeshSpec, type SynthVertex } from './synthetic';

const quad: SynthVertex[] = [
  { pos: [0, 0, 0], uv0: [0, 0], w: 1 },
  { pos: [1, 0, 0], uv0: [1, 0], w: 1 },
  { pos: [1, 1, 0.5], uv0: [1, 1], w: -1 },
  { pos: [0, 1, 0.5], uv0: [0, 1], w: -1, color: [10, 20, 30, 40] },
];
const tri: SynthVertex[] = [
  { pos: [-1, -1, -1], normal: [0, -1, 0], tangent: [0, 0, 1] },
  { pos: [-0.5, -1, -1], normal: [0, -1, 0], tangent: [0, 0, 1] },
  { pos: [-1, -1, -0.25], normal: [0, -1, 0], tangent: [0, 0, 1] },
];

function staticSpec(version: 0 | 1 | 2): SynthMeshSpec {
  return {
    format: 2,
    version,
    vertices: [...quad, ...tri],
    islandVertexCounts: [4, 3],
    lods: [
      [
        {
          tris: [
            [0, 1, 2],
            [0, 2, 3],
          ],
          slot: 0,
        },
        { tris: [[4, 5, 6]], slot: 3 },
      ],
    ],
  };
}

function fakeForge(entries: Map<bigint, Uint8Array>, kind = MESH_OBJECT_KIND): Forge {
  const read = (uid: bigint | string | number) => {
    const p = entries.get(BigInt(uid));
    return p ? ({ kind, payload: p, uid: BigInt(uid) } as unknown as ReturnType<Forge['read']>) : undefined;
  };
  return {
    has: (uid: bigint | string | number) => entries.has(BigInt(uid)),
    kindOf: (uid: bigint | string | number) => (entries.has(BigInt(uid)) ? kind : undefined),
    read,
  } as unknown as Forge;
}

describe('half floats', () => {
  it('round-trips common values', () => {
    for (const v of [0, 1, -1, 0.5, 0.25, 2, 1024, -3.5, 0.0009765625, 65504])
      expect(halfToFloat(floatToHalf(v))).toBe(v);
    expect(halfToFloat(floatToHalf(0.1))).toBeCloseTo(0.1, 3);
    expect(halfToFloat(0x7c00)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('static int16 meshes (format 2)', () => {
  it('decodes a planar v1 mesh: positions, attributes, islands, cluster padding', () => {
    const p = buildMeshPayload(staticSpec(1));
    const h = parseMeshHeader(p);
    expect(typeof h).not.toBe('string');
    const m = decodeMeshPayload(p, 42n);
    expect(m.uid).toBe(42n);
    expect(m.vertexCount).toBe(7);
    expect(m.info).toMatchObject({
      format: 2,
      stride: 24,
      version: 1,
      layout: 'static-i16',
      clusterSize: 64,
    });
    // int16 × s/32768 (s = 2): quantisation 2/32768
    for (let i = 0; i < 7; i++)
      for (let c = 0; c < 3; c++) expect(m.positions[i * 3 + c]).toBeCloseTo([...quad, ...tri][i].pos[c], 4);
    expect(m.bounds.min).toEqual([-1, -1, -1]);
    expect(m.bounds.max[0]).toBeCloseTo(1, 4);
    expect(m.bounds.max[2]).toBeCloseTo(0.5, 4);
    // normals/tangents
    expect(Array.from(m.normals!.subarray(0, 3))).toEqual([0, 0, 1]);
    expect(Array.from(m.normals!.subarray(12, 15))).toEqual([0, -1, 0]);
    expect(Array.from(m.tangents!.subarray(0, 4))).toEqual([1, 0, 0, 1]);
    // sign of the int16 scale = handedness
    expect(m.tangents![2 * 4 + 3]).toBe(-1);
    expect(Array.from(m.tangents!.subarray(16, 19))).toEqual([0, 0, 1]);
    // UV: GL flip
    expect(Array.from(m.uv0!.subarray(0, 8))).toEqual([0, 1, 1, 1, 1, 0, 0, 0]);
    expect(m.uv1).toBeUndefined();
    // colour kept only when not all white
    expect(Array.from(m.colors!.subarray(12, 16))).toEqual([10, 20, 30, 40]);
    // islands → submeshes; padding (64-triangle clusters) stripped
    expect(m.lods).toHaveLength(1);
    expect(m.lods[0].submeshes).toEqual([
      { start: 0, count: 6, slot: 0 },
      { start: 6, count: 3, slot: 3 },
    ]);
    expect(Array.from(m.indices)).toEqual([0, 1, 2, 0, 2, 3, 4, 5, 6]);
    expect(m.info.degenerateTriangles).toBe(62 + 63);
    expect(m.info.outOfRangeTriangles).toBe(0);
    expect(m.info.islandRangeViolations).toBe(0);
    expect(m.info.islandBounds?.[1].center[0]).toBeCloseTo(-0.75, 5);
    expect(m.joints).toBeUndefined();
  });

  it('keeps degenerate cluster padding on request and omits all-white colours', () => {
    const spec = staticSpec(1);
    spec.vertices = spec.vertices.map((v) => ({ ...v, color: undefined }));
    const m = decodeMeshPayload(buildMeshPayload(spec), 1n, { keepDegenerate: true, flipV: false });
    expect(m.indices.length).toBe(128 * 3);
    expect(m.colors).toBeUndefined();
    expect(Array.from(m.uv0!.subarray(0, 4))).toEqual([0, 0, 1, 0]);
    // keeping D3D v mirrors the bitangent
    expect(m.tangents![3]).toBe(-1);
  });

  it('decodes LODs sharing the vertex buffer (v2) and honours maxLods', () => {
    const spec = staticSpec(2);
    spec.sections = [7 * 4, 0, 0, 0];
    spec.lods.push([
      { tris: [[0, 1, 2]], slot: 0 },
      { tris: [[4, 5, 6]], slot: 3 },
    ]);
    const p = buildMeshPayload(spec);
    const m = decodeMeshPayload(p, 2n);
    expect(m.info.lodCount).toBe(2);
    expect(m.lods).toHaveLength(2);
    expect(m.lods[1].submeshes).toEqual([
      { start: 9, count: 3, slot: 0 },
      { start: 12, count: 3, slot: 3 },
    ]);
    expect(m.info.islands.map((s) => [s.lod, s.island, s.vertexBase, s.firstTri])).toEqual([
      [0, 0, 0, 0],
      [0, 1, 4, 64],
      [1, 0, 0, 128],
      [1, 1, 4, 192],
    ]);
    const m0 = decodeMeshPayload(p, 2n, { maxLods: 1 });
    expect(m0.lods).toHaveLength(1);
    expect(m0.indices.length).toBe(9);
  });

  it('decodes interleaved v0 meshes whose records hold the first index', () => {
    const m = decodeMeshPayload(buildMeshPayload(staticSpec(0)), 3n);
    expect(m.info.clusterSize).toBe(1);
    expect(m.info.islands[1].firstTri).toBe(2);
    expect(Array.from(m.indices)).toEqual([0, 1, 2, 0, 2, 3, 4, 5, 6]);
    expect(m.positions[2 * 3 + 2]).toBeCloseTo(0.5, 4);
    expect(m.info.degenerateTriangles).toBe(0);
    expect(m.info.islandBounds).toBeUndefined();
    expect(m.info.warnings).toEqual([]);
  });

  it('adds the per-island index offset (meshes with > 65,535 vertices)', () => {
    const spec = staticSpec(1);
    spec.indexOffsets = [0, 4];
    const m = decodeMeshPayload(buildMeshPayload(spec), 4n);
    expect(m.info.islands[1].indexOffset).toBe(4);
    expect(Array.from(m.indices.subarray(6))).toEqual([4, 5, 6]);
    expect(m.info.islandRangeViolations).toBe(0);
  });

  it('survives island tables whose triangle ranges overlap', () => {
    const p = buildMeshPayload(staticSpec(1));
    const h = parseMeshHeader(p);
    if (typeof h === 'string') throw new Error(h);
    // point island 1 at island 0's cluster
    new DataView(p.buffer).setUint32(h.tableOffset + 36 + 12, 0, true);
    const m = decodeMeshPayload(p, 11n);
    expect(m.lods[0].submeshes).toEqual([
      { start: 0, count: 6, slot: 0 },
      { start: 6, count: 6, slot: 3 },
    ]);
    expect(m.indices.length).toBe(12);
    expect(m.info.islandRangeViolations).toBe(2);
  });

  it('drops and counts out-of-range triangles', () => {
    const spec = staticSpec(1);
    spec.lods[0][1].tris = [
      [4, 5, 6],
      [4, 5, 99],
    ];
    const m = decodeMeshPayload(buildMeshPayload(spec), 5n);
    expect(m.info.outOfRangeTriangles).toBe(1);
    expect(Math.max(...m.indices)).toBeLessThan(m.vertexCount);
  });
});

describe('skinned float meshes', () => {
  const skinVerts = (n: number, eight: boolean): SynthVertex[] =>
    Array.from({ length: n }, (_, i) => ({
      pos: [i * 0.1, 0.2, 1 + i * 0.01] as [number, number, number],
      normal: [0, 1, 0] as [number, number, number],
      tangent: [1, 0, 0] as [number, number, number],
      w: (i % 2 ? -1 : 1) as 1 | -1,
      uv0: [0.25, 0.75] as [number, number],
      uv1: [0.5, 0.125] as [number, number],
      joints: eight ? [7, 9, 11, 13, 15, 17, 19, 21] : [40, 41, 0, 0],
      weights: eight ? [100, 60, 40, 20, 15, 10, 6, 3] : [170, 84, 0, 0],
    }));

  it('format 1: global joints, normalised weights, tangent sign from the binormal', () => {
    const verts = skinVerts(6, false);
    const m = decodeMeshPayload(
      buildMeshPayload({
        format: 1,
        version: 1,
        vertices: verts,
        islandVertexCounts: [3, 3],
        lods: [
          [
            { tris: [[0, 1, 2]], slot: 0 },
            { tris: [[3, 4, 5]], slot: 1 },
          ],
        ],
        palettes: [
          [40, 41],
          [40, 41],
        ],
      }),
      6n,
    );
    expect(m.info.layout).toBe('skin4');
    expect(m.info.influences).toBe(4);
    expect(m.positions[5 * 3]).toBeCloseTo(0.5, 6);
    expect(Array.from(m.joints!.subarray(0, 4))).toEqual([40, 41, 0, 0]);
    expect(m.weights![0]).toBeCloseTo(170 / 254, 6);
    expect(m.weights![0] + m.weights![1]).toBeCloseTo(1, 6);
    expect(m.info.palettes).toEqual([
      [40, 41],
      [40, 41],
    ]);
    expect(m.info.paletteMisses).toBe(0);
    expect(m.tangents![3]).toBe(1);
    expect(m.tangents![7]).toBe(-1);
    expect(m.uv0![1]).toBeCloseTo(0.25, 6);
    expect(m.uv1).toBeUndefined();
  });

  it('derives tangent handedness from the binormal even when normals are skipped', () => {
    const p = buildMeshPayload({
      format: 1,
      version: 1,
      vertices: skinVerts(2, false).concat(skinVerts(1, false)),
      islandVertexCounts: [3],
      lods: [[{ tris: [[0, 1, 2]], slot: 0 }]],
    });
    const m = decodeMeshPayload(p, 12n, { skip: { normals: true } });
    expect(m.normals).toBeUndefined();
    expect(Array.from(m.tangents!.filter((_, i) => i % 4 === 3))).toEqual([1, -1, 1]);
  });

  it('format 10: second UV set', () => {
    const m = decodeMeshPayload(
      buildMeshPayload({
        format: 10,
        version: 2,
        vertices: skinVerts(3, false),
        islandVertexCounts: [3],
        lods: [[{ tris: [[0, 1, 2]], slot: 0 }]],
        palettes: [[40, 41]],
      }),
      7n,
    );
    expect(m.info.layout).toBe('skin4-uv1');
    expect(Array.from(m.uv1!.subarray(0, 2))).toEqual([0.5, 0.875]);
    expect(Array.from(m.joints!.subarray(0, 2))).toEqual([40, 41]);
  });

  it('format 8: top-4 of 8 influences + full joints8/weights8', () => {
    const m = decodeMeshPayload(
      buildMeshPayload({
        format: 8,
        version: 1,
        vertices: skinVerts(3, true),
        islandVertexCounts: [3],
        lods: [[{ tris: [[0, 1, 2]], slot: 0 }]],
        palettes: [[7, 9, 11, 13, 15, 17, 19, 21]],
      }),
      8n,
    );
    expect(m.info.influences).toBe(8);
    expect(Array.from(m.joints!.subarray(0, 4))).toEqual([7, 9, 11, 13]);
    const w = Array.from(m.weights!.subarray(0, 4));
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    expect(w[0]).toBeCloseTo(100 / 220, 6);
    expect(Array.from(m.joints8!.subarray(0, 8))).toEqual([7, 9, 11, 13, 15, 17, 19, 21]);
    expect(Array.from(m.weights8!.subarray(0, 8)).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });

  it('counts weighted joints outside the island palette', () => {
    const m = decodeMeshPayload(
      buildMeshPayload({
        format: 1,
        version: 1,
        vertices: skinVerts(3, false),
        islandVertexCounts: [3],
        lods: [[{ tris: [[0, 1, 2]], slot: 0 }]],
        palettes: [[40]],
      }),
      9n,
    );
    expect(m.info.paletteMisses).toBe(3);
  });
});

describe('unknown and malformed payloads', () => {
  it('guesses positions for unknown formats (flagged) or throws when disabled', () => {
    const spec: SynthMeshSpec = {
      format: 77,
      version: 1,
      vertices: tri,
      islandVertexCounts: [3],
      lods: [[{ tris: [[0, 1, 2]], slot: 0 }]],
      layout: {
        format: 77,
        stride: 16,
        name: 'x',
        attribs: [
          { kind: 'posF32', size: 12 },
          { kind: 'unknown', size: 4 },
        ],
      },
    };
    const p = buildMeshPayload(spec);
    const m = decodeMeshPayload(p, 10n);
    expect(m.info.guessed).toBe(true);
    expect(m.info.layout).toBe('guess-f32-16');
    expect(m.positions[2]).toBe(-1);
    expect(m.normals).toBeUndefined();
    expect(() => decodeMeshPayload(p, 10n, { guessUnknown: false })).toThrow(MeshDecodeError);
  });

  it('reports structural errors with codes', () => {
    const good = buildMeshPayload(staticSpec(1));
    const code = (p: Uint8Array) => {
      try {
        decodeMeshPayload(p, 0n);
        return 'ok';
      } catch (e) {
        return (e as MeshDecodeError).code;
      }
    };
    expect(code(good)).toBe('ok');
    expect(code(good.subarray(0, 40))).toBe('too-small');
    const noMagic = good.slice();
    noMagic.fill(0, 0, 16);
    expect(code(noMagic)).toBe('no-magic');
    expect(code(good.subarray(0, 300))).toBe('truncated');
    const badStride = buildMeshPayload({ ...staticSpec(1), fieldOverrides: { 3: 25 } });
    expect(code(badStride)).toBe('bad-vertex-bytes');
    const badCounts = buildMeshPayload({ ...staticSpec(1), fieldOverrides: { 15: 0 } });
    expect(code(badCounts)).toBe('bad-counts');
  });
});

describe('forge-facing API, sweep, exports', () => {
  const entries = new Map<bigint, Uint8Array>([
    [100n, buildMeshPayload(staticSpec(1))],
    [101n, buildMeshPayload(staticSpec(0))],
    [102n, new Uint8Array(256)],
  ]);

  it('decodeMesh resolves by uid and returns undefined for unknown / wrong kind / malformed', async () => {
    const forge = fakeForge(entries);
    const m = await decodeMesh(forge, 100n);
    expect(m?.vertexCount).toBe(7);
    expect(await decodeMesh(forge, 999n)).toBeUndefined();
    expect(await decodeMesh(forge, 102n)).toBeUndefined();
    expect(await decodeMesh(fakeForge(entries, 0x12345678), 100n)).toBeUndefined();
    expect(decodeMeshSync(forge, 101n, { maxLods: 1 })?.info.version).toBe(0);
  });

  it('sweeps uids and reports failures, layouts and index health', () => {
    const s = sweepMeshes(fakeForge(entries), [100n, 101n, 102n, 103n]);
    expect(s.decoded).toBe(2);
    expect(s.failed).toEqual({ 'no-magic': 1 });
    expect(s.missing).toBe(1);
    expect(s.outOfRangeTriangles).toBe(0);
    expect(Object.keys(s.layouts).sort()).toEqual(['2/24/0', '2/24/1']);
    expect(s.badOutputMeshes).toBe(0);
    expect(formatSweepStats(s)).toContain('unknown layouts (format/stride): none');
    expect(spread([1, 2, 3, 4, 5, 6], 3)).toEqual([1, 3, 5]);
  });

  it('sweep: header prefilter, early stop, read failures counted instead of thrown', () => {
    const forge = fakeForge(entries);
    const throwing = {
      ...forge,
      read: (uid: bigint | string | number) => {
        if (BigInt(uid) === 101n) throw new Error('oodle failed');
        return forge.read(uid);
      },
    } as Forge;
    const s = sweepMeshes(throwing, [100n, 101n]);
    expect(s.decoded).toBe(1);
    expect(s.failed).toEqual({ 'read: oodle failed': 1 });
    const f = sweepMeshes(forge, [100n, 101n], { accept: (h) => h.version === 0 });
    expect(f.skipped).toBe(1);
    expect(f.decoded).toBe(1);
    let seen = 0;
    const st = sweepMeshes(forge, [100n, 101n, 100n], { stop: () => seen >= 1, onMesh: () => seen++ });
    expect(st.decoded).toBe(1);
  });

  it('checks the uid of the sub-file the reader returns (u16 sub-index core bug)', () => {
    const good = { uid: 100n, kind: MESH_OBJECT_KIND, payload: entries.get(100n) };
    const other = { uid: 555n, kind: 0x12345678, payload: new Uint8Array(8) };
    const forge = {
      has: () => true,
      kindOf: () => other.kind,
      // wrong sub-file returned; the right one is a sibling for uid 100 only
      read: (uid: bigint | string | number) => ({
        ...other,
        siblings: BigInt(uid) === 100n ? [other, good] : [other],
      }),
    } as unknown as Forge;
    expect(readMeshPayload(forge, 100n)).toMatchObject({ recovered: true });
    expect(readMeshPayload(forge, 101n)).toEqual({ error: 'uid-mismatch' });
    expect(decodeMeshSync(forge, 100n)?.vertexCount).toBe(7);
    const s = sweepMeshes(forge, [100n, 101n]);
    expect(s).toMatchObject({ decoded: 1, uidMismatch: 1, recoveredSubfiles: 1, failed: {} });
  });

  it('exports OBJ and renders a preview sheet', () => {
    const m = decodeMeshPayload(buildMeshPayload(staticSpec(1)), 100n);
    const obj = meshToObj(m);
    expect(obj.match(/^v /gm)).toHaveLength(7);
    expect(obj.match(/^vt /gm)).toHaveLength(7);
    expect(obj.match(/^f /gm)).toHaveLength(3);
    expect(obj).toContain('usemtl slot3');
    expect(obj).toContain('f 1/1/1 2/2/2 3/3/3');
    const img = renderMeshSheet(m, { size: 64 });
    expect(img.width).toBe(128);
    let lit = 0;
    for (let i = 0; i < img.width * img.height; i++) if (img.rgba[i * 4] > 100) lit++;
    expect(lit).toBeGreaterThan(100);
  });
});
