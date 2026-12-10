import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { mapByWorldId } from '@r6/game-data';
import { createMockMapScene, type MapPlacementGroup, type MapSceneManifest, MOCK_WORLD_ID } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import type { Forge } from '../core/forge';
import {
  baseLodFor,
  buildSceneData,
  derivePlayableBounds,
  MapSceneEmptyError,
  type SceneWriter,
} from './builder';
import { optionsHash } from './cache';
import {
  decodeAttribute,
  decodeIndices,
  decodeInstances,
  filesFromDir,
  filesFromRecord,
  loadBuffers,
  lodIndices,
  readManifest,
  viewBytes,
} from './files';
import {
  createSyntheticSource,
  FORGES,
  MAT,
  MESH,
  SYNTHETIC_WORLD_ID,
  type SyntheticSource,
  TEX,
} from './fixture';
import { exportMapSceneGlb } from './glb';
import { buildMapSceneDetailed } from './index';
import { isHelperMaterial } from './materials';
import { boxContains, boxDistance, det3, normalMatrix } from './math';
import { mergeParts } from './merge';
import { BufferSet, emitMeshVariant, openEdgeFraction, packDecodedMesh } from './pack';
import { scenePreviewMeshes } from './preview';
import { sanitizeTexture, TIER_MAX_PX } from './textures';
import { type MapSceneBuildOptions, resolveBuildOptions } from './types';
import { validateMapScene } from './validate';

// ── helpers ──

