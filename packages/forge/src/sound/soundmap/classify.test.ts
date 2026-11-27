import { describe, expect, it } from 'vitest';
import { classifyWeaponBank, GUNFIRE_PLUGIN_ID, idFamilies, orderFamily } from './classify';
import { fnv1Lower } from './fnv';
import type { ContainerKind, SoundBankInfo, SoundEventInfo, SoundVoiceInfo } from './provider';
import { buildVariants } from './variants';

let cid = 1;
function v(mediaId: number, o: Partial<SoundVoiceInfo> = {}): SoundVoiceInfo {
  return {
    mediaId,
    kind: 'pcm',
    channels: 1,
    gainDb: 0,
    pitchCents: 0,
    delayMs: 0,
    loop: false,
    durationSec: 0.4,
    ...o,
  };
}
function under(kind: ContainerKind, voices: SoundVoiceInfo[]): SoundVoiceInfo[] {
  const c = { id: cid++, kind };
  return voices.map((x) => ({ ...x, path: [c, ...(x.path ?? [])] }));
}
const plug = (o: Partial<SoundVoiceInfo> = {}) =>
  v(5000 + cid++, { kind: 'plug', plugin: { id: GUNFIRE_PLUGIN_ID }, ...o });
const ev = (id: number, voices: SoundVoiceInfo[]): SoundEventInfo => ({ id, voices });
const bank = (events: SoundEventInfo[]): SoundBankInfo => ({ id: 1, name: 'BNK_S_W_Test', events });

describe('weapon bank classifier (structure fixtures)', () => {
  it('classifies an AK-12-shaped bank (sound.md §3)', () => {
    // 1P event 172843064 → Layer [3-ch PCM 0.96 s, 3-ch PCM 0.94 s, gunfire plugin]
    const reloadIds = Array.from({ length: 9 }, (_, i) => fnv1Lower(`Play_W_AK12_Reload_${i + 1}`));
    const b = bank([
      ev(
        172843064,
        under('layer', [
          v(1, { channels: 3, durationSec: 0.96 }),
          v(2, { channels: 3, durationSec: 0.94 }),
          plug({
            channels: 3,
            plugin: { id: GUNFIRE_PLUGIN_ID, name: 'S_W_Player_Shot_Assault_AK12.L.wav' },
          }),
        ]),
      ),
      ev(390526582, [plug({ plugin: { id: GUNFIRE_PLUGIN_ID, name: 'S_W_NPC_Shot_Assault_AK12.L.wav' } })]),
      ev(1694476542, [
        plug({ gainDb: -6, plugin: { id: GUNFIRE_PLUGIN_ID, name: 'S_W_NPC_Shot_Assault_AK12_Sil.L.wav' } }),
      ]),
      ev(1896248591, under('random', [v(10), v(11), v(12), v(13)])),
      ...[...reloadIds].reverse().map((id, i) => ev(id, [v(100 + i, { durationSec: 0.6 + i * 0.08 })])),
      ev(3290709770, [v(20, { channels: 2, durationSec: 5 })]),
    ]);
    const c = classifyWeaponBank(b);
    expect(c.roles.playerAuto).toBe(172843064);
    expect(c.roles.npcAuto).toBe(390526582);
    expect(c.roles.npcSilencedAuto).toBe(1694476542);
    expect(c.roles.npcSingle).toBe(1896248591);
    expect(c.reload).toEqual(reloadIds);
    expect(c.other).toEqual([3290709770]);
    expect(c.identifiable).toBe(true);
  });

  it('falls back to PLUG channels when the plugin names are unknown', () => {
    const c = classifyWeaponBank(
      bank([
        ev(10, [plug({ channels: 1 })]),
        ev(20, [plug({ channels: 3 })]),
        ev(30, [plug({ channels: 1, gainDb: -9 })]),
      ]),
    );
    expect(c.roles.npcAuto).toBe(10);
    expect(c.roles.playerAuto).toBe(20);
    expect(c.roles.npcSilencedAuto).toBe(30);
  });

  it('picks the quieter single-shot twin as suppressed (then the shorter one)', () => {
    const loud = ev(1 << 20, under('random', [v(1), v(2), v(3)]));
    const quiet = ev(2 << 20, under('random', [v(4, { gainDb: -6 }), v(5, { gainDb: -6 })]));
    const c = classifyWeaponBank(bank([quiet, loud, ev(3 << 20, [v(6, { channels: 3 })])]));
    expect(c.roles.npcSingle).toBe(loud.id);
    expect(c.roles.npcSilencedSingle).toBe(quiet.id);
    expect(c.roles.playerSingle).toBe(3 << 20);

    const long = ev(4 << 20, under('random', [v(1, { durationSec: 1.2 }), v(2, { durationSec: 1.1 })]));
    const short = ev(5 << 20, under('random', [v(3, { durationSec: 0.3 }), v(4, { durationSec: 0.3 })]));
    const c2 = classifyWeaponBank(bank([short, long]));
    expect(c2.roles.npcSingle).toBe(long.id);
    expect(c2.roles.npcSilencedSingle).toBe(short.id);
  });

  it('does not call a family of long or multichannel clips a reload, nor a lone mono clip a shot', () => {
    const longs = [1, 2, 3].map((i) => ev(fnv1Lower(`Play_W_Long_${i}`), [v(i, { durationSec: 8 })]));
    const c = classifyWeaponBank(bank([...longs, ev(99 << 20, [v(9)])]));
    expect(c.reload).toEqual([]);
    expect(c.roles.npcSingle).toBeUndefined();
    expect(c.identifiable).toBe(false);
    expect(c.other).toHaveLength(4);
  });

  it('is unidentifiable without 3P fire (gadget-like bank)', () => {
    const c = classifyWeaponBank(bank([ev(1, [v(1, { channels: 2, durationSec: 2 })])]));
    expect(c.identifiable).toBe(false);
  });
});

