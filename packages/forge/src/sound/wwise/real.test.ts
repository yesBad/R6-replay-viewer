/**
 * Real-data sweep (opt-in: R6_REAL=1). Reads the installed soundbank forges (never writes there):
 * every HIRC object of every bank must parse to its declared size; weapon fire and named events must
 * resolve to media (sound.md §7 "Wwise (16)").
 */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WwiseBank } from '../../contracts';
import { type Forge, openForge } from '../../core/forge';
import { checkBank, type ParsedBank } from './bank';
import { loadBanks, readBank, scanBankRefs } from './banks';
import { HIRC, PLUGIN } from './hirc';
import { wwiseId } from './names';
import { resolveEvent, resolveEventTree } from './resolve';
import './types';

const env = testEnv();
const run = env.real && env.hasOodle && env.hasForgeIndex;

describe.skipIf(!run)('wwise on the real install (R6_REAL=1)', () => {
  let forge: Forge;
  let banks: Map<number, ParsedBank>;

  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    banks = loadBanks(forge);
  }, 300_000);
  afterAll(() => forge?.close());

  it('parses all 654 banks with 0 size mismatches', () => {
    const refs = scanBankRefs(forge);
    expect(refs.length).toBe(654);
    let objects = 0;
    let mismatched = 0;
    let skipped = 0;
    const sounds = { total: 0 };
    for (const ref of refs) {
      const bank = readBank(forge, ref.uid);
      expect(bank, `bank ${ref.id}`).toBeDefined();
      if (!bank) continue;
      expect(bank.version).toBe(154);
      const c = checkBank(bank, 3);
      objects += c.objects;
      for (const [t, v] of Object.entries(c.byType)) {
        mismatched += v.mismatched;
        skipped += v.skipped;
        if (+t === HIRC.Sound) sounds.total += v.total;
      }
      expect(c.mismatches, `bank ${ref.id}`).toEqual([]);
    }
    expect(mismatched).toBe(0);
    expect(objects).toBeGreaterThan(390_000);
    expect(sounds.total).toBeGreaterThan(180_000);
    // only AudioDevice (4 objects) has no body parser
    expect(skipped).toBeLessThanOrEqual(4);
  }, 300_000);

  it('AK-12 fire events resolve to PCM + gunfire PLUG media', () => {
    const map: Map<number, WwiseBank> = banks;
    const ak = wwiseId('BNK_S_W_Assault_AK12');
    expect(ak).toBe(712306394);
    const ev = resolveEventTree(map, 172843064, { bankId: ak });
    expect(ev.bankId).toBe(ak);
    expect(ev.actions[0].tree?.kind).toBe('layer');
    const plug = ev.voices.filter((v) => v.pluginId === PLUGIN.UbiGunfire && v.mediaId);
    const pcm = ev.voices.filter((v) => v.pluginId === PLUGIN.Pcm);
    expect(plug.length).toBeGreaterThan(0);
    expect(pcm.length).toBe(2);
    expect(plug[0].pluginName).toMatch(/S_W_Player_Shot_Assault_AK12/);
    // NPC (3rd-person) auto fire: a single gunfire plugin sound per event
    const bank = banks.get(ak);
    const npc = (bank?.events ?? [])
      .map((e) => resolveEvent(map, e, { bankId: ak }))
      .filter((vs) => vs.some((v) => /S_W_NPC_Shot_Assault_AK12\.L\.wav/.test(v.pluginName ?? '')));
    expect(npc.length).toBe(1);
    expect(npc[0][0].mediaId).toBeGreaterThan(0);
  });

  it('weapon banks: every BNK_S_W_* fire event set has media', () => {
    let weaponBanks = 0;
    let withPlug = 0;
    for (const name of ['BNK_S_W_Assault_RemingtonR4', 'BNK_S_W_Marksmen_MK14EBR', 'BNK_S_W_SMG_MP5']) {
      const id = wwiseId(name);
      const bank = banks.get(id);
      expect(bank, name).toBeDefined();
      if (!bank) continue;
      weaponBanks++;
      const all = bank.events.flatMap((e) => resolveEvent(banks, e, { bankId: id }));
      expect(all.length, name).toBeGreaterThan(0);
      if (all.some((v) => v.pluginId === PLUGIN.UbiGunfire && v.mediaId)) withPlug++;
    }
    expect(weaponBanks).toBe(3);
    expect(withPlug).toBeGreaterThanOrEqual(2); // R4-C and MP5 are automatic
  });

  it('named events resolve to media (frag explosion, drone engine, countdown beep)', () => {
    for (const name of [
      'Play_S_G_Grenade_Frag_Explo',
      'Play_S_G_GDrone_Engine',
      'Play_S_Menu_MP_CountdownBeep',
    ]) {
      const v = resolveEvent(banks, wwiseId(name));
      expect(v.length, name).toBeGreaterThan(0);
      expect(
        v.every((x) => x.mediaId > 0),
        name,
      ).toBe(true);
    }
    const drone = resolveEvent(banks, wwiseId('Play_S_G_GDrone_Engine'));
    expect(drone.some((v) => v.loop)).toBe(true);
  });
});
