/**
 * R6_REAL=1 (unit 85): equipped weapon skins of a Y11S3 round (Match-2026-11-22_15-47-23 R01, player 0's K1A
 * and SMG-12) → AttachmentAssets built with `<uid>-<skin>` keys. Outputs go to %TEMP%/r6-e2e/85/real.
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { buildAttachment } from './build';
import { readEquippedSkin, weaponPartSkin } from './skin';

const env = testEnv();
/** Player 0's K1A: equipped skin record, weapon part (version 1, with a dressing mesh) and attachments. */
const K1A_SKIN = '279656843158';
const K1A_PART = '397746883662';
const K1A_PARTS = {
  barrel: '238373620827',
  grip: '238373620831',
  magazine: '238373620840',
  sight: '238373620823',
  underBarrel: '238373620834',
};

describe.runIf(env.real && env.hasOodle && env.hasForgeIndex)(
  'equipped weapon skins (real game data)',
  () => {
    let forge: Forge;
    const out = path.join(scratchDir('85'), 'real');
    const ctx = (): JobContext => ({
      forge,
      cacheDir: out,
      jobId: 'test',
      kind: 'attachments',
      force: true,
      textureTier: 2,
      progress: () => undefined,
      log: (m) => console.log(`[85] ${m}`),
    });
    beforeAll(async () => {
      forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
    }, 300_000);
    afterAll(() => forge?.close());

    it('reads the equipped skin: one weapon skin in every role slot', () => {
      const eq = readEquippedSkin(forge, BigInt(K1A_SKIN));
      expect(eq).toBeDefined();
      expect(new Set(Object.values(eq?.slots ?? {}))).toEqual(new Set([279656884831n]));
    });

    it("the weapon part carries the body's skin material and a dressing mesh", async () => {
      const part = weaponPartSkin(forge, BigInt(K1A_PART));
      expect(part?.materials.map(String)).toEqual(['397746883687', '397746883820']);
      expect(part?.dressing?.bindings.length).toBe(1);
      const a = await buildAttachment(ctx(), `${K1A_PART}-${K1A_SKIN}`);
      expect(a.uid).toBe(K1A_PART);
      expect(a.equippedSkin).toMatchObject({ record: K1A_SKIN, applied: '397746883689', dressing: 1 });
      expect(a.model?.primitives).toBe(2);
      expect(fs.existsSync(path.join(out, 'attachments', `${K1A_PART}-${K1A_SKIN}`, 'model.glb'))).toBe(true);
      // the default-skin build of the same part has no dressing
      const plain = await buildAttachment(ctx(), K1A_PART);
      expect(plain.equippedSkin).toBeUndefined();
      expect(plain.model?.primitives).toBe(1);
    }, 120_000);

    it('every K1A attachment takes its child skin of the equipped weapon skin', async () => {
      for (const [role, uid] of Object.entries(K1A_PARTS)) {
        const a = await buildAttachment(ctx(), `${uid}-${K1A_SKIN}`);
        expect(a.role).toBe(role);
        expect(a.equippedSkin?.weaponSkin).toBe('279656884831');
        expect(a.equippedSkin?.applied).toBeDefined();
        expect(a.model?.skin).toBe(a.equippedSkin?.applied);
      }
    }, 300_000);

    it('a version-0 weapon part keeps the default body (its appearance is not installed)', async () => {
      // player 4's D-50 with a universal skin
      const a = await buildAttachment(ctx(), '246545426570-360615878281');
      expect(a.role).toBe('weapon');
      expect(a.equippedSkin?.missing).toBe('part');
      expect(a.model).toBeDefined();
    }, 120_000);
  },
);
