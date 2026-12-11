import { MOCK_PLUG_ID, type SoundMap } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildSoundMapFrom } from './build';
import { fnv1Lower } from './fnv';
import { createStaticProvider } from './provider';
import { ALL_CATEGORIES, CATEGORY_DEFAULTS } from './rules';
import { createSyntheticProvider, syntheticBanks } from './synthetic';

const BUILT_AT = '2026-01-01T00:00:00.000Z';

function refsOf(map: SoundMap): string[] {
  const ids: string[] = [];
  for (const list of Object.values(map.categories)) ids.push(...(list ?? []));
  for (const w of Object.values(map.weapons)) {
    ids.push(...(Object.values(w.npc).filter(Boolean) as string[]));
    ids.push(...(Object.values(w.player ?? {}).filter(Boolean) as string[]));
    ids.push(...(w.reload ?? []));
  }
  ids.push(...Object.values(map.ambienceByMap ?? {}));
  return ids;
}

describe('buildSoundMapFrom (synthetic install)', async () => {
  const map = await buildSoundMapFrom(createSyntheticProvider(), {
    builtAt: BUILT_AT,
    weaponHashes: [
      { hash: '111', name: 'R4-C' },
      { hash: '222', name: 'P226 MK 25' },
      { hash: '333', name: 'Not A Gun' },
    ],
  });

  it('lists every SoundCategory once (ALL_CATEGORIES matches the exhaustive defaults)', () => {
    expect(new Set(ALL_CATEGORIES).size).toBe(ALL_CATEGORIES.length);
    expect([...ALL_CATEGORIES].sort()).toEqual(Object.keys(CATEGORY_DEFAULTS).sort());
  });

  it('gives every SoundCategory at least one recipe', () => {
    for (const c of ALL_CATEGORIES) expect(map.categories[c]?.length ?? 0, c).toBeGreaterThan(0);
    expect(map.stats?.categories).toEqual({ covered: 41, total: 41, missing: [] });
  });

  it('only references recipes that exist and have playable layers', () => {
    for (const id of refsOf(map)) {
      const r = map.recipes[id];
      expect(r, id).toBeDefined();
      expect(r.variants.length, id).toBeGreaterThan(0);
      for (const v of r.variants) expect(v.length, id).toBeGreaterThan(0);
      expect(r.priority).toBeGreaterThanOrEqual(0);
      expect(r.priority).toBeLessThanOrEqual(100);
    }
  });

  it('uses named events first and records provenance', () => {
    const frag = map.recipes[map.categories['explosion.frag']?.[0] as string];
    expect(frag.source).toMatchObject({
      bankName: 'BNK_G_Grenade_Frag',
      eventId: fnv1Lower('Play_S_G_Grenade_Frag_Explo'),
      eventName: 'Play_S_G_Grenade_Frag_Explo',
      rule: 'named',
      confidence: 'high',
    });
    // the layer container plays both explosion layers together
    expect(frag.variants[0]).toHaveLength(2);
    expect(frag.bus).toBe('gadgets');
    expect(frag.attenuation?.maxDistance).toBe(120);
    const beep = map.recipes[map.categories['round.countdownBeep']?.[0] as string];
    expect(beep).toMatchObject({ bus: 'ui', spatial: false, category: 'round.countdownBeep' });
  });

  it('classifies weapons and wires PLUG auto fire with slices and cadence', () => {
    const m4 = map.weapons.m4;
    expect(m4).toMatchObject({ bankName: 'BNK_S_W_Assault_M4A1', name: 'M4', weaponClass: 'Assault' });
    expect(m4.npc.auto).toBe('weapon.m4.npc.auto');
    expect(m4.npc.silencedAuto).toBe('weapon.m4.npc.silenced.auto');
    expect(m4.npc.single).toBe('weapon.m4.npc.single');
    expect(m4.player?.auto).toBe('weapon.m4.player.auto');
    expect(m4.reload).toEqual(['weapon.m4.reload.1', 'weapon.m4.reload.2', 'weapon.m4.reload.3']);
    expect(m4.cadence).toBeCloseTo(0.08, 3);
    const auto = map.recipes['weapon.m4.npc.auto'];
    expect(auto.plug?.mediaId).toBe(MOCK_PLUG_ID);
    expect(auto.plug?.slices.filter((s) => s.kind === 'shot')).toHaveLength(12);
    expect(auto.plug?.slices.at(-1)?.kind).toBe('tail');
    expect(auto.variants).toEqual([[expect.objectContaining({ kind: 'plug', mediaId: MOCK_PLUG_ID })]]);
    // NPC 3P is spatial, 1P is not; suppressed carries less far
    expect(auto.spatial).toBe(true);
    expect(map.recipes['weapon.m4.player.auto'].spatial).toBe(false);
    expect(map.recipes['weapon.m4.npc.silenced.auto'].attenuation?.maxDistance).toBeLessThan(
      auto.attenuation?.maxDistance ?? 0,
    );
    // reload parts are ordered by their name suffix (pitch rises 100 cents per part in the fixture)
    const pitches = (m4.reload ?? []).map((id) => map.recipes[id].variants[0][0].pitchCents);
    expect(pitches).toEqual([100, 200, 300]);
    const p226 = map.weapons.p226_mk_25;
    expect(p226.npc.single).toBeDefined();
    expect(p226.npc.silencedSingle).toBeDefined();
    expect(p226.npc.auto).toBeUndefined();
    expect(map.stats?.weaponBanks).toMatchObject({ loaded: 5, classified: 5, npcAuto: 3, npcSilenced: 2 });
  });

  it('maps names and replay hashes to weapon keys', () => {
    expect(map.weaponNameToKey['r4-c']).toBe('r4_c');
    expect(map.weaponNameToKey.mp5k).toBe('mp5');
    expect(map.weaponHashToKey).toMatchObject({ '111': 'r4_c', '222': 'p226_mk_25' });
    expect(map.weaponHashToKey['333']).toBeUndefined();
    // uid hints fill replay hashes for installed weapons only (MP5, MP5K and MP5SD share one bank)
    expect(map.weaponHashToKey).toMatchObject({
      '139558931671': 'm4',
      '1366019316': 'r4_c',
      '1366019604': 'mp5',
      '1366019592': 'mp5',
      '39149214650': 'mp5',
    });
    expect(map.weaponHashToKey['1366019220']).toBeUndefined(); // AK-12: bank not installed
    // names of weapons whose bank isn't installed are not exported
    expect(map.weaponNameToKey['ak-12']).toBeUndefined();
  });

  it('lets game-data hashes win over uid hints, and hints can be turned off', async () => {
    const p = createSyntheticProvider();
    const a = await buildSoundMapFrom(p, {
      builtAt: BUILT_AT,
      weaponHashes: [{ hash: '139558931671', name: 'R4-C' }],
    });
    expect(a.weaponHashToKey['139558931671']).toBe('r4_c');
    const b = await buildSoundMapFrom(createSyntheticProvider(), { builtAt: BUILT_AT, uidHints: false });
    expect(b.weaponHashToKey).toEqual({});
  });

  it('derives footsteps from the default surface and adjusts per stance', () => {
    const run = map.recipes[map.categories['footstep.run']?.[0] as string];
    const prone = map.recipes[map.categories['footstep.prone']?.[0] as string];
    expect(run.variants).toHaveLength(6);
    expect(run.variants[0][0].pitchCents).toBe(0); // first switch child = default surface
    expect(prone.variants[0][0].gainDb).toBe(run.variants[0][0].gainDb - 16);
    expect(prone.variants[0][0].lpfHz).toBe(3000);
    expect(run.source?.rule).toBe('structure:foley-switch-default');
  });

  it('picks defuser, ambience, impacts by structure and loops ambience/drone', () => {
    const d = (c: string) => map.recipes[map.categories[c as 'defuser.beep']?.[0] as string];
    expect(d('defuser.beep').source?.bankName).toBe('BNK_GM_PlantBomb_DiffuserBomb');
    expect(d('defuser.plantStart').source?.rule).toBe('structure:defuser-duration');
    expect(d('defuser.planted').source?.rule).toBe('named');
    expect(map.ambienceByMap).toMatchObject({
      villa: 'ambience.map.villa',
      clubhouse: 'ambience.map.clubhouse',
      clubhouse_night: 'ambience.map.clubhouse_night',
    });
    expect(map.recipes['ambience.map.villa'].variants[0][0].loop).toBe(true);
    expect(d('drone.engine').variants[0][0].loop).toBe(true);
    expect(d('bullet.impact').source?.bankName).toBe('BNK_S_W_Bullets');
  });

  it('fills categories without rules from fallbacks, never from auto bursts', () => {
    const hs = map.recipes[map.categories['kill.headshot']?.[0] as string];
    expect(hs.source?.rule).toBe('fallback:kill.confirm.s_menu_mf_playerdeath');
    expect(hs.source?.confidence).toBe('low');
    expect(hs.category).toBe('kill.headshot');
    for (const r of Object.values(map.recipes))
      if (r.source?.rule?.startsWith('fallback')) expect(r.plug).toBeUndefined();
  });

  it('is plain JSON (structured-clone safe) and deterministic', async () => {
    expect(JSON.parse(JSON.stringify(map))).toEqual(map);
    const again = await buildSoundMapFrom(createSyntheticProvider(), {
      builtAt: BUILT_AT,
      weaponHashes: [
        { hash: '111', name: 'R4-C' },
        { hash: '222', name: 'P226 MK 25' },
        { hash: '333', name: 'Not A Gun' },
      ],
    });
    expect(again).toEqual(map);
  });
});

