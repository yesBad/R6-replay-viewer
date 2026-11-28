import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../contracts/common';
import type { DestructionEvent, MeleeEvent } from '../contracts/destruction';
import type { GadgetEvent, GameEvent, MiscObject, RoundData } from '../contracts/replay';
import type { DestructionSoundCategory, SoundCue, SoundMap, SoundRecipe } from '../contracts/sound';
import { createMockRound } from '../mock/round';
import { createMockSoundMap } from '../mock/soundmap';
import { buildSoundCues } from '.';

/**
 * Local fixtures until unit 33 decodes `destruction` / `melee` events and unit 35 adds them to the mock
 * round: the mock soundmap gains a `destruction` part whose recipes reuse the mock impact media.
 */
function destructionMap(): SoundMap {
  const map = createMockSoundMap();
  const base = map.recipes['mock.bullet.impact'];
  const add = (id: string, priority: number, extra: Partial<SoundRecipe> = {}) => {
    map.recipes[id] = { ...base, id, priority, ...extra };
    return id;
  };
  const cats: Partial<Record<DestructionSoundCategory, string[]>> = {};
  const cat = (c: DestructionSoundCategory, priority: number) => {
    cats[c] = [
      add(`t.${c}`, priority, {
        bus: c.startsWith('barricade') ? 'gadgets' : 'foley',
        destructionCategory: c,
      }),
    ];
  };
  cat('melee.swing', 45);
  cat('melee.hit', 62);
  cat('melee.hitPlayer', 64);
  cat('barricade.deploy', 40);
  cat('barricade.hit', 50);
  cat('barricade.break', 60);
  cat('destruction.hit', 38);
  cat('destruction.break', 58);
  cat('destruction.destroy', 66);
  cat('reinforcement.deploy', 45);
  add('t.impact.wood', 35, { materialState: 2000 });
  add('t.impact.metal', 35, { materialState: 3000 });
  add('t.melee.wood', 62, { materialState: 2000 });
  add('t.obj.hit', 38);
  add('t.obj.break', 58);
  add('t.obj.destroy', 66);
  add('t.dazzler.destroy', 50, { category: 'gadget.destroy' });
  map.destruction = {
    categories: cats,
    surfaces: {
      groupId: 477349753,
      byImpactType: { '4D7F5F44': 2000, C339E262: 3000 },
      recipes: {
        'bullet.impact': { '2000': 't.impact.wood', '3000': 't.impact.metal' },
        'melee.hit': { '2000': 't.melee.wood' },
      },
    },
    objects: {
      sets: [{ hit: 't.obj.hit', break: 't.obj.break', destroy: 't.obj.destroy' }],
      entities: { '441825224559': 0 },
    },
    gadgets: { dazzler: { destroy: 't.dazzler.destroy' } },
  };
  return map;
}

const impact = (t: number, type: string, entityId: string, pos: Vec3 = [10, 10, 1]): MiscObject => ({
  kind: 'impact',
  t,
  pos,
  entityId,
  data: { type, k: 2, size: 0.05, nx: 1, ny: 0, nz: 0 },
});
const barricade = (entityId: string, despawn?: number): MiscObject => ({
  kind: 'barricade',
  t: 0,
  pos: [5, 5, 1],
  entityId,
  assetUid: '406076330092',
  ...(despawn !== undefined ? { data: { despawn } } : {}),
});
const destruction = (t: number, e: Omit<DestructionEvent, 'kind' | 't'>): DestructionEvent => ({
  kind: 'destruction',
  t,
  ...e,
});
const melee = (t: number, e: Omit<MeleeEvent, 'kind' | 't'>): MeleeEvent => ({ kind: 'melee', t, ...e });

/** The mock round with only these events + misc (keeps its players and tracks). */
function round(events: GameEvent[], misc: MiscObject[] = []): RoundData {
  const base = createMockRound(1);
  return { ...base, events: [...events].sort((a, b) => a.t - b.t), misc };
}