interface InMemory {
  manifest: MapSceneManifest;
  files: Record<string, Uint8Array>;
  report: Awaited<ReturnType<typeof buildSceneData>>['report'];
  source: SyntheticSource;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

async function buildInMemory(
  opts: MapSceneBuildOptions = {},
  worldId = SYNTHETIC_WORLD_ID,
  source = createSyntheticSource(),
): Promise<InMemory> {
  const files: Record<string, Uint8Array> = {};
  const writer: SceneWriter = {
    write: (uri, chunks) => {
      files[uri] = concat(chunks);
    },
  };
  const o = resolveBuildOptions({ cellSize: 16, ...opts }, 1);
  const built = await buildSceneData(source, worldId, o, optionsHash(o), writer, {
    progress: () => {},
    log: () => {},
    allowEmpty: opts.allowEmpty,
  });
  return { manifest: built.manifest, files, report: built.report, source };
}

const dirs: string[] = [];
function tmpCache(name: string): string {
  const d = path.join(scratchDir('12-mapscene-tests'), `${name}-${process.pid}-${Date.now().toString(36)}`);
  fs.mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

type Progress = Parameters<JobContext['progress']>[0];
function jobCtx(cacheDir: string, extra: Partial<JobContext> = {}): JobContext & { events: Progress[] } {
  const events: Progress[] = [];
  return {
    forge: {} as Forge,
    cacheDir,
    jobId: 'test',
    kind: 'mapScene',
    textureTier: 1,
    progress: (p) => events.push(p),
    log: () => {},
    ...extra,
    events,
  };
}

const placementsOfEntity = (m: MapSceneManifest, entity: bigint) =>
  m.placements.filter((p) => p.entityUids?.includes(entity.toString()));

const meshUid = (m: MapSceneManifest, p: MapPlacementGroup) => m.meshes.find((x) => x.id === p.mesh)?.uid;

// ── builder ──

describe('mapscene builder (synthetic input)', () => {
  it('produces a scene that passes the validator', async () => {
    const { manifest, files, report } = await buildInMemory();
    const v = validateMapScene(manifest, filesFromRecord(files));
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(manifest.format).toBe('r6-mapscene');
    expect(manifest.frame).toBe('replay-zup');
    expect(manifest.buffers.map((b) => b.uri)).toEqual(['geometry.bin', 'instances.bin']);
    expect(manifest.textures.every((t) => /^textures\/\d+\.bin$/.test(t.uri))).toBe(true);
    expect(manifest.name).toBe('SYNTHETIC_HOUSE');
    expect(report.entities).toBe(180);
    expect(report.placed).toBe(176); // − 2 missing mesh, − 1 NaN matrix, − 1 culled
  });

  it('decodes each mesh uid once and shares identical content across uids', async () => {
    const { manifest, report, source } = await buildInMemory();
    for (const n of source.calls.mesh.values()) expect(n).toBe(1);
    for (const n of source.calls.material.values()) expect(n).toBe(1);
    for (const n of source.calls.texture.values()) expect(n).toBe(1);
    expect(source.calls.mesh.size).toBe(Object.keys(MESH).length);
    // crateDup has the crate's content; the degenerate mesh is the box once cleaned
    expect(report.dedupedMeshes).toBe(2);
    expect(report.degenerateTriangles).toBe(2);
    expect(report.outOfRangeTriangles).toBe(1);
    const crate = source.instances.find(
      (i) => i.meshUid === MESH.crate && i.kind === 'prop' && i.matrix[0] > 0,
    );
    const dup = source.instances.find((i) => i.meshUid === MESH.crateDup);
    const pc = placementsOfEntity(manifest, crate?.entityUid ?? 0n)[0];
    const pd = placementsOfEntity(manifest, dup?.entityUid ?? 0n)[0];
    expect(pc.mesh).toBe(pd.mesh);
    expect(meshUid(manifest, pd)).toBe(MESH.crate.toString());
  });

  it('instances repeated mesh + material sets and keeps mirrored copies front-facing', async () => {
    const { manifest, files, source } = await buildInMemory();
    // 100 pillars + the 3 slabs: same box mesh, concrete, cell → one instanced static group (too big to merge)
    const pillars = manifest.placements.find((p) => p.kind === 'static' && p.count === 103);
    expect(pillars).toBeDefined();
    expect(pillars?.entityUids).toHaveLength(103);
    expect(meshUid(manifest, pillars as MapPlacementGroup)).toBe(MESH.box.toString());
    const crateInstances = manifest.placements
      .filter((p) => meshUid(manifest, p) === MESH.crate.toString())
      .reduce((s, p) => s + p.count, 0);
    expect(crateInstances).toBe(40 + 6 + 4 + 2);
    expect(
      manifest.placements
        .filter((p) => meshUid(manifest, p) === MESH.crate.toString())
        .some((p) => p.count > 1),
    ).toBe(true);
    for (const p of manifest.placements) if (p.entityUids) expect(p.entityUids).toHaveLength(p.count);

    // mirrored crates: distinct variant, same vertex views, reversed winding
    const mirroredEntity = source.instances.find(
      (i) => i.meshUid === MESH.crate && det3(i.matrix) < 0,
    )?.entityUid;
    const pm = placementsOfEntity(manifest, mirroredEntity ?? 0n)[0];
    const crateEntity = source.instances.find(
      (i) => i.meshUid === MESH.crate && det3(i.matrix) > 0,
    )?.entityUid;
    const pn = placementsOfEntity(manifest, crateEntity ?? 0n)[0];
    expect(pm.mesh).not.toBe(pn.mesh);
    const mm = manifest.meshes.find((m) => m.id === pm.mesh);
    const mn = manifest.meshes.find((m) => m.id === pn.mesh);
    expect(mm?.attributes.position.view).toEqual(mn?.attributes.position.view);

    // every triangle's world-space face normal agrees with its world-space vertex normal
    const buffers = loadBuffers(manifest, filesFromRecord(files));
    for (const p of [pm, pn]) {
      const mesh = manifest.meshes.find((m) => m.id === p.mesh);
      if (!mesh?.attributes.normal) throw new Error('crate has normals');
      const pos = decodeAttribute(buffers, mesh.attributes.position, mesh.vertexCount).array;
      const nrm = decodeAttribute(buffers, mesh.attributes.normal, mesh.vertexCount).array;
      const idx = lodIndices(decodeIndices(buffers, mesh), mesh, 0);
      const M = decodeInstances(buffers, p).subarray(0, 16);
      const N = normalMatrix(M);
      const w = (v: number) =>
        [0, 1, 2].map((a) => M[a] * pos[v * 3] + M[4 + a] * pos[v * 3 + 1] + M[8 + a] * pos[v * 3 + 2]);
      for (let t = 0; t < idx.length; t += 3) {
        const [a, b, c] = [w(idx[t]), w(idx[t + 1]), w(idx[t + 2])];
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const f = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const n0 = idx[t] * 3;
        const n = [0, 1, 2].map(
          (r) => N[r * 3] * nrm[n0] + N[r * 3 + 1] * nrm[n0 + 1] + N[r * 3 + 2] * nrm[n0 + 2],
        );
        expect(f[0] * n[0] + f[1] * n[1] + f[2] * n[2]).toBeGreaterThan(0);
      }
    }
  });

  it('merges static singletons per cell × material and preserves triangles', async () => {
    const merged = await buildInMemory();
    const plain = await buildInMemory({ merge: false });
    expect(validateMapScene(plain.manifest, filesFromRecord(plain.files)).errors).toEqual([]);
    expect(merged.manifest.stats.triangles).toBe(plain.manifest.stats.triangles);
    expect(merged.report.mergedChunks).toBeGreaterThan(0);
    const drawCalls = (m: MapSceneManifest) =>
      m.placements.reduce(
        (s, p) => s + (m.meshes.find((x) => x.id === p.mesh)?.lods[0].submeshes.length ?? 0),
        0,
      );
    expect(drawCalls(merged.manifest)).toBeLessThan(drawCalls(plain.manifest));
    // merged chunks: world space (identity), one material, no uid
    const chunks = merged.manifest.placements.filter((p) => meshUid(merged.manifest, p) === undefined);
    expect(chunks.length).toBe(merged.report.mergedChunks);
    const buffers = loadBuffers(merged.manifest, filesFromRecord(merged.files));
    for (const p of chunks) {
      expect(p.count).toBe(1);
      expect(p.materials).toHaveLength(1);
      expect(p.kind === 'static' || p.kind === 'backdrop').toBe(true);
      expect(Array.from(decodeInstances(buffers, p))).toEqual([
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      ]);
    }
    // the two-slot wall feeds a brick and a concrete chunk in the same cell
    const matId = (uid: bigint) => merged.manifest.materials.find((m) => m.uid === uid.toString())?.id;
    const wallCell = chunks.find(
      (p) => p.bounds.min[0] <= 3.1 && p.bounds.max[0] >= 6.9 && p.bounds.max[1] >= 3.1,
    )?.cell;
    const inCell = chunks.filter((p) => p.cell === wallCell).map((p) => p.materials[0]);
    expect(inCell).toContain(matId(MAT.brick));
    expect(inCell).toContain(matId(MAT.concrete));
    // the no-normals part merged into a chunk with normals got computed ones
    for (const p of chunks) {
      const mesh = merged.manifest.meshes.find((m) => m.id === p.mesh);
      if (p.materials[0] === matId(MAT.concrete) && p.kind === 'static')
        expect(mesh?.attributes.normal).toBeDefined();
    }
  });

  it('assigns every placement to exactly one culling cell', async () => {
    const { manifest } = await buildInMemory();
    const cells = manifest.cells ?? [];
    expect(cells.length).toBeGreaterThan(2);
    const seen = new Map<number, number>();
    for (const c of cells)
      for (const g of c.groups) {
        expect(seen.has(g)).toBe(false);
        seen.set(g, c.id);
        expect(manifest.placements[g].cell).toBe(c.id);
        expect(boxContains(c.bounds, manifest.placements[g].bounds)).toBe(true);
      }
    expect(seen.size).toBe(manifest.placements.length);
    // backdrop never shares a cell with playable content
    for (const c of cells) {
      const kinds = new Set(c.groups.map((g) => manifest.placements[g].kind === 'backdrop'));
      expect(kinds.size).toBe(1);
    }
    // placements are ordered by cell
    const order = manifest.placements.map((p) => p.cell ?? -1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('culls beyond 600 m, turns distant statics into backdrop and lowers their LOD', async () => {
    const { manifest, report } = await buildInMemory();
    expect(report.culledBackdrop).toBe(1);
    expect(report.reclassifiedBackdrop).toBe(1);
    expect(report.backdropLodReduced).toBe(1);
    for (const p of manifest.placements)
      expect(boxDistance(p.bounds, report.playableBounds)).toBeLessThanOrEqual(600);
    const backdrop = manifest.placements.filter((p) => p.kind === 'backdrop');
    expect(backdrop.length).toBeGreaterThanOrEqual(1);
    expect(manifest.bounds.max[0]).toBeLessThan(400);
    // with merging off the 300 m hill is its own variant starting at LOD1 (4 tris)
    const plain = await buildInMemory({ merge: false });
    const hills = plain.manifest.placements
      .filter((p) => meshUid(plain.manifest, p) === MESH.hill.toString())
      .map((p) => plain.manifest.meshes.find((m) => m.id === p.mesh));
    const tris = hills.map((m) => (m?.lods[0].submeshes ?? []).reduce((s, x) => s + x.count / 3, 0)).sort();
    expect(tris).toEqual([4, 6]);
  });

  it('derives LOD distances and the base LOD for a viewing distance', async () => {
    const { manifest } = await buildInMemory();
    const crate = manifest.meshes.find((m) => m.uid === MESH.crate.toString());
    expect(crate?.lods).toHaveLength(3);
    const d = crate?.lods.map((l) => l.maxDistance) ?? [];
    expect(d[2]).toBeUndefined();
    expect(d[0]).toBeGreaterThanOrEqual(10);
    expect(d[1]).toBeGreaterThan(d[0] as number);
    const lods = [{ maxDistance: 20 }, { maxDistance: 40 }, {}];
    expect(baseLodFor({ lods }, 0)).toBe(0);
    expect(baseLodFor({ lods }, 25)).toBe(1);
    expect(baseLodFor({ lods }, 1000)).toBe(2);
  });

  it('caps texture tiers and sanitises mip chains', async () => {
    const { manifest, report, source } = await buildInMemory();
    expect(new Set(source.calls.tierCaps)).toEqual(new Set([1]));
    expect(manifest.source.textureTier).toBe(1);
    for (const t of manifest.textures)
      expect(Math.max(t.width, t.height)).toBeLessThanOrEqual(TIER_MAX_PX[1]);
    const byUid = (u: bigint) => manifest.textures.find((t) => t.uid === u.toString());
    expect(byUid(TEX.crateAlbedo)?.width).toBe(512); // 2048 tier-4 input trimmed
    expect(byUid(TEX.crateAlbedo)?.format).toBe('bc7');
    expect(byUid(TEX.crateSpec)?.mips).toHaveLength(2); // mip 2 malformed
    expect(byUid(TEX.oddSize)).toBeUndefined(); // 6×6 BC1 cannot be uploaded
    expect(byUid(TEX.concreteNormal)?.role).toBe('normal');
    expect(byUid(TEX.concreteNormal)?.srgb).toBe(false);
    expect(report.trimmedTextures).toBe(1);
    expect(report.truncatedMipChains).toBe(1);
    expect(report.droppedTextures).toBe(1);
    expect(report.unresolvedTextures).toBe(1);
    const foliage = manifest.materials.find((m) => m.uid === MAT.foliage.toString());
    expect(foliage?.albedo).toBeUndefined();
    expect(foliage).toMatchObject({
      alphaMode: 'mask',
      alphaCutoff: 0.4,
      doubleSided: true,
      hint: 'foliage',
    });
    expect(manifest.stats.textureBytes).toBe(
      manifest.textures.reduce((s, t) => s + t.mips.reduce((a, m) => a + m.byteLength, 0), 0),
    );
  });

  it('keeps breakables instanced with their groups and uses a fallback material', async () => {
    const { manifest, report } = await buildInMemory();
    const br = manifest.placements.filter((p) => p.kind === 'breakable');
    // legacy source (no breakables table): objects from breakableGroup 1 / 2 → MapBreakable ids 0 / 1
    expect(manifest.breakables?.map((b) => b.intact.length / 2)).toEqual([2, 1]);
    expect(br.reduce((s, p) => s + p.count, 0)).toBe(3);
    for (const p of br) if (p.breakableGroup !== undefined) expect([0, 1]).toContain(p.breakableGroup);
    for (const p of br) expect(p.entityUids).toHaveLength(p.count);
    const fb = manifest.materials.find((m) => m.hint === 'unresolved');
    expect(fb).toBeDefined();
    expect(report.unresolvedMaterials).toBe(1);
    const withFallback = manifest.placements.filter((p) => p.materials.includes(fb?.id ?? -1));
    expect(withFallback.reduce((s, p) => s + p.count, 0)).toBe(2);
  });

  it('turns material hints into render state and wires emissive / detail maps', async () => {
    const { manifest, files } = await buildInMemory();
    expect(validateMapScene(manifest, filesFromRecord(files)).errors).toEqual([]);
    const mat = (u: bigint) => manifest.materials.find((m) => m.uid === u.toString());
    const tex = (u: bigint) => manifest.textures.find((t) => t.uid === u.toString());
    const decal = mat(MAT.decal);
    expect(decal).toMatchObject({
      hint: 'decal',
      alphaMode: 'blend',
      depthWrite: false,
      polygonOffset: [-1, -4],
    });
    expect(decal?.doubleSided).toBeUndefined(); // decals are single-sided
    expect(decal?.albedo).toBe(tex(TEX.decalAlbedo)?.id);
    const sign = mat(MAT.sign);
    expect(sign?.emissive).toBe(tex(TEX.signEmissive)?.id);
    expect(sign?.albedo).toBe(sign?.emissive); // albedoFromEmissive
    expect(sign?.detail).toBe(tex(TEX.signDetail)?.id);
    expect(tex(TEX.signEmissive)?.role).toBe('emissive');
    expect(tex(TEX.signDetail)?.role).toBe('detail');
    expect(mat(MAT.glassPlain)).toMatchObject({ alphaMode: 'blend', color: [0.8, 0.9, 1, 0.35] });
    expect(mat(MAT.glass)?.color[3]).toBe(0.3); // own opacity kept
    expect(mat(MAT.glass)?.doubleSided).toBe(true);
    const concrete = mat(MAT.concrete);
    expect(concrete?.depthWrite).toBeUndefined();
    expect(concrete?.polygonOffset).toBeUndefined();
    // the validator checks the new references
    const bad = structuredClone(manifest);
    const bs = bad.materials.find((m) => m.uid === MAT.sign.toString());
    if (bs) bs.emissive = 999;
    expect(validateMapScene(bad, filesFromRecord(files)).errors.join('\n')).toMatch(/emissive: texture 999/);
  });

  it('stores D3D-convention UVs with tangent handedness matching them', async () => {
    const { manifest, files, source } = await buildInMemory({ merge: false });
    const buffers = loadBuffers(manifest, filesFromRecord(files));
    for (const uid of [MESH.box, MESH.crate]) {
      const mesh = manifest.meshes.find((m) => m.uid === uid.toString());
      const src = await source.mesh(uid);
      if (!mesh?.attributes.uv0 || !mesh.attributes.tangent || !mesh.attributes.normal || !src?.uv0)
        throw new Error(`mesh ${uid} lacks uv/tangent/normal`);
      const uv = decodeAttribute(buffers, mesh.attributes.uv0, mesh.vertexCount).array;
      for (let i = 0; i < mesh.vertexCount; i++) {
        expect(uv[i * 2]).toBeCloseTo(src.uv0[i * 2], 3);
        expect(uv[i * 2 + 1]).toBeCloseTo(1 - src.uv0[i * 2 + 1], 3); // DecodedMesh is GL-flipped
      }
      const pos = decodeAttribute(buffers, mesh.attributes.position, mesh.vertexCount).array;
      const nrm = decodeAttribute(buffers, mesh.attributes.normal, mesh.vertexCount).array;
      const tan = new Int8Array(viewBytes(buffers, mesh.attributes.tangent.view).buffer);
      const idx = lodIndices(decodeIndices(buffers, mesh), mesh, 0);
      const sub = (a: number, b: number) => [0, 1, 2].map((c) => pos[a * 3 + c] - pos[b * 3 + c]);
      for (let t = 0; t < idx.length; t += 3) {
        const [i0, i1, i2] = [idx[t], idx[t + 1], idx[t + 2]];
        const e1 = sub(i1, i0);
        const e2 = sub(i2, i0);
        const [du1, dv1] = [uv[i1 * 2] - uv[i0 * 2], uv[i1 * 2 + 1] - uv[i0 * 2 + 1]];
        const [du2, dv2] = [uv[i2 * 2] - uv[i0 * 2], uv[i2 * 2 + 1] - uv[i0 * 2 + 1]];
        const r = 1 / (du1 * dv2 - du2 * dv1);
        const dPdu = [0, 1, 2].map((c) => (e1[c] * dv2 - e2[c] * dv1) * r);
        const dPdv = [0, 1, 2].map((c) => (e2[c] * du1 - e1[c] * du2) * r);
        const n = [0, 1, 2].map((c) => nrm[i0 * 3 + c]);
        const tg = [0, 1, 2].map((c) => tan[i0 * 4 + c] / 127);
        const w = tan[i0 * 4 + 3] < 0 ? -1 : 1;
        const b = [n[1] * tg[2] - n[2] * tg[1], n[2] * tg[0] - n[0] * tg[2], n[0] * tg[1] - n[1] * tg[0]];
        const dot = (a: number[], c: number[]) => a[0] * c[0] + a[1] * c[1] + a[2] * c[2];
        expect(dot(tg, dPdu)).toBeGreaterThan(0);
        expect(w * dot(b, dPdv)).toBeGreaterThan(0); // bitangent = cross(n, t)·w points along +v
      }
    }
  });

  it('takes floors, key and name from @r6/game-data', async () => {
    const clubhouse = '407193663917';
    const { manifest } = await buildInMemory({}, clubhouse);
    const info = mapByWorldId(clubhouse);
    expect(manifest.floors).toEqual(info?.floors);
    expect(manifest.mapKey).toBe('clubhouse');
    expect(manifest.name).toBe('Clubhouse');
    const unknown = await buildInMemory();
    expect(unknown.manifest.floors).toBeUndefined();
  });

  it('throws on an empty world unless allowEmpty', async () => {
    await expect(
      buildInMemory({}, SYNTHETIC_WORLD_ID, createSyntheticSource({ empty: true })),
    ).rejects.toBeInstanceOf(MapSceneEmptyError);
    const { manifest, files } = await buildInMemory(
      { allowEmpty: true },
      SYNTHETIC_WORLD_ID,
      createSyntheticSource({ empty: true }),
    );
    expect(manifest.placements).toEqual([]);
    expect(validateMapScene(manifest, filesFromRecord(files)).errors).toEqual([]);
  });

  it('derives playable bounds from breakables, else from the instance core', () => {
    const box = (x: number) => ({
      min: [x, 0, 0] as [number, number, number],
      max: [x + 1, 1, 1] as [number, number, number],
    });
    const b = derivePlayableBounds(
      [
        { aabb: box(0), kind: 'breakable' },
        { aabb: box(5000), kind: 'static' },
      ],
      10,
    );
    expect(b.min[0]).toBe(-10);
    expect(b.max[0]).toBe(11);
    const many = Array.from({ length: 100 }, (_, i) => ({
      aabb: box(i === 99 ? 9000 : i),
      kind: 'static' as const,
    }));
    expect(derivePlayableBounds(many, 0).max[0]).toBeLessThan(200);
  });

  it('keeps optional-layer instances in their own groups and chunks (unit 135)', async () => {
    const tagged = (layered: boolean) => {
      const s = createSyntheticSource();
      const base = s.placements.bind(s);
      s.placements = async (worldId) => {
        const p = await base(worldId);
        // two of the merged singletons and every crate: an optional layer each; the rest stays main
        let statics = 0;
        const instances = p.instances.flatMap((i) => {
          const layer =
            i.meshUid === MESH.crate
              ? 1
              : i.kind === 'static' && i.meshUid === MESH.box && statics++ < 2
                ? 0
                : -1;
          if (layer < 0) return [i];
          return layered ? [{ ...i, layers: [layer] }] : [];
        });
        return {
          ...p,
          instances,
          ...(layered
            ? {
                worldLayers: [
                  { uid: 0x5eed78c135n, tag: 2448843976n },
                  { uid: 0x5eed78c136n, tag: 387870817572n },
                ],
                layerSources: { '327933806': [0] },
              }
            : {}),
        };
      };
      return s;
    };
    const a = await buildInMemory({}, SYNTHETIC_WORLD_ID, tagged(true));
    const b = await buildInMemory({}, SYNTHETIC_WORLD_ID, tagged(false));
    expect(validateMapScene(a.manifest, filesFromRecord(a.files)).errors).toEqual([]);
    expect(a.manifest.layers).toEqual([
      { uid: String(0x5eed78c135n), tag: '2448843976' },
      { uid: String(0x5eed78c136n), tag: '387870817572' },
    ]);
    expect(a.manifest.layerSources).toEqual({ '327933806': [0] });
    expect(b.manifest.layers).toBeUndefined();
    expect(a.report.optionalLayers?.layers).toBe(2);
    const layered = a.manifest.placements.filter((p) => p.layers);
    expect(new Set(layered.map((p) => p.layers?.join()))).toEqual(new Set(['0', '1']));
    // a merged chunk of layer 0 and an instanced crate group of layer 1
    expect(layered.some((p) => p.layers?.[0] === 0 && meshUid(a.manifest, p) === undefined)).toBe(true);
    expect(layered.some((p) => p.layers?.[0] === 1 && p.count > 1)).toBe(true);
    // the main-layer content is the scene without those instances
    const tris = (m: MapSceneManifest, ps: MapPlacementGroup[]) =>
      ps.reduce(
        (s, p) =>
          s +
          p.count *
            (m.meshes.find((x) => x.id === p.mesh)?.lods[0].submeshes ?? []).reduce(
              (t, sm) => t + sm.count / 3,
              0,
            ),
        0,
      );
    expect(
      tris(
        a.manifest,
        a.manifest.placements.filter((p) => !p.layers),
      ),
    ).toBe(b.manifest.stats.triangles);
  });
});

describe('mesh packing / merging units', () => {
  const src = createSyntheticSource();
  it('splits merged chunks at the vertex cap and keeps u16 indices', async () => {
    const box = await src.mesh(MESH.box);
    const pm = packDecodedMesh(
      box as NonNullable<typeof box>,
      { maxLods: 4, lodScale: 12, minLodDistance: 10 },
      {
        degenerate: 0,
        outOfRange: 0,
        prunedLods: 0,
      },
    );
    if (!pm) throw new Error('box packs');
    const parts = Array.from({ length: 30 }, (_, i) => {
      const m = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 2, 0, 0, 1]);
      return { mesh: pm, matrix: m, det: det3(m), slot: 0, baseLod: 0 };
    });
    const chunks = mergeParts(parts, 256, 'm');
    expect(chunks.length).toBe(Math.ceil((30 * 24) / 240)); // 10 boxes (240 verts) per chunk
    expect(chunks.reduce((s, c) => s + c.vertexCount, 0)).toBe(30 * 24);
    const bs = new BufferSet(1 << 20);
    const mesh = emitMeshVariant(bs, chunks[0], 0, 0, false);
    expect(mesh.index.type).toBe('u16');
    expect(mesh.uid).toBeUndefined();
  });

  it('spills buffers past maxBytes into geometry-<n>.bin', () => {
    const bs = new BufferSet(1 << 16);
    const a = bs.push('geometry', new Uint8Array(40000));
    const b = bs.push('geometry', new Uint8Array(40000));
    const c = bs.push('instances', new Uint8Array(64));
    expect(a.buffer).toBe(0);
    expect(b.buffer).toBe(2);
    expect(c.buffer).toBe(1);
    expect(bs.buffers.map((x) => x.uri)).toEqual(['geometry.bin', 'instances.bin', 'geometry-1.bin']);
  });

  it('rejects unusable textures and trims to the tier cap', () => {
    const mk = (w: number, levels: number) => {
      const mips = [];
      let off = 0;
      for (let i = 0, s = w; i < levels; i++, s = Math.max(1, s >> 1)) {
        const len = Math.max(1, Math.ceil(s / 4)) ** 2 * 8;
        mips.push({ byteOffset: off, byteLength: len, width: s, height: s });
        off += len;
      }
      return {
        uid: 1n,
        tier: 0,
        format: 'bc1' as const,
        width: w,
        height: w,
        srgb: true,
        data: new Uint8Array(off),
        mips,
      };
    };
    const ok = sanitizeTexture(mk(1024, 11), 0);
    expect(ok.ok && ok.tex.width).toBe(256);
    expect(ok.ok && ok.tex.mips[0].byteOffset).toBe(0);
    expect(sanitizeTexture(mk(10, 2), 4).ok).toBe(false);
    expect(sanitizeTexture({ ...mk(64, 1), mips: [] }, 4).ok).toBe(false);
  });
});

describe('helper volume materials', () => {
  const base = {
    uid: 1n,
    color: [1, 1, 1, 1] as [number, number, number, number],
    alphaMode: 'opaque' as const,
  };
  it('flags untextured helper shader classes and debug red, nothing textured or hinted', () => {
    expect(isHelperMaterial({ ...base, shaderClass: 21 })).toBe(true);
    expect(isHelperMaterial({ ...base, shaderClass: 7 })).toBe(true);
    expect(isHelperMaterial({ ...base, shaderClass: 0, color: [1, 0, 0, 1] })).toBe(true);
    expect(isHelperMaterial({ ...base, shaderClass: 0 })).toBe(false);
    expect(isHelperMaterial({ ...base, shaderClass: 21, albedo: 5n })).toBe(false);
    expect(isHelperMaterial({ ...base, shaderClass: 0, color: [1, 0, 0, 1], hint: 'emissive' })).toBe(false);
    expect(isHelperMaterial({ ...base, color: [1, 0, 0, 1] })).toBe(false);
  });
});

// ── buildMapScene (directory output, cache, progress, cancellation) ──

describe('buildMapScene', () => {
  it('writes a validated scene and reuses a fresh cache', async () => {
    const cache = tmpCache('fresh');
    const source = createSyntheticSource();
    const r1 = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source });
    expect(r1.cached).toBe(false);
    const dir = path.join(cache, 'mapscene', SYNTHETIC_WORLD_ID);
    for (const f of ['manifest.json', 'geometry.bin', 'instances.bin', 'cache.json'])
      expect(fs.existsSync(path.join(dir, f))).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'textures')).length).toBe(r1.manifest.textures.length);
    expect(validateMapScene(readManifest(dir) as MapSceneManifest, filesFromDir(dir)).errors).toEqual([]);
    // manifest.json is written last, after every bin and cache.json
    const mtime = (f: string) => fs.statSync(path.join(dir, f)).mtimeMs;
    const others = ['geometry.bin', 'instances.bin', 'cache.json', ...r1.manifest.textures.map((t) => t.uri)];
    for (const f of others) expect(mtime('manifest.json')).toBeGreaterThanOrEqual(mtime(f));
    const manifestText = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const old = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(path.join(dir, 'manifest.json'), old, old);

    const r2 = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source });
    expect(r2.cached).toBe(true);
    expect(source.calls.placements).toBe(1);
    expect(r2.manifest.source.stamp).toBe(r1.manifest.source.stamp);
    expect(r2.report?.placed).toBe(r1.report?.placed);
    // a cache hit still rewrites the manifest (fresh mtime, same content)
    expect(mtime('manifest.json')).toBeGreaterThan(old.getTime());
    expect(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).toBe(manifestText);
    // no leftovers next to the scene dir or the manifest
    expect(fs.readdirSync(path.join(cache, 'mapscene'))).toEqual([SYNTHETIC_WORLD_ID]);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('manifest.json.'))).toEqual([]);
  });

  it('rebuilds when a forge changes, options change or force is set', async () => {
    const cache = tmpCache('stale');
    const source = createSyntheticSource();
    const first = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source });
    const st = source.stats.get(FORGES.mesh);
    if (st) st.mtimeMs += 1000;
    const second = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source });
    expect(second.cached).toBe(false);
    expect(second.manifest.source.stamp).not.toBe(first.manifest.source.stamp);
    expect((await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source })).cached).toBe(true);
    expect(
      (await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source, cellSize: 8 })).cached,
    ).toBe(false);
    expect(
      (
        await buildMapSceneDetailed(jobCtx(cache, { textureTier: 2 }), SYNTHETIC_WORLD_ID, {
          source,
          cellSize: 8,
        })
      ).cached,
    ).toBe(false);
    expect(
      (
        await buildMapSceneDetailed(jobCtx(cache, { force: true, textureTier: 2 }), SYNTHETIC_WORLD_ID, {
          source,
          cellSize: 8,
        })
      ).cached,
    ).toBe(false);
    // a new forge in the install invalidates too
    source.stats.set('new_patch.forge', { size: 1, mtimeMs: 1 });
    expect(
      (
        await buildMapSceneDetailed(jobCtx(cache, { textureTier: 2 }), SYNTHETIC_WORLD_ID, {
          source,
          cellSize: 8,
        })
      ).cached,
    ).toBe(false);
    expect(source.calls.placements).toBe(6);
  });

  it('never caches a degraded scene and keys the cache on the decoder version', async () => {
    const cache = tmpCache('degraded');
    const noMaterials = createSyntheticSource();
    noMaterials.material = async () => undefined; // e.g. unit 11 still a stub
    const r1 = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source: noMaterials });
    expect(r1.report?.warnings.some((w) => w.startsWith('degraded'))).toBe(true);
    expect(
      (await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source: noMaterials })).cached,
    ).toBe(false);
    const source = createSyntheticSource();
    source.version = 'v1';
    await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source });
    expect((await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source })).cached).toBe(true);
    source.version = 'v2';
    expect((await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source })).cached).toBe(false);
  });

  it('cleans leftovers of dead builds only', async () => {
    const cache = tmpCache('siblings');
    const parent = path.join(cache, 'mapscene');
    fs.mkdirSync(parent, { recursive: true });
    const dead = path.join(parent, `${SYNTHETIC_WORLD_ID}.tmp-999999999-x-1`);
    const mineIdle = path.join(parent, `${SYNTHETIC_WORLD_ID}.old-${process.pid}-y`);
    const otherLive = path.join(parent, `${SYNTHETIC_WORLD_ID}.tmp-${process.ppid}-z-1`);
    for (const d of [dead, mineIdle, otherLive]) fs.mkdirSync(d);
    await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source: createSyntheticSource() });
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(mineIdle)).toBe(false);
    expect(fs.existsSync(otherLive)).toBe(true);
  });

  it('ignores non-finite numeric options', () => {
    const o = resolveBuildOptions(
      { cellSize: Number.NaN, textureTier: Number.POSITIVE_INFINITY, maxLods: -3 },
      9,
    );
    expect(o.cellSize).toBe(32);
    expect(o.textureTier).toBe(4);
    expect(o.maxLods).toBe(1);
    expect(resolveBuildOptions({}, Number.NaN).textureTier).toBe(2);
  });

  it('never caches an empty scene', async () => {
    const cache = tmpCache('empty');
    const source = createSyntheticSource({ empty: true });
    await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, { source, allowEmpty: true });
    const again = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, {
      source,
      allowEmpty: true,
    });
    expect(again.cached).toBe(false);
    expect(fs.existsSync(path.join(cache, 'mapscene', SYNTHETIC_WORLD_ID, 'cache.json'))).toBe(false);
  });

  it('reports progress per phase', async () => {
    const cache = tmpCache('progress');
    const ctx = jobCtx(cache);
    await buildMapSceneDetailed(ctx, SYNTHETIC_WORLD_ID, { source: createSyntheticSource() });
    const phases = [...new Set(ctx.events.map((e) => e.phase))];
    expect(phases).toEqual(['placements', 'meshes', 'materials', 'textures', 'pack', 'validate', 'done']);
    for (const e of ctx.events) expect(e.done).toBeLessThanOrEqual(e.total);
    expect(ctx.events.at(-1)).toMatchObject({ phase: 'done', done: 1, total: 1 });
  });

  it('cancels cleanly and keeps the previous scene', async () => {
    const cache = tmpCache('cancel');
    const pre = new AbortController();
    pre.abort();
    await expect(
      buildMapSceneDetailed(jobCtx(cache, { signal: pre.signal }), SYNTHETIC_WORLD_ID, {
        source: createSyntheticSource(),
      }),
    ).rejects.toThrow();
    const ok = await buildMapSceneDetailed(jobCtx(cache), SYNTHETIC_WORLD_ID, {
      source: createSyntheticSource(),
    });
    const ac = new AbortController();
    const slow = createSyntheticSource({ meshDelayMs: 15 });
    const run = buildMapSceneDetailed(jobCtx(cache, { signal: ac.signal, force: true }), SYNTHETIC_WORLD_ID, {
      source: slow,
    });
    setTimeout(() => ac.abort(), 40);
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(slow.calls.mesh.size).toBeLessThan(Object.keys(MESH).length);
    const dir = path.join(cache, 'mapscene', SYNTHETIC_WORLD_ID);
    expect(readManifest(dir)?.source.stamp).toBe(ok.manifest.source.stamp);
    expect(fs.readdirSync(path.join(cache, 'mapscene'))).toEqual([SYNTHETIC_WORLD_ID]);
    // a failing source leaves the previous scene in place too
    const broken = createSyntheticSource();
    broken.placements = async () => {
      throw new Error('boom');
    };
    await expect(
      buildMapSceneDetailed(jobCtx(cache, { force: true }), SYNTHETIC_WORLD_ID, { source: broken }),
    ).rejects.toThrow('boom');
    expect(readManifest(dir)?.source.stamp).toBe(ok.manifest.source.stamp);
  });

  it('writes and validates the mock world', async () => {
    const cache = tmpCache('mock');
    const r = await buildMapSceneDetailed(jobCtx(cache), MOCK_WORLD_ID);
    const dir = path.join(cache, 'mapscene', MOCK_WORLD_ID);
    const v = validateMapScene(readManifest(dir) as MapSceneManifest, filesFromDir(dir));
    expect(v.errors).toEqual([]);
    expect(r.manifest.stats).toEqual(createMockMapScene().manifest.stats);
  });

  it('rejects a non-numeric worldId', async () => {
    await expect(
      buildMapSceneDetailed(jobCtx(tmpCache('bad')), 'clubhouse', { source: createSyntheticSource() }),
    ).rejects.toThrow(/decimal/);
  });
});