describe('tag overrides and partial installs', () => {
  it('puts tagged events first, re-keys tagged banks and adds tagged media', async () => {
    const headshotEv = fnv1Lower('Play_S_Menu_MP_CountdownBeep');
    const map = await buildSoundMapFrom(
      createSyntheticProvider({
        tags: {
          [`event:${headshotEv}`]: { category: 'kill.headshot', note: 'headshot ding' },
          [`bank:${fnv1Lower('BNK_S_W_Assault_RemingtonR4')}`]: { weaponKey: 'my_r4' },
          'media:900006': { category: 'kill.headshot' },
          'event:12345': null,
        },
      }),
      { builtAt: BUILT_AT },
    );
    const hs = map.categories['kill.headshot'] ?? [];
    expect(hs[0]).toBe('tag.kill.headshot.m900006');
    expect(hs[1]).toBe(`tag.kill.headshot.e${headshotEv}`);
    expect(map.recipes[hs[1]]).toMatchObject({
      label: 'headshot ding',
      source: { rule: 'tag', confidence: 'high' },
    });
    expect(map.weapons.my_r4?.bankName).toBe('BNK_S_W_Assault_RemingtonR4');
    expect(map.weapons.r4_c).toBeUndefined();
    expect(map.weaponNameToKey['r4-c']).toBe('my_r4');
  });

  it('does not wire auto fire without a PLUG slice table', async () => {
    const map = await buildSoundMapFrom(createSyntheticProvider({ withPlug: false }), { builtAt: BUILT_AT });
    expect(map.weapons.m4.npc.auto).toBeUndefined();
    expect(map.recipes['weapon.m4.npc.auto'].source?.rule).toContain('no slices');
    expect(map.weapons.m4.npc.single).toBeDefined();
  });

  it('survives an empty install (no banks) with empty categories', async () => {
    const map = await buildSoundMapFrom(createStaticProvider([]), { builtAt: BUILT_AT });
    expect(Object.keys(map.recipes)).toEqual([]);
    expect(map.stats?.categories.covered).toBe(0);
  });

  it('covers a weapon-only install through fallbacks where sensible', async () => {
    const banks = syntheticBanks().filter((b) => b.name?.startsWith('BNK_S_W_'));
    const map = await buildSoundMapFrom(createStaticProvider(banks), { builtAt: BUILT_AT });
    expect(map.categories['shot.generic']).toEqual(['weapon.m4.npc.single']);
    expect(map.categories['reload.generic']?.length).toBe(3);
    expect(map.categories['bullet.impact']?.length).toBe(1);
    // damage borrows from impacts; gadgets borrow from reload foley
    expect(map.recipes[map.categories['damage.npc']?.[0] as string].source?.rule).toMatch(/^fallback:/);
    expect(map.recipes[map.categories['gadget.throw']?.[0] as string].source?.rule).toMatch(/^fallback:/);
  });

  it('routes a weaponKey tag with a non-weapon category to that category', async () => {
    const ev = fnv1Lower('Play_S_Menu_MP_CountdownBeep');
    const map = await buildSoundMapFrom(
      createSyntheticProvider({ tags: { [`event:${ev}`]: { category: 'gadget.deploy', weaponKey: 'm4' } } }),
      { builtAt: BUILT_AT },
    );
    expect(map.categories['gadget.deploy']?.[0]).toBe(`tag.gadget.deploy.e${ev}`);
    expect(map.weapons.m4.npc.single).toBe('weapon.m4.npc.single');
  });

  it('finds tagged events in VO banks and logs tags that resolve nowhere', async () => {
    const vo = fnv1Lower('vo');
    const logs: string[] = [];
    const map = await buildSoundMapFrom(
      createSyntheticProvider({
        tags: { [`event:${vo}`]: { category: 'kill.confirm' }, 'event:4242': { category: 'ui.back' } },
      }),
      { builtAt: BUILT_AT, log: (m) => logs.push(m) },
    );
    expect(map.categories['kill.confirm']?.[0]).toBe(`tag.kill.confirm.e${vo}`);
    expect(map.recipes[`tag.kill.confirm.e${vo}`].source?.bankName).toBe('BNK_VO_Ignored');
    expect(logs.some((l) => l.includes('event:4242'))).toBe(true);
  });

  it('never puts two banks on one weapon key (a re-tagged bank displaces the curated one)', async () => {
    const logs: string[] = [];
    const map = await buildSoundMapFrom(
      createSyntheticProvider({
        tags: { [`bank:${fnv1Lower('BNK_S_W_Shotgun_Mossberg')}`]: { weaponKey: 'r4_c' } },
      }),
      { builtAt: BUILT_AT, log: (m) => logs.push(m) },
    );
    expect(map.weapons.r4_c.bankName).toBe('BNK_S_W_Shotgun_Mossberg');
    const displaced = map.weapons.bank_bnk_s_w_assault_remingtonr4;
    expect(displaced?.bankName).toBe('BNK_S_W_Assault_RemingtonR4');
    expect(map.recipes[displaced.npc.single as string].source?.bankName).toBe('BNK_S_W_Assault_RemingtonR4');
    expect(map.recipes[map.weapons.r4_c.npc.single as string].source?.bankName).toBe(
      'BNK_S_W_Shotgun_Mossberg',
    );
    expect(map.weaponNameToKey['r4-c']).toBe('r4_c');
    expect(logs.some((l) => l.includes('already taken'))).toBe(true);
  });

  it('keeps same-map ambience banks apart and prefers Common, then the reworked bank', async () => {
    const banks = syntheticBanks();
    const common = banks.find((b) => b.name === 'BNK_A_ClubHouse_Common');
    const italy = banks.find((b) => b.name === 'BNK_A_Italy');
    if (!common || !italy) throw new Error('fixture');
    const copy = (src: typeof common, name: string) => ({ ...src, id: fnv1Lower(name), name });
    const map = await buildSoundMapFrom(
      createStaticProvider([
        ...banks,
        copy(common, 'BNK_A_ClubHouse_Day'),
        copy(italy, 'BNK_A_Italy_Rework'),
      ]),
      { builtAt: BUILT_AT },
    );
    const amb = map.categories['ambience.map'] ?? [];
    const bankOf = (id: string | undefined) => map.recipes[id as string]?.source?.bankName;
    expect(amb.map(bankOf)).toEqual(
      expect.arrayContaining([
        'BNK_A_ClubHouse_Common',
        'BNK_A_ClubHouse_Day',
        'BNK_A_Italy',
        'BNK_A_Italy_Rework',
      ]),
    );
    expect(new Set(amb).size).toBe(amb.length);
    expect(bankOf(map.ambienceByMap?.clubhouse)).toBe('BNK_A_ClubHouse_Common');
    expect(bankOf(map.ambienceByMap?.villa)).toBe('BNK_A_Italy_Rework');
  });

  it("uses the Wwise model's own alternatives and attenuation distance when it gives them", async () => {
    const voice = (mediaId: number) => ({
      mediaId,
      kind: 'pcm' as const,
      channels: 1,
      durationSec: 1,
      gainDb: 0,
      pitchCents: 0,
      delayMs: 0,
      loop: false,
      maxDistance: 60,
    });
    const frag = {
      id: fnv1Lower('BNK_G_Grenade_Frag'),
      name: 'BNK_G_Grenade_Frag',
      events: [
        {
          id: fnv1Lower('Play_S_G_Grenade_Frag_Explo'),
          name: 'Play_S_G_Grenade_Frag_Explo',
          // no container paths: without `variants` these would be layered together
          voices: [voice(900008), voice(900002)],
          variants: [[voice(900008)], [voice(900002)]],
        },
      ],
    };
    const map = await buildSoundMapFrom(createStaticProvider([frag]), { builtAt: BUILT_AT });
    const r = map.recipes[map.categories['explosion.frag']?.[0] as string];
    expect(r.variants.map((v) => v.map((l) => l.mediaId))).toEqual([[900008], [900002]]);
    expect(r.pick).toBe('random');
    expect(r.attenuation?.maxDistance).toBe(60);
    expect(Math.max(...(r.attenuation?.curve ?? []).map(([d]) => d))).toBeLessThanOrEqual(60);
  });

  it('loads non-rule banks only to find missing named events', async () => {
    const loaded: number[] = [];
    const banks = syntheticBanks();
    const base = createStaticProvider(banks);
    const p = {
      ...base,
      loadBank: async (id: number) => {
        loaded.push(id);
        return base.loadBank(id);
      },
    };
    await buildSoundMapFrom(p, { builtAt: BUILT_AT });
    expect(loaded).not.toContain(fnv1Lower('BNK_VO_Ignored'));
  });
});
