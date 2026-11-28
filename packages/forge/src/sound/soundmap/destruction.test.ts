import type { SoundMap } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildSoundMapFrom } from './build';
import { fnv1Lower } from './fnv';
import { createStaticProvider, type SoundBankInfo, type SoundVoiceInfo } from './provider';
import {
  DESTRUCTION_BANKS,
  DESTRUCTION_CATEGORIES,
  DESTRUCTION_DEFAULTS,
  DESTRUCTION_FALLBACKS,
  RULE_BANKS,
} from './rules';
import type { SurfaceScan } from './surfaces';

const G = 477349753;
const v = (mediaId: number, durationSec: number, gainDb = -6): SoundVoiceInfo => ({
  mediaId,
  kind: 'vorbis',
  channels: 1,
  durationSec,
  gainDb,
  pitchCents: 0,
  delayMs: 0,
  loop: false,
  path: [{ id: 1, kind: 'random' }],
});
const bank = (name: string, events: SoundBankInfo['events']): SoundBankInfo => ({
  id: fnv1Lower(name),
  name,
  events,
});
const named = (name: string, voices: SoundVoiceInfo[]) => ({ id: fnv1Lower(name), name, voices });

const BULLET_IMPACT = 1802166320;
const MELEE_HIT = 4056870248;
const banks: SoundBankInfo[] = [
  bank(RULE_BANKS.bullets, [
    { id: BULLET_IMPACT, voices: [v(101, 0.4), v(102, 0.5)] },
    // more leaves, but no material switch: a flyby, never the impact
    { id: 721811658, voices: Array.from({ length: 15 }, (_, i) => v(150 + i, 0.6)) },
  ]),
  bank(DESTRUCTION_BANKS.melee, [
    { id: MELEE_HIT, voices: [v(301, 0.5)] },
    { id: 547609054, voices: [v(310, 1.1, 2), v(311, 1.12, 2)] },
    { id: 1341386386, voices: [v(312, 1.1, 2), v(313, 1.15, 2)] },
  ]),
  bank(DESTRUCTION_BANKS.barricade, [
    named('Play_F_G_Barricade_Hit', [v(401, 0.4, -14)]),
    named('Play_F_G_Barricade_Remove', [v(402, 1.5, -11)]),
    named('Play_F_G_Barricade_Deploy_Rumble', [v(403, 2.8, 0)]),
  ]),
  bank(DESTRUCTION_BANKS.reinforcement, [
    { id: 987021822, voices: [v(501, 4.3, 0)] },
    { id: 2303763315, voices: [v(502, 3.3, -10), v(503, 3.9, -10)] },
    { id: 1311046928, voices: [v(504, 1.2, -4), v(505, 2.0, -4)] },
  ]),
  bank(DESTRUCTION_BANKS.object, [
    { id: 9001, voices: [v(601, 0.5, -20)] },
    { id: 9002, voices: [v(602, 1.6, -8)] },
    { id: 9003, voices: [v(603, 2.2, -8)] },
    { id: 9004, voices: [v(604, 0.4, -25)] },
  ]),
  bank('BNK_G_Dazzler', [named('Play_S_G_Dazzler_Destroyed', [v(701, 1.0)])]),
];
const switched = {
  [BULLET_IMPACT]: {
    groupId: G,
    defaultState: 1000,
    states: {
      1000: [v(101, 0.4), v(102, 0.5)],
      2000: [v(201, 0.3)],
      3000: [v(101, 0.4), v(102, 0.5)], // same media as the default
      4000: [v(201, 0.3)], // same media as 2000
      5000: [v(205, 0.35)],
    },
  },
  [MELEE_HIT]: {
    groupId: G,
    defaultState: 1000,
    states: { 1000: [v(301, 0.5)], 2000: [v(302, 0.6)], 5000: [v(305, 0.4)], 6000: [v(306, 0.5)] },
  },
};
const scan: SurfaceScan = {
  groupId: G,
  impactTypes: { '4D7F5F44': 2000, '4D7F5F45': 4000, C339E262: 5000, AAAAAAAA: 1000 },
  objects: [
    {
      uid: '40',
      slots: [
        { slot: 1, eventId: 9002 },
        { slot: 3, eventId: 9003 },
        { slot: 5, eventId: 9001 },
      ],
    },
    { uid: '41', slots: [{ slot: 1, eventId: 9004 }] },
    { uid: '42', slots: [{ slot: 1, eventId: 123456 }] }, // event in no loaded bank
  ],
  entities: { '100': [0], '101': [0], '102': [1], '103': [0, 1], '104': [2] },
  stats: {
    forges: 1,
    ms: 1,
    impactFx: 4,
    soundSwitches: 4,
    decalSets: 3,
    states: 4,
    objectSets: 0,
    entitiesScanned: 5,
  },
};
const BUILT_AT = '2026-01-01T00:00:00.000Z';

