/**
 * R6_REAL=1 (unit 55): known loadout attachment uids of the Outback reference round → AttachmentAsset + GLB
 * from the installed game. Outputs go to %TEMP%/r6-e2e/55/real; nothing is written to the game folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { buildAttachment } from './build';

const env = testEnv();

describe.runIf(env.real && env.hasOodle && env.hasForgeIndex)('attachments (real game data)', () => {
  let forge: Forge;
  const out = path.join(scratchDir('55'), 'real');
  const ctx = (): JobContext => ({
    forge,
    cacheDir: out,
    jobId: 'test',
    kind: 'attachments',
    force: true,
    textureTier: 2,
    progress: () => undefined,
    log: (m) => console.log(`[55] ${m}`),
  });
  beforeAll(async () => {
    forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
  }, 300_000);
  afterAll(() => forge?.close());

  it('EosHolo: lens windows, red collimated reticle, aim on the reticle', async () => {
    const a = await buildAttachment(ctx(), '238373620560');
    expect(a.role).toBe('sight');
    expect(a.name).toBe('EosHolo');
    expect(a.mount).toBe('7C0ED6ED');
    expect(a.sight?.category).toBe('nonMagnifying');
    expect(a.sight?.magnification).toBe(1);
    expect(a.sight?.aim?.[2]).toBeCloseTo(0.0438, 3);
    expect(a.sight?.lenses.map((l) => l.side).sort()).toEqual(['front', 'rear']);
    const r = a.sight?.reticles[0];
    expect(r?.color).toEqual([1, 0, 0]);
    // the aim node sits on the reticle quad
    expect(Math.abs((r?.center[2] ?? 0) - (a.sight?.aim?.[2] ?? 1))).toBeLessThan(0.002);
    expect(a.model?.skin).toBeDefined();
    expect(fs.existsSync(path.join(out, 'attachments', '238373620560', 'model.glb'))).toBe(true);
  }, 120_000);

  it('SCOPE 2.5x B: magnifying, two reticle passes, eyepiece and objective', async () => {
    const a = await buildAttachment(ctx(), '403332439097');
    expect(a.sight?.category).toBe('magnifying');
    expect(a.sight?.magnification).toBe(2.5);
    expect(a.sight?.reticles.map((r) => r.alphaCutoff > 0).sort()).toEqual([false, true]);
    const rear = a.sight?.lenses.find((l) => l.side === 'rear');
    const front = a.sight?.lenses.find((l) => l.side === 'front');
    expect(rear && front && front.center[1] - rear.center[1]).toBeGreaterThan(0.1);
  }, 120_000);

  it('Reflex is green; suppressor mounts on the barrel socket with a muzzle node', async () => {
    const reflex = await buildAttachment(ctx(), '238373621101');
    expect(reflex.sight?.reticles[0]?.color[1]).toBeGreaterThan(0.9);
    const sup = await buildAttachment(ctx(), '238373621081');
    expect(sup.role).toBe('barrel');
    expect(sup.name).toBe('Suppressor');
    expect(sup.mount).toBe('A0DF02C8');
    expect(sup.nodes?.['092BA12D']).toBeDefined();
  }, 120_000);

  it('the replay weapon carries its sockets; pistols their iron aim', async () => {
    const rifle = await buildAttachment(ctx(), '445716566863');
    expect(rifle.role).toBe('weapon');
    expect(rifle.weapon?.sockets['7C0ED6ED']).toBeDefined();
    expect(rifle.weapon?.sockets.A0DF02C8).toBeDefined();
    const pistol = await buildAttachment(ctx(), '309301426516');
    expect(pistol.weapon?.ironAim?.[2]).toBeGreaterThan(0.05);
    const none = await buildAttachment(ctx(), '238373620242');
    expect(none.none).toBe(true);
    expect(none.model).toBeUndefined();
  }, 120_000);
});
