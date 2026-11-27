/**
 * THROWAWAY real-data probe (R6_REAL=1): until units 09–11 land, decode a few real stride-24
 * CompiledMeshObjects (map3d.md §2) with a minimal test-only reader, place them with synthetic
 * instances and run them through the MapScene builder, validator, GLB export and previews.
 * Outputs go to %TEMP%/r6-e2e/12/real-probe (never into the repo or the game folder).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MapSceneManifest } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodedMesh, MaterialDef, PlacementInstance } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { filesFromDir } from './files';
import { exportMapSceneGlb } from './glb';
import { buildMapSceneDetailed } from './index';
import { writeScenePreviews } from './preview';
import type { MapSceneSource } from './types';
import { validateMapScene } from './validate';

const env = testEnv();
const enabled = env.real && env.hasForgeIndex && env.hasOodle;

const COMPILED_MESH_OBJECT = 0xabeb2dfb;
const COMPILED_MESH = 0xfc9e1595;

/** Minimal stride-24 decoder (probe only — unit 10 owns the real one). */
function probeMesh(forge: Forge, uid: bigint): DecodedMesh | undefined {
  const r = forge.read(uid);
  if (!r || r.kind !== COMPILED_MESH_OBJECT) return undefined;
  const d = r.assetData;
  const at = r.at;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const u = (o: number) => dv.getUint32(at + o, true);
  if (u(24) !== COMPILED_MESH || u(40) !== 24) return undefined;
  const vbBytes = u(44);
  const ibBytes = u(48);
  const nv = vbBytes / 24;
  const nLods = u(80);
  const nIslands = u(88);
  if (!Number.isInteger(nv) || nLods < 1 || nLods > 8 || nIslands < 1 || nIslands > 64) return undefined;
  const vb = at + 108;
  const positions = new Float32Array(nv * 3);
  const normals = new Float32Array(nv * 3);
  const uv0 = new Float32Array(nv * 2);
  for (let i = 0; i < nv; i++) {
    const p = vb + i * 8;
    const s = dv.getInt16(p + 6, true);
    for (let c = 0; c < 3; c++) positions[i * 3 + c] = (dv.getInt16(p + c * 2, true) * s) / 32768;
    for (let c = 0; c < 3; c++) normals[i * 3 + c] = d[vb + 8 * nv + i * 4 + c] / 127.5 - 1;
  }
  const idxAt = vb + vbBytes;
  const indices = new Uint32Array(ibBytes / 2);
  for (let i = 0; i < indices.length; i++) indices[i] = dv.getUint16(idxAt + i * 2, true);
  const table = idxAt + ibBytes + u(52) + u(56) + u(60) + u(64);
  const lods: DecodedMesh['lods'] = [];
  for (let l = 0; l < nLods; l++) {
    const submeshes = [];
    for (let k = 0; k < nIslands; k++) {
      const rec = table + (l * nIslands + k) * 36;
      if (rec + 36 > d.length || dv.getUint32(rec, true) !== 3) return undefined;
      if (dv.getUint32(rec + 4, true) !== 0) return undefined; // vertexBase ≠ 0 not handled by the probe
      submeshes.push({
        start: dv.getUint32(rec + 12, true) * 64 * 3,
        count: dv.getUint32(rec + 16, true) * 64 * 3,
        slot: dv.getUint32(rec + 20, true),
      });
    }
    lods.push({ submeshes });
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nv; i++)
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], positions[i * 3 + c]);
      max[c] = Math.max(max[c], positions[i * 3 + c]);
    }
  return { uid, vertexCount: nv, positions, normals, uv0, indices, lods, bounds: { min, max } };
}

