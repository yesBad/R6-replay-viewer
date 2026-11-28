/**
 * R6_REAL=1 (unit 36): known spawn resource uids of the corpus → GadgetAsset + GLB from the installed game.
 * Outputs (GLBs, previews) go to %TEMP%/r6-e2e/36/real; nothing is written to the game folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { buildGadget } from './build';
import { lookupGadgetInfo } from './index';

const env = testEnv();

/** uid, expected name / category, model-frame size range [min, max] of the largest extent (m). */
const KNOWN: [uid: string, name: RegExp, category: string, size: [number, number]][] = [
  ['407956311459', /Drone/, 'drone', [0.15, 0.45]],
  ['406076330092', /Barricade/, 'barricade', [1.0, 2.6]],
  ['406076330089', /Barricade/, 'barricade', [2.0, 3.0]],
  ['311807951223', /Defuser/, 'defuser', [0.15, 0.8]],
  ['417911065301', /Reinforcement/, 'reinforcement', [1.5, 3.5]],
  ['442272916686', /Frag Grenade/, 'grenade', [0.05, 0.25]],
];

describe.runIf(env.real && env.hasOodle && env.hasForgeIndex)('gadget models (real game data)', () => {
  let forge: Forge;
  const out = path.join(scratchDir('36'), 'real');
  beforeAll(async () => {
    forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
  }, 300_000);
  afterAll(() => forge?.close());

  it.each(KNOWN)(
    '%s → %s',
    async (uid, name, category, [lo, hi]) => {
      const t0 = performance.now();
      const a = await buildGadget(
        {
          forge,
          cacheDir: out,
          jobId: 'test',
          kind: 'gadgets',
          key: uid,
          force: true,
          textureTier: 2,
          progress: () => undefined,
          log: (m) => console.log(`[36] ${m}`),
        },
        uid,
        { previews: true },
      );
      const ms = performance.now() - t0;
      expect(a.error).toBeUndefined();
      expect(a.info.name).toMatch(name);
      expect(a.info.category).toBe(category);
      const m = a.model;
      expect(m).toBeDefined();
      if (!m) return;
      expect(m.triangles).toBeGreaterThan(100);
      expect(m.triangles).toBeLessThan(60_000);
      const ext = [0, 1, 2].map((k) => m.bounds.max[k] - m.bounds.min[k]);
      expect(Math.max(...ext)).toBeGreaterThan(lo);
      expect(Math.max(...ext)).toBeLessThan(hi);
      const glb = fs.readFileSync(path.join(out, 'gadgets', uid, 'model.glb'));
      expect(glb.subarray(0, 4).toString('latin1')).toBe('glTF');
      expect(fs.existsSync(path.join(out, 'gadgets', uid, 'preview.png'))).toBe(true);
      if (category === 'drone') expect(m.spin?.length ?? 0).toBeGreaterThanOrEqual(2);
      console.log(
        `[36] ${uid} ${a.info.name} ${m.triangles}t ${m.from}${m.skinned ? ' skinned' : ''} ext ${ext.map((v) => v.toFixed(2)).join('×')} m spin ${m.spin?.length ?? 0} — ${ms.toFixed(0)} ms`,
      );
      expect(ms).toBeLessThan(20_000);
    },
    120_000,
  );

  it('names without building (uid → name / category table)', () => {
    expect(lookupGadgetInfo(forge, '406076330092')).toMatchObject({
      name: 'Barricade',
      category: 'barricade',
    });
    expect(lookupGadgetInfo(forge, '0')).toMatchObject({ category: 'unknown', source: 'kind' });
    expect(lookupGadgetInfo(forge, '407956311459', { deviceKind: 'drone' }).category).toBe('drone');
  });
});
