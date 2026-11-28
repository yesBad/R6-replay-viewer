/**
 * Real-data checks (R6_REAL=1): the decal library built from the install. Writes the library and a
 * contact sheet of every textured definition to %TEMP%/r6-e2e/41/library (never to the game folder).
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { decodeTextureData } from '../material';
import { forgeDecalSource, readDecalLibrary, writeDecalLibraryDir } from './library';
import { DECAL_SEED_UIDS } from './seeds';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('decal library (real install)', () => {
  let forge: Forge;
  const out = scratchDir(path.join('41', 'library'));
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('resolves every seed definition to a decal material with textures', async () => {
    const lib = await writeDecalLibraryDir(forgeDecalSource(forge), out, { textureTier: 2 });
    fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(lib.stats, null, 1));
    const byUid = new Map(lib.defs.map((d) => [d.uid, d]));
    // the expansion finds the unused definitions next to the seeds (97 on Y11S3)
    expect(lib.defs.length).toBeGreaterThanOrEqual(DECAL_SEED_UIDS.length);
    let seedsTextured = 0;
    for (const s of DECAL_SEED_UIDS) {
      const d = byUid.get(s.toString());
      expect(d, s.toString(16)).toBeDefined();
      const m = d?.material !== undefined ? lib.materials[d.material] : undefined;
      if (m && (m.albedo !== undefined || m.mask !== undefined)) seedsTextured++;
    }
    expect(seedsTextured / DECAL_SEED_UIDS.length).toBeGreaterThanOrEqual(0.95);
    expect(lib.stats.unresolvedMaterials).toBe(0);
    // shapes measured on Y11S3
    expect(byUid.get(0x024d7f5f4an.toString())).toMatchObject({ atlas: [2, 2], tinted: false });
    expect(byUid.get(0x024d7f5f4an.toString())?.size).toBeCloseTo(0.06, 4);
    expect(byUid.get(0x03f51ceb4cn.toString())).toMatchObject({ size: 1, tinted: true, atlas: [2, 2] });
    expect(byUid.get(0x060e39e93en.toString())).toMatchObject({ size: 2, tinted: true, atlas: [1, 1] });
    // 512×256 texture: four 128×256 cells side by side
    expect(byUid.get(0x5863841728n.toString())).toMatchObject({ atlas: [4, 1] });
    expect(byUid.get(0x5d1f866913n.toString())?.fade).toEqual({ in: 0.25, hold: 1.25, out: 0.5 });
    const fmts = new Set(lib.textures.map((t) => t.format));
    expect([...fmts].every((f) => ['bc1', 'bc3', 'bc5', 'bc7', 'rgba8'].includes(f))).toBe(true);
    expect(lib.stats.textureBytes).toBeLessThan(64 << 20);
    expect(readDecalLibrary(out)?.defs.length).toBe(lib.defs.length);
  });

  it('writes a contact sheet of the textured definitions', async () => {
    const lib = readDecalLibrary(out);
    expect(lib).toBeDefined();
    if (!lib) return;
    const C = 96;
    const items = lib.defs.filter((d) => {
      const m = d.material !== undefined ? lib.materials[d.material] : undefined;
      return m && (m.albedo ?? m.mask) !== undefined;
    });
    const cols = 12;
    const png = new PNG({ width: cols * C, height: Math.ceil(items.length / cols) * C });
    png.data.fill(60);
    for (let i = 0; i < items.length; i++) {
      const m = lib.materials[items[i].material as number];
      const t = lib.textures[(m.albedo ?? m.mask) as number];
      const bytes = fs.readFileSync(path.join(out, 'decals', t.uri));
      const level = t.mips.findIndex((x) => Math.max(x.width, x.height) <= C * 2);
      const mip = level < 0 ? t.mips.length - 1 : level;
      const d = await decodeTextureData(
        {
          uid: 0n,
          tier: 0,
          format: t.format,
          width: t.width,
          height: t.height,
          srgb: t.srgb,
          data: bytes,
          mips: t.mips,
        },
        mip,
      );
      if (!d) continue;
      const ox = (i % cols) * C;
      const oy = Math.floor(i / cols) * C;
      for (let y = 0; y < C; y++)
        for (let x = 0; x < C; x++) {
          const s = (Math.floor((y * d.height) / C) * d.width + Math.floor((x * d.width) / C)) * 4;
          const o = ((oy + y) * png.width + ox + x) * 4;
          const bg = ((x >> 3) + (y >> 3)) & 1 ? 200 : 140;
          const a = (t.format === 'bc1' ? 255 : d.rgba[s + 3]) / 255;
          for (let c = 0; c < 3; c++) png.data[o + c] = Math.round(d.rgba[s + c] * a + bg * (1 - a));
          png.data[o + 3] = 255;
        }
    }
    const file = path.join(out, 'contact-sheet.png');
    fs.writeFileSync(file, PNG.sync.write(png));
    expect(fs.statSync(file).size).toBeGreaterThan(1000);
  });
});
