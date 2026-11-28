import type { FxEffectInfo, FxEmitterInfo, FxLibrarySprite, FxSpriteKey } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDecodedRecipes, DECODED_MAX_COUNT, emitterLayer, spawnCount, tileOf } from './decoded';
import { emitEvent, FLAT_ENV, type Particle, type Sink } from './emit';
import { decodedRecipes, estimateOf, recipeOf, setDecodedRecipes, TILE } from './recipes';
import { SpriteTable, setSprites } from './sprites';
import { durationOf, type FxEvent } from './timeline';

function sprite(
  key: FxSpriteKey,
  cell: number,
  count: number,
  mode: 'flipbook' | 'variants' = 'flipbook',
): FxLibrarySprite {
  return {
    key,
    map: '1',
    effect: '2',
    verified: true,
    mode,
    rgb: 'grey',
    cell,
    count,
    grid: [4, 4],
    gridSource: 'detected',
    sheetFrames: 16,
    aspect: 1,
    rotated: false,
    format: 'BC3',
    width: 512,
    height: 512,
    tier: 0,
    coverage: 'alpha',
    lum: 0.5,
    sat: 0,
    mean: [0.5, 0.5, 0.5],
  };
}

const SPRITES = [sprite('smoke', 16, 8), sprite('glow', 24, 1, 'variants'), sprite('blood.mist', 25, 8)];
const BY_KEY = new Map(SPRITES.map((s) => [s.key as string, s]));

/** A plume: 6 smoke puffs at 40/s over 0.1 s (cap 6), 1–2 s life, size curve 0.2 → 1 m, a fading LUT. */
function plume(over: Partial<FxEmitterInfo> = {}): FxEmitterInfo {
  return {
    uid: '10',
    modules: [],
    map: '1',
    sprite: 'smoke',
    spawn: { burst: false, count: [6, 0], rate: [40, 0], duration: 0.1 },
    life: [1, 1],
    speed: [1, 2],
    cone: 0.4,
    velocityMode: 0,
    accel: [
      [0, 0, 0.5],
      [0, 0, 0],
    ],
    drag: [2, 0],
    size: { base: [0.3, 0.3], range: [0.1, 0.1] },
    sizeCurve: {
      dim: 2,
      rand: true,
      t0: 0,
      t1: 1,
      k: 1,
      n: 2,
      samples: [
        [0.2, 0.1, 0.2, 0.1],
        [1, 0.2, 1, 0.2],
      ],
    },
    color: {
      dim: 4,
      rand: false,
      t0: 0,
      t1: 1,
      k: 1,
      n: 2,
      samples: [
        [0.8, 0.5, 0.5, 0.5],
        [0, 0.3, 0.3, 0.3],
      ],
    },
    colorFactor: 1,
    sheet: { animated: true, rate: [0, 0], grid: [4, 4], overLife: true },
    shape: { type: 3, radius: 0.2, angle: 30, offset: [0, 0, 0.3], axis: [0, 0, 1] },
    ...over,
  };
}

function effect(role: string, emitters: FxEmitterInfo[]): FxEffectInfo {
  return { uid: '99', size: 0, textures: [], luts: [], role, emitters };
}

class Rec implements Sink {
  ps: Particle[] = [];
  push(p: Particle): boolean {
    this.ps.push({ ...p });
    return true;
  }
}

function ev(
  kind: FxEvent['kind'],
  id = 3,
  normal?: FxEvent['normal'],
  surface?: FxEvent['surface'],
): FxEvent {
  return {
    id,
    kind,
    t: 10,
    end: 10 + durationOf(kind, 0),
    pos: [1, 2, 3],
    normal,
    surface,
    span: 0,
    source: 'test',
    priority: 1,
  };
}

afterEach(() => {
  setDecodedRecipes(new Map());
  setSprites(new SpriteTable(null));
});

describe('decoded spawn counts', () => {
  it('a burst spawns its count, a rate emitter rate × duration capped by its count', () => {
    expect(spawnCount(plume({ spawn: { burst: true, count: [10, 4], rate: [0, 0], duration: 0 } }))).toBe(12);
    expect(spawnCount(plume())).toBe(4); // 40/s × 0.1 s under the cap of 6
    expect(
      spawnCount(plume({ spawn: { burst: false, count: [1, 0], rate: [600, 0], duration: 0.04 } })),
    ).toBe(1);
    // count 0 = no cap: 280/s × 0.05 s
    expect(
      spawnCount(plume({ spawn: { burst: false, count: [0, 0], rate: [280, 0], duration: 0.05 } })),
    ).toBe(14);
    // no emission time: the count
    expect(spawnCount(plume({ spawn: { burst: false, count: [5, 0], rate: [100, 0], duration: 0 } }))).toBe(
      5,
    );
    expect(spawnCount(plume({ spawn: { burst: true, count: [5000, 0], rate: [0, 0], duration: 0 } }))).toBe(
      DECODED_MAX_COUNT,
    );
    expect(spawnCount(plume({ spawn: undefined }))).toBe(0);
  });
});