describe('unit 40 rules tables', () => {
  it('give every destruction category defaults and a fallback list', () => {
    expect(Object.keys(DESTRUCTION_DEFAULTS).sort()).toEqual([...DESTRUCTION_CATEGORIES].sort());
    expect(Object.keys(DESTRUCTION_FALLBACKS).sort()).toEqual([...DESTRUCTION_CATEGORIES].sort());
  });
});

describe('destruction rules (synthetic install + scan)', async () => {
  const map: SoundMap = await buildSoundMapFrom(createStaticProvider(banks, { switched }), {
    builtAt: BUILT_AT,
    surfaces: scan,
  });
  const d = map.destruction;

  it('keeps unit-40 categories out of SoundMap.categories', () => {
    for (const c of DESTRUCTION_CATEGORIES) expect(map.categories).not.toHaveProperty(c);
    for (const c of DESTRUCTION_CATEGORIES) expect(d?.categories[c]?.length ?? 0, c).toBeGreaterThan(0);
    for (const ids of Object.values(d?.categories ?? {}))
      for (const id of ids ?? []) expect(map.recipes[id]?.destructionCategory).toBeDefined();
  });

  it('takes the material-switched Bullets event as the bullet impact and resolves it per impact state', () => {
    expect(map.categories['bullet.impact']).toEqual([`bullet.impact.e${BULLET_IMPACT}`]);
    const m = d?.surfaces?.recipes['bullet.impact'] ?? {};
    // 1000 is the default (base recipe), 3000 is not an impact state, 4000 plays the same media as 2000
    expect(Object.keys(m).sort()).toEqual(['2000', '4000', '5000']);
    expect(m['4000']).toBe(m['2000']);
    expect(map.recipes[m['2000']]).toMatchObject({ materialState: 2000, category: 'bullet.impact' });
    expect(map.recipes[m['2000']].variants.flat().map((l) => l.mediaId)).toEqual([201]);
    expect(map.recipes[m['5000']].variants.flat().map((l) => l.mediaId)).toEqual([205]);
    expect(d?.surfaces).toMatchObject({ groupId: G, byImpactType: scan.impactTypes });
  });

  it('builds melee hit per material and the unswitched melee events as swings', () => {
    expect(d?.categories['melee.hit']).toEqual([`melee.hit.e${MELEE_HIT}`]);
    // 6000 is in the switch but no impact decal names it
    expect(Object.keys(d?.surfaces?.recipes['melee.hit'] ?? {}).sort()).toEqual(['2000', '5000']);
    expect(d?.categories['melee.swing']).toEqual(['melee.swing.e547609054', 'melee.swing.e1341386386']);
    expect(map.recipes['melee.swing.e547609054'].source).toMatchObject({
      rule: 'structure:melee-unswitched',
      confidence: 'low',
    });
  });

  it('takes barricade events by name and the long reinforcement event with alternatives', () => {
    expect(map.recipes[d?.categories['barricade.hit']?.[0] ?? '']?.source).toMatchObject({
      eventName: 'Play_F_G_Barricade_Hit',
      rule: 'named',
      confidence: 'high',
    });
    expect(map.recipes[d?.categories['barricade.break']?.[0] ?? '']?.source?.eventName).toBe(
      'Play_F_G_Barricade_Remove',
    );
    expect(map.recipes[d?.categories['barricade.deploy']?.[0] ?? '']?.source?.eventName).toBe(
      'Play_F_G_Barricade_Deploy_Rumble',
    );
    expect(d?.categories['reinforcement.deploy']).toEqual(['reinforcement.deploy.e2303763315']);
  });

  it('assigns object sound roles by structure and dedupes sets across entities', () => {
    const o = d?.objects;
    expect(o?.sets).toEqual([
      {
        hit: 'destruction.hit.e9001',
        break: 'destruction.break.e9002',
        destroy: 'destruction.destroy.e9003',
      },
      { hit: 'destruction.hit.e9004' },
    ]);
    expect(o?.entities).toEqual({ '100': 0, '101': 0, '102': 1, '103': 0 });
    // the most used event per role is the generic recipe
    expect(d?.categories['destruction.hit']).toEqual(['destruction.hit.e9001']);
    expect(d?.categories['destruction.destroy']).toEqual(['destruction.destroy.e9003']);
    expect(map.recipes['destruction.break.e9002']).toMatchObject({
      bus: 'foley',
      destructionCategory: 'destruction.break',
      source: { rule: 'game-data:object-sound-break', confidence: 'medium' },
    });
  });

  it('fills categories without a source from fallbacks, marked low confidence', () => {
    const hp = map.recipes[d?.categories['melee.hitPlayer']?.[0] ?? ''];
    expect(hp?.source?.rule?.startsWith('fallback:')).toBe(true);
    expect(hp?.source?.confidence).toBe('low');
    expect(hp?.destructionCategory).toBe('melee.hitPlayer');
    expect(hp?.category).toBeUndefined();
    const rd = map.recipes[d?.categories['reinforcement.destroy']?.[0] ?? ''];
    expect(rd?.source?.rule).toBe('fallback:destruction.destroy.e9003');
  });

  it('names gadget deploy/destroy recipes by gadget key', () => {
    expect(d?.gadgets?.dazzler?.destroy).toBe('gadget.destroy.s_g_dazzler_destroyed');
    expect(map.recipes['gadget.destroy.s_g_dazzler_destroyed']?.category).toBe('gadget.destroy');
  });

  it('reports counts per category in stats.destruction', () => {
    const s = map.stats?.destruction;
    expect(s?.missing).toEqual([]);
    expect(s?.byCategory['destruction.hit']).toBe(2);
    expect(s?.byCategory['melee.hitPlayer']).toBeUndefined(); // fallbacks are not own recipes
    expect(s?.materialRecipes).toEqual({ 'bullet.impact': 2, 'melee.hit': 2 });
    expect(s).toMatchObject({
      impactTypes: 4,
      materialStates: 4,
      objectSets: 2,
      objectEntities: 4,
      gadgets: 1,
    });
    expect(s?.banks).toEqual(
      expect.arrayContaining([RULE_BANKS.bullets, DESTRUCTION_BANKS.melee, DESTRUCTION_BANKS.object]),
    );
  });

  it('is deterministic', async () => {
    const again = await buildSoundMapFrom(createStaticProvider(banks, { switched }), {
      builtAt: BUILT_AT,
      surfaces: scan,
    });
    expect(JSON.stringify(again)).toBe(JSON.stringify(map));
  });
});