describe('event id families', () => {
  it('groups FNV names that differ in the last character and orders them by suffix', () => {
    const names = ['A_Mag_Out_1', 'A_Mag_Out_2', 'A_Mag_Out_3', 'A_Mag_Out_4', 'A_Mag_Out_5'];
    const ids = names.map(fnv1Lower);
    const shuffled = [ids[3], ids[0], ids[4], ids[2], ids[1]];
    const fams = idFamilies([...shuffled, fnv1Lower('Something_Else')]);
    expect(fams).toHaveLength(1);
    expect(orderFamily(fams[0])).toEqual(ids);
  });
});

describe('variant builder', () => {
  it('expands random alternatives, default switch child and zipped layers', () => {
    const steps = under('switch', [...under('random', [v(1), v(2), v(3)]), ...under('random', [v(4), v(5)])]);
    const r = buildVariants(steps);
    expect(r.variants.map((x) => x.map((l) => l.mediaId))).toEqual([[1], [2], [3]]);
    expect(r.pick).toBe('random');

    const layered = under('layer', [...under('random', [v(1), v(2)]), v(9)]);
    expect(buildVariants(layered).variants.map((x) => x.map((l) => l.mediaId))).toEqual([
      [1, 9],
      [2, 9],
    ]);

    const single = buildVariants([v(7, { gainDb: -3.333, lpfHz: 1234.4 })]);
    expect(single.pick).toBe('first');
    expect(single.variants[0][0]).toMatchObject({ mediaId: 7, gainDb: -3.33, lpfHz: 1234 });
    expect(
      buildVariants(
        under(
          'random',
          Array.from({ length: 40 }, (_, i) => v(i)),
        ),
      ).variants,
    ).toHaveLength(16);
    expect(buildVariants(under('sequence', [v(1), v(2)])).pick).toBe('sequence');
    expect(buildVariants([]).variants).toEqual([]);
  });
});