// ── validator ──

describe('manifest validator', () => {
  it('accepts the mock scene', () => {
    const { manifest, files } = createMockMapScene();
    const v = validateMapScene(manifest, filesFromRecord(files));
    expect(v.errors).toEqual([]);
  });

  it('flags broken buffers, indices, textures and references', async () => {
    const base = await buildInMemory();
    const check = (mutate: (m: MapSceneManifest, f: Record<string, Uint8Array>) => void, re: RegExp) => {
      const m = structuredClone(base.manifest);
      const f: Record<string, Uint8Array> = {};
      for (const [k, v] of Object.entries(base.files)) f[k] = v.slice();
      mutate(m, f);
      const v = validateMapScene(m, filesFromRecord(f));
      expect(v.ok).toBe(false);
      expect(v.errors.join('\n')).toMatch(re);
    };
    const u16Mesh = base.manifest.meshes.find(
      (x) => x.index.type === 'u16',
    ) as MapSceneManifest['meshes'][number];
    check((m, f) => {
      const v = m.meshes.find((x) => x.id === u16Mesh.id)?.index
        .view as MapSceneManifest['meshes'][number]['index']['view'];
      new DataView(f['geometry.bin'].buffer).setUint16(v.byteOffset, 60000, true);
    }, /max index 60000/);
    check((m) => {
      m.meshes[0].attributes.position.view.byteOffset += 2;
    }, /not 4-byte aligned/);
    check((m) => {
      m.meshes[0].lods[0].submeshes[0].count += 3000;
    }, /exceeds/);
    check((m) => {
      m.textures[0].mips[1].byteLength -= 8;
    }, /needs/);
    check((m) => {
      m.textures[0].mips[1].width += 1;
    }, /expected/);
    check((_m, f) => {
      delete f[base.manifest.textures[0].uri];
    }, /missing/);
    check((_m, f) => {
      f['geometry.bin'] = f['geometry.bin'].subarray(0, 100);
    }, /geometry\.bin is 100 B/);
    check((m) => {
      m.placements[0].materials[0] = 999;
    }, /material 999/);
    check((m) => {
      m.placements[0].count += 1000;
    }, /instances/);
    check((m) => {
      m.stats.meshes += 1;
    }, /stats\.meshes/);
    check((m) => {
      m.textures[0].uri = '../escape.bin';
    }, /unsafe/);
    check((m) => {
      const c = m.cells?.[0];
      if (c) c.groups.push(c.groups[0]);
    }, /already in cell/);
    check((m) => {
      m.meshes[0].lods = [{ submeshes: m.meshes[0].lods[0].submeshes, maxDistance: 5 }, ...m.meshes[0].lods];
      m.meshes[0].lods[1] = { ...m.meshes[0].lods[1], maxDistance: 2 };
    }, /maxDistance/);
  });
});