const UNIT40 = new Set(['impact', 'melee', 'destruction']);
const cuesOf = (r: RoundData, map = destructionMap(), opts = {}) =>
  buildSoundCues(r, map, { footsteps: false, ...opts }).filter((c) => UNIT40.has(c.kind));

describe('impact cues', () => {
  it('plays each decal with the recipe of its surface material (default for unknown types)', () => {
    const cues = cuesOf(
      round(
        [],
        [
          impact(5, '4D7F5F44', 'a'),
          impact(6, 'c339e262', 'b'),
          impact(7, 'FFFFFFFF', 'c'),
          impact(0, '4D7F5F44', 'd'),
        ],
      ),
    );
    expect(cues.map((c) => [c.t, c.recipe])).toEqual([
      [5, 't.impact.wood'],
      [6, 't.impact.metal'],
      [7, 'mock.bullet.impact'],
    ]);
    for (const c of cues) {
      expect(c.kind).toBe('impact');
      expect(c.pos).toEqual([10, 10, 1]);
      expect(c.priority).toBe(35);
    }
    expect(cues[0].entityId).toBe('a');
  });

  it('merges a shotgun blast into one louder cue per target', () => {
    const pellets = Array.from({ length: 8 }, (_, i) =>
      impact(5 + i * 0.002, '4D7F5F44', 'wall', [10 + i * 0.1, 10, 1]),
    );
    const pair = [impact(9, '4D7F5F44', 'door'), impact(9.03, '4D7F5F44', 'door')];
    const cues = cuesOf(round([], [...pellets, ...pair]));
    expect(cues).toHaveLength(2);
    expect(cues[0]).toMatchObject({ t: 5, entityId: 'wall', gainDb: 6 });
    expect(cues[1]).toMatchObject({ t: 9, entityId: 'door', gainDb: 3 });
  });

  it('keeps full-auto hits apart and caps the round-wide impact rate', () => {
    const auto = Array.from({ length: 5 }, (_, i) => impact(5 + i * 0.1, '4D7F5F44', 'wall'));
    expect(cuesOf(round([], auto))).toHaveLength(5);
    const spray = Array.from({ length: 10 }, (_, i) => impact(8 + i * 0.005, '4D7F5F44', `t${i}`));
    const cues = cuesOf(round([], spray));
    expect(cues).toHaveLength(4);
    expect(cues.map((c) => c.entityId)).toEqual(['t0', 't1', 't2', 't3']);
  });
});

