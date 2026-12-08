/** Real-data checks (R6_REAL=1): Clubhouse material chain, tier assembly, resolution sweep. */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { formatReport } from './formats';
import { readMaterial, readTextureMap } from './index';
import { collectMapMaterials, sweepMaterials } from './sweep';
import { decodeTextureData, mipForSize } from './texture';

const env = testEnv();
const CLUBHOUSE = '407193663917';

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('materials (real Clubhouse)', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('resolves the documented material → spec → TextureMap chain', async () => {
    const def = await readMaterial(forge, 0x0bf0ad84f2n);
    expect(def?.albedo).toBe(0x0bf0ad84e1n);
    expect(def?.normal).toBe(0x0bf0ad8504n);
    expect(def?.spec).toBe(0x0bf0ad84ffn);
    expect(def?.alphaMode).toBe('opaque');
  });

  it('assembles tiers into a contiguous mip chain (BC5 normal, sRGB BC1 albedo)', async () => {
    // the highest tier stored differs per build (tier 4 / 1024 px on the build this was measured on, tier 2 /
    // 512 px on Y11S3.3): check the chain, not the size
    const n4 = await readTextureMap(forge, 0x0bf0ad8504n, 4);
    expect(n4).toMatchObject({ format: 'bc5', srgb: false });
    expect(n4?.width).toBe(n4?.height);
    expect(n4?.width).toBeGreaterThanOrEqual(512);
    expect(n4?.mips).toHaveLength(Math.log2(n4?.width ?? 1) + 1);
    const n0 = await readTextureMap(forge, 0x0bf0ad8504n, 0);
    expect(n0).toMatchObject({ width: 128, tier: 0 });
    expect(n0?.mips).toHaveLength(8);
    const a = await readTextureMap(forge, 0x0bf0ad84e1n, 2);
    expect(a).toMatchObject({ format: 'bc1', width: 512, tier: 1, srgb: true });
    // the decoded normal map is a tangent-space normal map: Z ≈ 1, X/Y ≈ 0
    const img = await decodeTextureData(
      n4 as NonNullable<typeof n4>,
      mipForSize(n4 as NonNullable<typeof n4>, 128),
    );
    let r = 0;
    let b = 0;
    const px = (img?.width ?? 0) * (img?.height ?? 0);
    for (let i = 0; i < px; i++) {
      r += img?.rgba[i * 4] ?? 0;
      b += img?.rgba[i * 4 + 2] ?? 0;
    }
    expect(Math.abs(r / px - 128)).toBeLessThan(24);
    expect(b / px).toBeGreaterThan(200);
  });

  it('classifies decals, glass and cut-outs', async () => {
    expect(await readMaterial(forge, 0x0c8984e5c7n)).toMatchObject({ hint: 'decal', alphaMode: 'mask' });
    expect(await readMaterial(forge, 0x10def024cdn)).toMatchObject({ hint: 'glass', alphaMode: 'blend' });
    expect(await readMaterial(forge, 0x010b9ead70n)).toMatchObject({ alphaMode: 'mask', doubleSided: true });
  });

  it('≥ 90 % of Clubhouse materials resolve an albedo; normals are BC5', async () => {
    const mm = await collectMapMaterials(forge, CLUBHOUSE);
    expect(mm.uids.length).toBeGreaterThan(400);
    formatReport.clear();
    const s = await sweepMaterials(forge, mm.uids);
    const real = s.total - s.notMaterial;
    console.log(
      `clubhouse: ${real} materials, albedo ${s.albedo} (+${s.albedoFromEmissive} emissive), colour-only ${s.colourOnly}, ${s.textureMaps} maps, ${s.ms} ms; u16 sub-index bug ${JSON.stringify(s.subIndexBug)}`,
    );
    expect(s.albedo / real).toBeGreaterThanOrEqual(0.9);
    // Same rate over the materials untouched by the core u16 sub-index bug (counted separately).
    const b = s.subIndexBug;
    expect((s.albedo - b.materialsWithAlbedo) / (real - b.materials)).toBeGreaterThanOrEqual(0.9);
    expect(b.recovered).toBe(b.reads);
    const normals = s.formatsByRole.normal ?? {};
    const total = Object.values(normals).reduce((a, b) => a + b, 0);
    expect((normals.bc5 ?? 0) / total).toBeGreaterThan(0.95);
    expect(s.records.unresolvedSpecs).toBe(0);
  }, 120_000);
});