describe.skipIf(!enabled)('mapscene real-data probe (R6_REAL=1)', () => {
  it('builds a valid scene from real meshes', async () => {
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    try {
      const bank = forge.index.forgeIndexOf('datapc64_merged_bnk_mesh.forge');
      expect(bank).toBeGreaterThanOrEqual(0);
      const picked: DecodedMesh[] = [];
      for (const e of forge.index.entriesOfForge(bank)) {
        if (picked.length >= 3) break;
        const m = probeMesh(forge, forge.index.uidAt(e));
        if (!m || m.lods.length < 2 || m.vertexCount < 800 || m.vertexCount > 30000) continue;
        const size = m.bounds.max.map((v, i) => v - m.bounds.min[i]);
        if (Math.max(...size) < 1 || Math.max(...size) > 40) continue;
        if (new Set(m.lods[0].submeshes.map((s) => s.slot)).size < 2 && picked.length < 2) continue;
        picked.push(m);
      }
      expect(picked.length).toBe(3);
      const byUid = new Map(picked.map((m) => [m.uid, m]));

      // layout: mesh A ×4 props (one mirrored), mesh B ×2 static (merged), mesh C ×1 breakable
      const instances: PlacementInstance[] = [];
      let x = 0;
      let entity = 1n;
      const kinds: PlacementInstance['kind'][] = ['prop', 'static', 'breakable'];
      const counts = [4, 2, 1];
      picked.forEach((m, mi) => {
        const w = m.bounds.max[0] - m.bounds.min[0];
        const dpth = m.bounds.max[1] - m.bounds.min[1];
        const slots = Math.max(...m.lods.flatMap((l) => l.submeshes.map((s) => s.slot))) + 1;
        for (let i = 0; i < counts[mi]; i++) {
          const sx = mi === 0 && i === 3 ? -1 : 1;
          const tx = x - m.bounds.min[0] * sx + (sx < 0 ? w : 0);
          const matrix = Float32Array.from([
            sx,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            0,
            1,
            0,
            tx,
            i * (dpth + 1),
            -m.bounds.min[2],
            1,
          ]);
          instances.push({
            entityUid: entity++,
            matrix,
            meshUid: m.uid,
            materialUids: Array.from({ length: slots }, (_, s) => BigInt(1000 + mi * 10 + s)),
            kind: kinds[mi],
            breakableGroup: kinds[mi] === 'breakable' ? 7 : undefined,
          });
        }
        x += w + 2;
      });
      const palette: [number, number, number, number][] = [
        [0.75, 0.72, 0.66, 1],
        [0.55, 0.36, 0.25, 1],
        [0.35, 0.45, 0.6, 1],
      ];
      const source: MapSceneSource = {
        placements: async (worldId) => ({
          worldId,
          worldUid: BigInt(worldId),
          packageName: 'REAL_MESH_PROBE',
          forges: [],
          instances,
          bounds: { min: [0, 0, 0], max: [x, 10, 10] },
          stats: { entities: instances.length, placed: instances.length, unresolved: 0, breakableGroups: 1 },
        }),
        mesh: async (uid) => byUid.get(uid),
        material: async (uid): Promise<MaterialDef> => ({
          uid,
          color: palette[Number(uid % 10n) % 3],
          alphaMode: 'opaque',
        }),
        texture: async () => undefined,
      };
      const out = path.join(scratchDir('12'), 'real-probe');
      fs.rmSync(out, { recursive: true, force: true });
      const res = await buildMapSceneDetailed(
        {
          forge,
          cacheDir: out,
          jobId: 'probe',
          kind: 'mapScene',
          textureTier: 2,
          progress: () => {},
          log: () => {},
        },
        '900000000099',
        { source },
      );
      const files = filesFromDir(res.dir);
      const v = validateMapScene(res.manifest as MapSceneManifest, files);
      expect(v.errors).toEqual([]);
      expect(res.manifest.stats.instances).toBeGreaterThanOrEqual(5);
      expect(res.report?.mirroredInstances).toBe(1);
      expect(res.manifest.meshes.some((m) => m.lods.length >= 2)).toBe(true);
      console.log(
        `[probe] meshes ${picked.map((m) => `${m.uid}:${m.vertexCount}v/${m.lods.length}lod/${m.lods[0].submeshes.length}isl`).join(' ')}` +
          ` → tris ${res.manifest.stats.triangles}, degenerate dropped ${res.report?.degenerateTriangles}, chunks ${res.report?.mergedChunks}`,
      );
      fs.writeFileSync(path.join(out, 'probe.glb'), await exportMapSceneGlb(res.manifest, files));
      for (const f of writeScenePreviews(res.manifest, files, path.join(out, 'probe'), 768))
        expect(fs.existsSync(f)).toBe(true);
    } finally {
      forge.close();
    }
  });
});
