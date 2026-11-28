/**
 * Real-data tests (R6_REAL=1) for unit 39: the operators of the Outback round get real textured
 * materials (remap tables, default weapon skins, layer / legacy tints), measured per operator.
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { readSub } from './forgeRead';
import { buildCharacter, type CharacterBuildInfo, readMaterialLayers } from './index';
import { collectMaterialRemaps, defaultWeaponSkin } from './layers';
import { collectModel, resolveOperator, SLOT } from './resolve';

/** The ten-player Outback round (R02) uses these nine operators. */
const OUTBACK: Record<string, string> = {
  '423855921': 'Ash',
  '423855929': 'Thermite',
  '161356251753': 'Gridlock',
  '350237867': 'Blitz',
  '399508304766': 'Tubarão',
  '445003708808': 'Noor',
  '42095194492': 'Maestro',
  '38576460310': 'Ela',
  '423855857': 'Mute',
};

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('character looks (real game data)', () => {
  let forge: Forge;
  const out = path.join(scratchDir('39'), 'real-test');
  const ctx = (): JobContext => ({
    forge,
    cacheDir: out,
    jobId: 'test',
    kind: 'characters',
    force: true,
    textureTier: 2,
    progress: () => {},
    log: () => {},
  });

  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.reader.close());

  it('Thermite: ID materials remap to real layered materials; weapons get their default skin', async () => {
    const op = resolveOperator(forge, '423855929');
    const body = op?.items.find((i) => i.slot === SLOT.body);
    const model = collectModel(forge, body?.groups[0] ?? []);
    const remap = collectMaterialRemaps(forge, model.containers).map;
    const used = model.bindings.flatMap((b) => b.materialUids);
    // all but the slots that bind a real material directly (one on Thermite)
    expect(used.filter((u) => remap.has(u)).length).toBeGreaterThanOrEqual(used.length - 1);
    const layered = [...remap.values()]
      .map((u) => readMaterialLayers(forge, u))
      .filter((l) => l?.layers.length);
    expect(layered.length).toBeGreaterThan(0);
    expect(layered.some((l) => l?.knownHashes)).toBe(true);
    const gun = op?.items.find((i) => i.slot === SLOT.primary);
    const skin = gun && defaultWeaponSkin(forge, gun.itemUid);
    expect(skin?.materials.length).toBeGreaterThan(0);
    expect(skin && readSub(forge, skin.skin)).toBeDefined();
  });

  it('Mute (launch-era, class 15): every body material carries a legacy tint pair', () => {
    const op = resolveOperator(forge, '423855857');
    const body = op?.items.find((i) => i.slot === SLOT.body);
    const model = collectModel(forge, body?.groups[0] ?? []);
    const remap = collectMaterialRemaps(forge, model.containers).map;
    const real = [...new Set(model.bindings.flatMap((b) => b.materialUids).map((u) => remap.get(u) ?? u))];
    const legacy = real.map((u) => readMaterialLayers(forge, u)?.legacy).filter(Boolean);
    expect(legacy.length).toBe(real.length);
  });

  it('builds the nine Outback operators with real textures on ≥ 90 % of their materials', async () => {
    const rows: string[] = [];
    let real = 0;
    let total = 0;
    for (const [hero, name] of Object.entries(OUTBACK)) {
      await buildCharacter(ctx(), hero, { previews: false });
      const info = JSON.parse(
        fs.readFileSync(path.join(out, 'characters', hero, 'build.json'), 'utf8'),
      ) as CharacterBuildInfo;
      const m = info.materials;
      expect(m?.materials).toBeGreaterThan(0);
      const frac = (m?.real ?? 0) / (m?.materials ?? 1);
      rows.push(
        `${name.padEnd(9)} real ${m?.real}/${m?.materials} (${(100 * frac).toFixed(0)} %) remapped ${m?.remapped} skinned ${m?.skinned} layered ${m?.layered}`,
      );
      expect(frac).toBeGreaterThanOrEqual(0.85);
      real += m?.real ?? 0;
      total += m?.materials ?? 0;
    }
    console.log(`character materials with real textures (unit 39):\n  ${rows.join('\n  ')}`);
    expect(real / total).toBeGreaterThanOrEqual(0.9);
  }, 300_000);
});
