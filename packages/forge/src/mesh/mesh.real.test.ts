/** Real-install mesh checks (R6_REAL=1; read-only; bounded sweeps). */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { decodeMeshSync } from './index';
import { isMeshBankForge, listMeshUids, spread, sweepMeshes } from './sweep';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real meshes', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
      cacheBytes: 128 << 20,
    });
  });
  afterAll(() => forge?.close());

  it('lists the mesh banks (~81k unique CompiledMeshObjects in 20 forges)', () => {
    expect(forge.index.forges.filter((f) => isMeshBankForge(f.name)).length).toBeGreaterThanOrEqual(15);
    expect(listMeshUids(forge.index).length).toBeGreaterThan(60_000);
  });

  it('sweeps 3,000 meshes spread over all banks: 0 failures, 0 out-of-range indices, known layouts', () => {
    const uids = spread(listMeshUids(forge.index), 3000);
    const s = sweepMeshes(forge, uids);
    expect(s.decoded).toBe(uids.length);
    expect(s.failed).toEqual({});
    expect(s.uidMismatch).toBe(0);
    expect(s.badOutputMeshes).toBe(0);
    expect(s.outOfRangeTriangles).toBe(0);
    expect(s.islandRangeViolations).toBe(0);
    expect(s.unknownLayouts).toEqual({});
    expect(s.nonFiniteBounds).toBe(0);
    expect(s.weightSumErrors).toBe(0);
    expect(Object.keys(s.strides).every((k) => ['24', '36', '40', '44', '92'].includes(k))).toBe(true);
    expect(s.lod0Triangles).toBeGreaterThan(1_000_000);
  }, 180_000);

  it('Thermite body geometry 0xF1318FA82: skinned, ≤ 103 bones, unit normals, normalised weights', () => {
    const m = decodeMeshSync(forge, 0xf1318fa82n);
    expect(m).toBeDefined();
    if (!m) return;
    expect(m.info.layout).toBe('skin4');
    expect(m.lods.length).toBeGreaterThanOrEqual(1);
    expect(m.info.outOfRangeTriangles).toBe(0);
    expect(m.info.paletteMisses).toBe(0);
    let maxJ = 0;
    for (let i = 0; i < m.vertexCount; i++) {
      const w = m.weights!;
      expect(Math.abs(w[i * 4] + w[i * 4 + 1] + w[i * 4 + 2] + w[i * 4 + 3] - 1)).toBeLessThan(0.01);
      for (let c = 0; c < 4; c++) if (w[i * 4 + c] > 0) maxJ = Math.max(maxJ, m.joints![i * 4 + c]);
      const n = m.normals!;
      expect(Math.abs(Math.hypot(n[i * 3], n[i * 3 + 1], n[i * 3 + 2]) - 1)).toBeLessThan(0.02);
    }
    expect(maxJ).toBeLessThan(103);
    // headless A-pose body, feet at z≈0, +Y forward
    expect(m.bounds.min[2]).toBeGreaterThan(-0.05);
    expect(m.bounds.max[2]).toBeGreaterThan(1.5);
    expect(m.bounds.max[2]).toBeLessThan(1.9);
    expect(m.bounds.max[0]).toBeGreaterThan(0.45);
  });

  it('weapon geometry 0x53984EB76: 4-bone skinned, 0.5–1.0 m long', () => {
    const m = decodeMeshSync(forge, 0x53984eb76n);
    expect(m?.info.palettes?.[0].length).toBe(4);
    const len = m ? Math.max(...m.bounds.max.map((x, k) => x - m.bounds.min[k])) : 0;
    expect(len).toBeGreaterThan(0.5);
    expect(len).toBeLessThan(1.0);
  });

  it('a > 65,535-vertex map mesh resolves its per-island index offsets', () => {
    const m = decodeMeshSync(forge, 29355593988n, { maxLods: 1 });
    expect(m?.vertexCount).toBeGreaterThan(65_535);
    expect(m?.info.islands.some((s) => s.indexOffset > 0)).toBe(true);
    expect(m?.info.islandRangeViolations).toBe(0);
    expect(Math.max(...(m?.indices ?? [0]))).toBeGreaterThan(65_535);
  });

  it('returns undefined for non-mesh uids (World resource)', () => {
    expect(decodeMeshSync(forge, 407193663917n)).toBeUndefined();
  });
});