describe('per-material recipes and the media index', () => {
  it('drops a state whose media the install does not ship (the cue plays the default)', async () => {
    const base = createStaticProvider(banks, { switched });
    const provider = { ...base, media: (id: number) => (id === 205 ? undefined : base.media?.(id)) };
    const map = await buildSoundMapFrom(provider, { builtAt: BUILT_AT, surfaces: scan });
    expect(Object.keys(map.destruction?.surfaces?.recipes['bullet.impact'] ?? {}).sort()).toEqual([
      '2000',
      '4000',
    ]);
  });
});

describe('destruction rules without the game-data scan', async () => {
  const map = await buildSoundMapFrom(createStaticProvider(banks, { switched }), { builtAt: BUILT_AT });

  it('finds the surface group from the bullet impact switch and resolves every state of it', () => {
    const s = map.destruction?.surfaces;
    expect(s?.groupId).toBe(G);
    expect(s?.byImpactType).toEqual({});
    expect(Object.keys(s?.recipes['bullet.impact'] ?? {}).sort()).toEqual(['2000', '4000', '5000']);
    expect(Object.keys(s?.recipes['melee.hit'] ?? {}).sort()).toEqual(['2000', '5000', '6000']);
    expect(map.destruction?.objects).toBeUndefined();
    // no object sounds: the generic destruction categories borrow the bullet impact
    expect(map.recipes[map.destruction?.categories['destruction.hit']?.[0] ?? '']?.source?.rule).toBe(
      `fallback:bullet.impact.e${BULLET_IMPACT}`,
    );
  });
});