describe('emitter → layer', () => {
  it('carries the decoded parameters', () => {
    const l = emitterLayer(plume(), 2, '99', 'frag', BY_KEY);
    expect(l).not.toBeNull();
    if (!l) return;
    expect(l.src).toBe('99/E2');
    expect(l.key).toBe('smoke');
    expect(l.tiles).toEqual(TILE.smoke);
    expect(l.count).toBe(4);
    expect(l.delay).toEqual([0, 0.1]);
    expect(l.life).toEqual([1, 2]);
    expect(l.speed).toEqual([1, 3]); // base 1 + range 2
    expect(l.dir).toBe('up');
    expect(l.spread).toBe(0.4);
    expect(l.drag).toBe(2);
    expect(l.accel).toBe(0.5);
    expect(l.offset).toEqual([0, 0.2]);
    expect(l.lift).toBe(0.3);
    expect(l.add).toBe(0);
    expect(l.size).toEqual([1, 1]);
    expect([...(l.sizeCurve ?? [])]).toEqual([0.2, 0.1, 0.2, 0.1, 1, 0.2, 1, 0.2].map(Math.fround));
    expect(l.lut?.length).toBe(8);
    expect(l.lutScale).toBe(1);
    expect(l.sizeSpan).toBeUndefined(); // a curve without `age` runs over the life fraction
    const aged = plume();
    aged.sizeCurve = { ...(aged.sizeCurve as NonNullable<FxEmitterInfo['sizeCurve']>), age: 0.1 };
    expect(emitterLayer(aged, 0, '99', 'frag', BY_KEY)?.sizeSpan).toBe(0.1);
  });

  it('impacts and blood aim along the surface normal; mode 4 gadgets spread all round', () => {
    expect(emitterLayer(plume(), 0, '99', 'impact.wood', BY_KEY)?.dir).toBe('normal');
    expect(emitterLayer(plume(), 0, '99', 'blood', BY_KEY)?.dir).toBe('normal');
    const m4 = plume({ cone: 0, velocityMode: 4 });
    expect(emitterLayer(m4, 0, '99', 'nitro', BY_KEY)).toMatchObject({ dir: 'sphere', spread: Math.PI });
    expect(emitterLayer(m4, 0, '99', 'impact.metal', BY_KEY)?.dir).toBe('normal');
  });

  it('additive sheets scale their colour by the colour factor; size vectors set the aspect', () => {
    const l = emitterLayer(
      plume({
        sprite: 'glow',
        colorFactor: 5,
        sizeCurve: undefined,
        size: { base: [0.2, 0.4], range: [0, 0] },
      }),
      0,
      '99',
      'frag',
      BY_KEY,
    );
    expect(l?.add).toBe(1);
    expect(l?.lutScale).toBe(5);
    expect(l?.sizeCurve).toBeUndefined();
    expect(l?.size).toEqual([0.2, 0.2]);
    expect(l?.aspect).toBeCloseTo(2);
  });

  it('skips sub-emitters, sheets the library lacks and emitters that never show', () => {
    expect(emitterLayer(plume({ child: true, spawn: undefined }), 0, '99', 'frag', BY_KEY)).toBeNull();
    expect(emitterLayer(plume({ sprite: 'fx.ball' }), 0, '99', 'frag', BY_KEY)).toBeNull();
    expect(emitterLayer(plume({ sprite: undefined }), 0, '99', 'frag', BY_KEY)).toBeNull();
    const invisible = plume();
    invisible.color = {
      ...(invisible.color as NonNullable<FxEmitterInfo['color']>),
      samples: [[0, 1, 1, 1]],
    };
    expect(emitterLayer(invisible, 0, '99', 'frag', BY_KEY)).toBeNull();
    // a size curve over 93 s (the frag-family flare spawner, no lifetime or colour): not drawn
    const flare = plume({ life: undefined, color: undefined });
    flare.sizeCurve = { ...(flare.sizeCurve as NonNullable<FxEmitterInfo['sizeCurve']>), t1: 92.954 };
    expect(emitterLayer(flare, 0, '99', 'frag', BY_KEY)).toBeNull();
    // no lifetime or colour module (droplets, chips): drawn, 1 s
    expect(emitterLayer(plume({ life: undefined, color: undefined }), 0, '99', 'frag', BY_KEY)?.life).toEqual(
      [1, 1],
    );
  });

  it('a decaying life curve sets speed and drag (the dust-jet interpretation)', () => {
    const samples = [5, 3, 1.6, 0.9, 0.6, 0.45, 0.38, 0.34, 0.3].map((v) => [v]);
    const l = emitterLayer(
      plume({ life: [0.3, 0], lifeCurve: { dim: 1, rand: false, t0: 0, t1: 1, k: 1, n: 9, samples } }),
      0,
      '99',
      'impact.dust',
      BY_KEY,
    );
    expect(l?.speed).toEqual([5, 5]);
    expect(l?.drag).toBeCloseTo(Math.log(5 / 1.6) / 0.25 / 0.3);
  });

  it('falls back to the matching procedural tile', () => {
    expect(tileOf('fx.ball')).toEqual(TILE.fireball);
    expect(tileOf('blood.drops')).toEqual(TILE.debris);
    expect(tileOf('blood.mist')).toEqual(TILE.dust);
    expect(tileOf('impact.wood.debris')).toEqual(TILE.debris);
    expect(tileOf('fx.fireSmoke')).toEqual(TILE.smoke);
  });
});