describe('destruction cues', () => {
  it('plays the object sounds of a known map entity by action and cause', () => {
    const cues = cuesOf(
      round([
        destruction(10, { action: 'damage', target: '441825224559', pos: [1, 2, 3], cause: 'unknown' }),
        destruction(11, {
          action: 'hole',
          target: '441825224559',
          pos: [1, 2, 3],
          cause: 'explosion',
          radius: 0.5,
        }),
        destruction(12, { action: 'break', target: '441825224559', pos: [1, 2, 3], cause: 'breach' }),
        destruction(13, { action: 'break', target: '441825224559', pos: [1, 2, 3], cause: 'melee' }),
      ]),
    );
    expect(cues.map((c) => [c.t, c.recipe, c.kind])).toEqual([
      [10, 't.obj.hit', 'destruction'],
      [11, 't.obj.break', 'destruction'],
      [12, 't.obj.destroy', 'destruction'],
      [13, 't.obj.break', 'destruction'],
    ]);
    expect(cues[0].pos).toEqual([1, 2, 3]);
  });

  it('uses the generic categories for unknown targets and the material for bullet holes without a decal', () => {
    const cues = cuesOf(
      round(
        [
          destruction(20, { action: 'break', target: '999', pos: [1, 1, 1], cause: 'explosion' }),
          destruction(21, { action: 'break', target: '999', pos: [1, 1, 1], cause: 'bullet' }),
          // a decal 0.01 s later on the same target already sounds: no second cue
          destruction(30, {
            action: 'hole',
            target: 'wall',
            pos: [10, 10, 1],
            cause: 'bullet',
            radius: 0.02,
          }),
          // no decal at that time: the material of the target's other decals
          destruction(40, {
            action: 'hole',
            target: 'wall',
            pos: [10, 10, 1],
            cause: 'bullet',
            radius: 0.02,
          }),
          destruction(41, { action: 'damage', target: 'unknown', cause: 'gadget', pos: [2, 2, 2] }),
        ],
        [impact(30.01, 'C339E262', 'wall')],
      ),
    ).filter((c) => c.kind === 'destruction');
    expect(cues.map((c) => [c.t, c.recipe])).toEqual([
      [20, 't.destruction.destroy'],
      [21, 't.destruction.break'],
      [40, 't.impact.metal'],
      [41, 't.destruction.hit'],
    ]);
  });

  it('merges shotgun holes in one surface', () => {
    const holes = Array.from({ length: 6 }, (_, i) =>
      destruction(50 + i * 0.001, {
        action: 'hole',
        target: '441825224559',
        pos: [1, 2 + i * 0.05, 3],
        cause: 'shotgun',
        radius: 0.03,
      }),
    );
    const cues = cuesOf(round(holes));
    expect(cues).toHaveLength(1);
    expect(cues[0]).toMatchObject({ recipe: 't.obj.hit', gainDb: 6 });
  });

  it('leaves melee-caused hits to the melee event when there is one', () => {
    const cues = cuesOf(
      round(
        [
          destruction(61, { action: 'break', entityId: 'b1', pieces: [0], cause: 'melee' }),
          melee(61, { player: 0, target: 'b1', hit: true }),
          destruction(70, { action: 'damage', target: '441825224559', cause: 'melee', pos: [1, 2, 3] }),
        ],
        [barricade('b1')],
      ),
    );
    expect(cues.map((c) => [c.t, c.kind, c.recipe])).toEqual([
      [61, 'melee', 't.melee.swing'],
      [61, 'melee', 't.barricade.hit'],
      [70, 'destruction', 't.obj.hit'],
    ]);
  });

  it('breaks, hits and re-deploys barricades', () => {
    const cues = cuesOf(
      round(
        [
          destruction(60, { action: 'damage', entityId: 'b1', cause: 'bullet' }),
          destruction(61, { action: 'break', entityId: 'b1', pieces: [0, 1], cause: 'melee' }),
          destruction(62, { action: 'break', entityId: 'b1', cause: 'melee' }),
          destruction(70, { action: 'repair', entityId: 'b1' }),
        ],
        [barricade('b1')],
      ),
    );
    expect(cues.map((c) => [c.t, c.recipe])).toEqual([
      [60, 't.barricade.hit'],
      [61, 't.barricade.hit'],
      [62, 't.barricade.break'],
      [70, 't.barricade.deploy'],
    ]);
    expect(cues[0].pos).toEqual([5, 5, 1]);
  });

  it('turns barricade despawns into breaks unless a destruction event already broke it', () => {
    const cues = cuesOf(
      round(
        [destruction(30.5, { action: 'break', entityId: 'b2', cause: 'explosion' })],
        [barricade('b1', 20.1), barricade('b2', 31), barricade('b3')],
      ),
    );
    expect(cues.map((c) => [c.t, c.recipe, c.entityId])).toEqual([
      [20.1, 't.barricade.break', 'b1'],
      [30.5, 't.barricade.break', 'b2'],
    ]);
  });
});