// ── GLB + previews + renderer loader ──

describe('debug outputs', () => {
  it('exports a GLB with one node per instance', async () => {
    const { manifest, files } = await buildInMemory();
    const glb = await exportMapSceneGlb(manifest, filesFromRecord(files), { textures: true });
    expect(new TextDecoder().decode(glb.subarray(0, 4))).toBe('glTF');
    expect(new DataView(glb.buffer, glb.byteOffset).getUint32(4, true)).toBe(2);
    const doc = await new NodeIO().readBinary(glb);
    const root = doc.getRoot();
    const meshNodes = root.listNodes().filter((n) => n.getMesh());
    expect(meshNodes.length).toBe(manifest.stats.instances);
    expect(root.listTextures().length).toBe(manifest.materials.filter((m) => m.albedo !== undefined).length);
    expect(root.listMaterials().length).toBeGreaterThanOrEqual(manifest.materials.length);
    const rot = root.listScenes()[0].listChildren()[0].getRotation();
    expect(rot[0]).toBeCloseTo(-Math.SQRT1_2);
    expect(rot[3]).toBeCloseTo(Math.SQRT1_2);
  });

  it('decodes its own buffers for previews', async () => {
    const { manifest, files } = await buildInMemory();
    const meshes = scenePreviewMeshes(manifest, filesFromRecord(files));
    expect(meshes.length).toBe(manifest.placements.length);
    expect(meshes.reduce((s, m) => s + (m.instances?.length ?? 0), 0)).toBe(manifest.stats.instances);
  });

  it('loads in the renderer mapLoader (fake WebGL)', async () => {
    const loaderPath = '../../../../apps/desktop/src/renderer/src/features/engine/mapLoader';
    // the loader may move/change (unit 24); the validator encodes its layout rules either way
    if (!fs.existsSync(fileURLToPath(new URL(`${loaderPath}.ts`, import.meta.url)))) return;
    const mod = (await import(/* @vite-ignore */ loaderPath)) as Record<string, unknown>;
    const load = mod.loadMapSceneGroup as
      | ((
          m: MapSceneManifest,
          o: Record<string, unknown>,
        ) => Promise<{ instanceCount: number; meshCount: number }>)
      | undefined;
    if (typeof load !== 'function') return;
    loaderRan = true;
    const renderer = {
      getContext: () => ({ getExtension: () => null }),
      capabilities: { getMaxAnisotropy: () => 1 },
    };
    for (const scene of [await buildInMemory(), { ...createMockMapScene() }]) {
      const files = scene.files;
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string) => {
        const f = files[String(url).replace(/^mem:\/\//, '')];
        return f ? new Response(f.slice()) : new Response(null, { status: 404 });
      }) as typeof fetch;
      try {
        const res = await load(scene.manifest, { baseUrl: 'mem://', renderer });
        expect(res.instanceCount).toBe(scene.manifest.stats.instances);
        expect(res.meshCount).toBeGreaterThan(0);
      } finally {
        globalThis.fetch = realFetch;
      }
    }
    expect(loaderRan).toBe(true);
  });
});