describe('decoded recipes', () => {
  const lib = {
    sprites: SPRITES,
    effects: [
      effect('frag', [plume(), plume({ child: true, spawn: undefined })]),
      effect('impact.wood', [plume()]),
      effect('gas', [plume()]),
      effect('blood', [
        plume({ sprite: 'blood.mist', spawn: { burst: true, count: [3, 0], rate: [0, 0], duration: 0 } }),
      ]),
      effect('stun', [plume({ sprite: 'fx.soot' })]), // sheet not in the library: keeps the estimate
    ],
  };

  it('build one recipe per decoded role, keeping lights and estimates where nothing decodes', () => {
    const m = buildDecodedRecipes(lib);
    // breachRound: Ash's breaching round detonates with the frag effect
    expect([...m.keys()].sort()).toEqual(['blood', 'breachRound', 'frag', 'impact.wood']);
    expect(m.get('breachRound')?.layers).toBe(m.get('frag')?.layers);
    expect(m.get('breachRound')?.light).toEqual(estimateOf('breachRound').light);
    const frag = m.get('frag');
    expect(frag?.layers).toHaveLength(1);
    expect(frag?.scale).toBe(1);
    expect(frag?.light).toEqual(estimateOf('frag').light);
  });

  it('recipeOf prefers decoded recipes, by hit surface for impacts', () => {
    setDecodedRecipes(buildDecodedRecipes(lib));
    expect(decodedRecipes().size).toBe(4);
    expect(recipeOf('frag').layers[0].src).toBe('99/E0');
    expect(recipeOf('impactPuff', 'wood').layers[0].src).toBe('99/E0');
    expect(recipeOf('impactPuff', 'metal')).toBe(estimateOf('impactPuff'));
    expect(recipeOf('gas')).toBe(estimateOf('gas'));
    setDecodedRecipes(new Map());
    expect(recipeOf('frag')).toBe(estimateOf('frag'));
  });

  it('decoded effects stay pure functions of their age', () => {
    setSprites(
      new SpriteTable({
        atlas: {
          uri: '',
          width: 2048,
          height: 2048,
          format: 'rgba8',
          cell: 128,
          grid: 16,
          reserved: 16,
          pad: 2,
        },
        sprites: SPRITES,
      }),
    );
    const fps = plume({ sheet: { animated: true, rate: [24, 0], grid: [4, 4], overLife: false } });
    // a size curve over 0.1 s of age: full size (1 + range) from 0.1 s on, whatever the life
    const aged = plume({ spawn: { burst: true, count: [4, 0], rate: [0, 0], duration: 0 }, sprite: 'glow' });
    aged.sizeCurve = { ...(aged.sizeCurve as NonNullable<FxEmitterInfo['sizeCurve']>), age: 0.1 };
    setDecodedRecipes(
      buildDecodedRecipes({ ...lib, effects: [effect('frag', [plume(), fps, aged]), lib.effects[3]] }),
    );
    const grown = new Rec();
    emitEvent(ev('frag'), 0.3, FLAT_ENV, grown);
    const glows = grown.ps.filter((p) => p.add > 0);
    expect(glows.length).toBe(4);
    for (const p of glows) expect(p.w).toBeGreaterThanOrEqual(1 - 1e-6);
    const snap = (e: FxEvent, a: number) => {
      const s = new Rec();
      emitEvent(e, a, FLAT_ENV, s);
      return s.ps;
    };
    const ages = [0, 0.03, 0.08, 0.2, 0.5, 1.1, 1.9];
    for (const e of [ev('frag'), ev('blood', 5, [0, 1, 0])]) {
      const fwd = ages.map((a) => snap(e, a));
      const back = [...ages].reverse().map((a) => snap(e, a));
      back.reverse();
      expect(back).toEqual(fwd);
      const all = fwd.flat();
      expect(all.length).toBeGreaterThan(0);
      for (const p of all) {
        expect(Number.isFinite(p.x + p.y + p.z + p.w + p.h + p.a)).toBe(true);
        expect(p.w).toBeGreaterThan(0);
        expect(p.a).toBeLessThanOrEqual(1.0001);
      }
    }
    // the size follows the decoded curve (0.2 … 0.3 m at birth, × scale 1) and the LUT fades it out
    const born = snap(ev('frag'), 0.1).filter((p) => p.w < 0.5);
    expect(born.length).toBeGreaterThan(0);
    // blood is lifted off the wall along its normal (y), not up
    const blood = snap(ev('blood', 5, [0, 1, 0]), 0.03);
    expect(blood.length).toBe(3);
    for (const p of blood) expect(p.y).toBeGreaterThan(2);
  });
});