describe('melee cues', () => {
  it('swings, then hits by what was hit', () => {
    const r = round(
      [
        melee(10, { player: 0, victim: 5, hit: true }),
        melee(20, { player: 1, target: 'b1', hit: true }),
        melee(30, { player: 2, target: 'wall', pos: [10, 10, 1], hit: true }),
        melee(40, { player: 3, target: '441825224559', pos: [1, 2, 3], hit: true }),
        melee(50, { player: 4, hit: false }),
      ],
      [barricade('b1'), impact(25, '4D7F5F44', 'wall')],
    );
    const cues = cuesOf(r).filter((c) => c.kind === 'melee');
    const at = (t: number) => cues.filter((c) => c.t === t).map((c) => c.recipe);
    expect(at(10)).toEqual(['t.melee.swing', 't.melee.hitPlayer']);
    expect(at(20)).toEqual(['t.melee.swing', 't.barricade.hit']);
    expect(at(30)).toEqual(['t.melee.swing', 't.melee.wood']);
    // an object: the surface hit and the object's own hit sound
    expect(at(40).sort()).toEqual(['t.melee.hit', 't.melee.swing', 't.obj.hit'].sort());
    expect(at(50)).toEqual(['t.melee.swing']);
    const swing = cues.find((c) => c.t === 10 && c.recipe === 't.melee.swing') as SoundCue;
    expect(swing).toMatchObject({ playerIndex: 0, followPlayer: 0 });
    expect(swing.pos).toBeDefined();
    const hitPlayer = cues.find((c) => c.recipe === 't.melee.hitPlayer') as SoundCue;
    expect(hitPlayer.pos).toBeDefined();
  });

  it('boosts the perspective player', () => {
    const r = round([melee(10, { player: 0, hit: false })]);
    const own = cuesOf(r, destructionMap(), { perspectivePlayer: 0 });
    const other = cuesOf(r, destructionMap(), { perspectivePlayer: 1 });
    expect((own[0].priority ?? 0) - (other[0].priority ?? 0)).toBe(10);
  });
});

describe('gadget cues by name (unit 40)', () => {
  const gadget = (t: number, action: GadgetEvent['action'], name: string): GadgetEvent => ({
    kind: 'gadget',
    t,
    action,
    gadget: name,
    pos: [1, 1, 1],
  });
  it('plays the named gadget, barricade and reinforcement recipes and keeps the generic ones otherwise', () => {
    const cues = buildSoundCues(
      round([
        gadget(5, 'destroy', 'Dazzler'),
        gadget(6, 'deploy', 'barricade'),
        gadget(7, 'deploy', 'Reinforcement'),
        gadget(8, 'destroy', 'unknown_gadget'),
      ]),
      destructionMap(),
      { footsteps: false },
    ).filter((c) => c.kind === 'gadget' && c.t >= 5 && c.t <= 8);
    expect(cues.map((c) => c.recipe)).toEqual([
      't.dazzler.destroy',
      't.barricade.deploy',
      't.reinforcement.deploy',
      createMockSoundMap().categories['gadget.destroy']?.[0],
    ]);
  });
});

describe('unit 40 cue options', () => {
  const r = round(
    [
      melee(10, { player: 0, hit: false }),
      destruction(11, { action: 'break', target: '441825224559', cause: 'explosion' }),
    ],
    [impact(5, '4D7F5F44', 'a'), barricade('b1', 20)],
  );
  it('emits nothing with destruction: false, or without a destruction part in the soundmap', () => {
    expect(cuesOf(r, destructionMap(), { destruction: false })).toEqual([]);
    // the base soundmap still voices the impact decal (bullet.impact)
    expect(cuesOf(r, createMockSoundMap()).map((c) => c.recipe)).toEqual(['mock.bullet.impact']);
  });
  it('is deterministic and time-ordered', () => {
    const a = buildSoundCues(r, destructionMap());
    const b = buildSoundCues(r, destructionMap());
    expect(a).toEqual(b);
    for (let i = 1; i < a.length; i++) expect(a[i].t).toBeGreaterThanOrEqual(a[i - 1].t);
  });
});