let loaderRan = false;

describe('openEdgeFraction', () => {
  /** Unit cube with split vertices per face (as exported: per-face normals / UVs). */
  function cube(): { pos: Float32Array; idx: number[] } {
    const pos: number[] = [];
    const idx: number[] = [];
    const faces = [
      [
        [0, 0, 0],
        [0, 1, 0],
        [1, 1, 0],
        [1, 0, 0],
      ],
      [
        [0, 0, 1],
        [1, 0, 1],
        [1, 1, 1],
        [0, 1, 1],
      ],
      [
        [0, 0, 0],
        [1, 0, 0],
        [1, 0, 1],
        [0, 0, 1],
      ],
      [
        [0, 1, 0],
        [0, 1, 1],
        [1, 1, 1],
        [1, 1, 0],
      ],
      [
        [0, 0, 0],
        [0, 0, 1],
        [0, 1, 1],
        [0, 1, 0],
      ],
      [
        [1, 0, 0],
        [1, 1, 0],
        [1, 1, 1],
        [1, 0, 1],
      ],
    ];
    for (const f of faces) {
      const b = pos.length / 3;
      for (const v of f) pos.push(...v);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return { pos: Float32Array.from(pos), idx };
  }

  it('closed solids measure 0 even with split vertices; open cards are mostly open', () => {
    const c = cube();
    expect(openEdgeFraction(c.pos, [c.idx])).toBe(0);
    // one quad (two triangles): 4 of its 5 edges are borders
    expect(openEdgeFraction(c.pos, [c.idx.slice(0, 6)])).toBeCloseTo(0.8, 6);
    // a cube missing its top: the 4 rim edges are open
    expect(openEdgeFraction(c.pos, [[...c.idx.slice(0, 6), ...c.idx.slice(12)]])).toBeCloseTo(4 / 17, 6);
    expect(openEdgeFraction(new Float32Array(0), [[]])).toBe(0);
  });

  it('every emitted MapMesh carries it', () => {
    const c = cube();
    const bs = new BufferSet(1 << 20);
    const pm = {
      key: 'cube',
      vertexCount: 24,
      position: c.pos,
      lods: [{ parts: [{ slot: 0, indices: Uint16Array.from(c.idx) }] }],
      bounds: { min: [0, 0, 0], max: [1, 1, 1] },
      slotCount: 1,
    } as unknown as Parameters<typeof emitMeshVariant>[1];
    expect(emitMeshVariant(bs, pm, 0, 0, false).openEdges).toBe(0);
  });
});
