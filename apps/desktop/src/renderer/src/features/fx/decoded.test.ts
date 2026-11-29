import type {
  FxEffectInfo,
  FxEffectLight,
  FxEmitterInfo,
  FxLibrarySprite,
  FxMeshMaterial,
  FxScreenEffect,
  FxSpriteKey,
} from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildDecodedRecipes,
  DECODED_MAX_COUNT,
  decodedLight,
  effectLayers,
  emitterLayer,
  meshTint,
  screenBlind,
  smokeSetCloud,
  spawnCount,
  tileOf,
  withoutUnit52,
  withoutUnit59,
} from './decoded';
import { emitEvent, eventLight, FLAT_ENV, type Particle, type Sink } from './emit';
import {
  decodedRecipes,
  estimateOf,
  MUZZLE,
  MUZZLE_LIGHT,
  muzzleFlashTint,
  muzzleLight,
  recipeOf,
  setDecodedRecipes,
  TILE,
} from './recipes';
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

describe('sub-emitters and renderer flags (unit 52)', () => {
  const RENDER = { blend: 0, additive: false, emissive: false, distortion: false, soft: false };

  it('links a child to its parent layer; a parent without a sheet becomes a hidden carrier', () => {
    const layers = effectLayers(
      effect('frag', [
        // E0: no sheet, its particles spawn E2 every 0.05 s
        plume({
          sprite: undefined,
          events: [{ type: 2, childUid: '12', child: 2, count: 1, param: [0.05, 0] }],
        }),
        // E1: the distortion pass
        plume({ render: { ...RENDER, blend: 15, distortion: true } }),
        // E2: the child, along its parent's direction (velocity mode 7)
        plume({ child: true, spawn: undefined, sprite: 'glow', velocityMode: 7 }),
        // E3: a sub-emitter nobody links: not drawn
        plume({ child: true, spawn: undefined }),
        // E4: an event whose child is not in the effect: drawn as a plain emitter
        plume({ events: [{ type: 1, childUid: '77', count: 3 }] }),
      ]),
      'frag',
      BY_KEY,
    );
    expect(layers.map((l) => l.src)).toEqual(['99/E0', '99/E2', '99/E4']);
    expect(layers[0].hidden).toBe(true);
    expect(layers[1].parent).toEqual({ layer: 0, type: 2, count: 1, interval: 0.05, inherit: true });
    expect(layers[1]).toMatchObject({
      emit: 'burst',
      delay: [0, 0],
      offset: [0, 0],
      count: 1,
      dir: 'normal',
    });
    expect(layers[1].lift).toBeUndefined();
    expect(layers[2].hidden).toBeUndefined();
    expect(layers[2].parent).toBeUndefined();
  });

  it('drops a carrier whose children are not drawn, and children of dropped parents', () => {
    const layers = effectLayers(
      effect('frag', [
        plume({ sprite: undefined, events: [{ type: 1, childUid: '11', child: 1, count: 2 }] }),
        plume({ child: true, spawn: undefined, sprite: 'fx.soot' }), // sheet not in the library
      ]),
      'frag',
      BY_KEY,
    );
    expect(layers).toEqual([]);
    // a child whose parent is itself an unlinked child
    const chain = effectLayers(
      effect('frag', [
        plume({ child: true, spawn: undefined, events: [{ type: 1, childUid: '11', child: 1, count: 1 }] }),
        plume({ child: true, spawn: undefined }),
      ]),
      'frag',
      BY_KEY,
    );
    expect(chain).toEqual([]);
  });

  it('takes blend and lighting from the renderer flags', () => {
    // alpha-blended and emissive (the nitro fireball): drawn at colour × factor, unlit
    const ball = emitterLayer(
      plume({ render: { ...RENDER, blend: 4, emissive: true }, colorFactor: 5 }),
      0,
      '99',
      'nitro',
      BY_KEY,
    );
    expect(ball).toMatchObject({ add: 0, lit: 0, lutScale: 5 });
    // additive but lit (the stun flare, the metal impact's soot)
    const lit = emitterLayer(
      plume({ sprite: 'glow', render: { ...RENDER, blend: 1, additive: true }, colorFactor: 3 }),
      0,
      '99',
      'stun',
      BY_KEY,
    );
    expect(lit).toMatchObject({ add: 1, lit: 1, lutScale: 1 });
  });

  it('sub-emitter particles are pure functions of the event age', () => {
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
    const burst = {
      burst: true,
      count: [3, 0] as [number, number],
      rate: [0, 0] as [number, number],
      duration: 0,
    };
    setDecodedRecipes(
      buildDecodedRecipes({
        sprites: SPRITES,
        effects: [
          effect('frag', [
            plume({
              sprite: undefined,
              spawn: burst,
              life: [0.4, 0],
              events: [{ type: 2, childUid: '11', child: 1, count: 2, param: [0.1, 0] }],
            }),
            plume({ child: true, spawn: undefined, sprite: 'glow', life: [0.3, 0], velocityMode: 7 }),
          ]),
        ],
      }),
    );
    const snap = (a: number) => {
      const r = new Rec();
      emitEvent(ev('frag'), a, FLAT_ENV, r);
      return r.ps;
    };
    const ages = [0.01, 0.12, 0.25, 0.38, 0.55, 0.8];
    const fwd = ages.map(snap);
    const back = [...ages].reverse().map(snap).reverse();
    expect(back).toEqual(fwd);
    // 3 carriers × 2 per event, every 0.1 s over their 0.4 s: 4 events, each child living 0.3 s
    expect(fwd[0].length).toBe(6);
    expect(Math.max(...fwd.map((f) => f.length))).toBeGreaterThan(6);
    expect(fwd.at(-1)?.length).toBe(0); // the last event (0.3 s) is over by 0.6 s
    for (const p of fwd.flat()) expect(Number.isFinite(p.x + p.y + p.z)).toBe(true);
  });
});

describe('effect-set lights (unit 52)', () => {
  const light = (role: string, over: Partial<FxEffectLight> = {}): FxEffectLight => ({
    role,
    set: '5',
    entity: '6',
    color: [1, 0.4524, 0.2143],
    radius: 5,
    lumens: 137325,
    entityColor: [1, 1, 1],
    params: { 'Light Intensity': 18 },
    curve: { t: [0, 0.0417, 0.125, 0.2083, 0.3, 1], v: [0.72, 1, 0.205, 0.067, 0, 0] },
    curves: [],
    ...over,
  });

  it('takes the colour, radius and curve; the peak stays the estimate', () => {
    const base = estimateOf('frag').light;
    if (!base) throw new Error('frag has a light');
    const l = decodedLight(light('frag'), base);
    expect(l.peak).toBe(base.peak);
    expect(l.color).toEqual([1, 0.4524, 0.2143]);
    expect(l.radius).toBe(5);
    expect(l.dur).toBeCloseTo(0.3); // out at the first key after the last lit one
    expect(l.curve?.v[1]).toBe(1);
    expect(l.src).toBe('5/6');
    // a curve that never lights keeps the estimate's shape
    const dark = decodedLight(light('frag', { curve: { t: [0, 1], v: [0, 0] } }), base);
    expect(dark.curve).toBeUndefined();
    expect(dark.dur).toBe(base.dur);
  });

  it('applies the decoded roles to the recipes and the muzzle light', () => {
    setDecodedRecipes(
      buildDecodedRecipes({
        sprites: SPRITES,
        effects: [effect('frag', [plume()])],
        lights: [
          light('frag'),
          light('stun', { curve: undefined, radius: 8, color: [1, 1, 1] }),
          light('muzzle', { radius: 2.4, curve: { t: [0, 0.05, 0.058], v: [1, 1, 0] } }),
          light('smoke'), // decoded, not applied (docs/research/fx.md)
        ],
      }),
    );
    expect(recipeOf('frag').light?.radius).toBe(5);
    expect(recipeOf('stun').light?.radius).toBe(8);
    expect(recipeOf('stun').layers).toBe(estimateOf('stun').layers);
    expect(recipeOf('smoke').light).toEqual(estimateOf('smoke').light);
    expect(muzzleLight().radius).toBe(2.4);
    expect(muzzleLight().dur).toBeCloseTo(0.058);
    // the intensity follows the keyed curve: peak at 0.0417 s, a fifth at 0.125 s, out after 0.3 s
    const peak = recipeOf('frag').light?.peak ?? 0;
    expect(eventLight(ev('frag'), 0.0417)?.intensity).toBeCloseTo(peak);
    expect(eventLight(ev('frag'), 0.125)?.intensity).toBeCloseTo(peak * 0.205);
    expect(eventLight(ev('frag'), 0.31)).toBeNull();
    setDecodedRecipes(new Map());
    expect(muzzleLight()).toBe(MUZZLE_LIGHT);
  });

  it("tints the muzzle flash with its mesh material's emission, else unit 42's colours", () => {
    const flash: FxMeshMaterial = {
      role: 'muzzle',
      set: '1',
      material: '2',
      emissiveColor: [0.9804, 0.8745, 0.4902],
      color: [0.9551, 0.7379, 0.2051],
      emissiveStrength: 0.9229,
      intensity: 16,
      opacity: 0.0588,
    };
    const tint = meshTint(flash);
    expect(tint[0]).toBeCloseTo(0.9551 * 16 * 0.0588);
    expect(tint[2]).toBeCloseTo(0.193, 3);
    expect(muzzleFlashTint()).toEqual({ side: MUZZLE.petal, core: MUZZLE.core });
    const lib = { sprites: SPRITES, effects: [], meshes: [flash] };
    setDecodedRecipes(buildDecodedRecipes(lib));
    expect(muzzleFlashTint()).toEqual({ side: tint, core: tint });
    expect(muzzleLight()).toBe(MUZZLE_LIGHT); // a tint alone leaves the light estimated
    // the unit 50 A/B drops it
    setDecodedRecipes(buildDecodedRecipes(withoutUnit52(lib)));
    expect(muzzleFlashTint()).toEqual({ side: MUZZLE.petal, core: MUZZLE.core });
    setDecodedRecipes(new Map());
  });
});

describe('game data (unit 59)', () => {
  const light = (role: string, over: Partial<FxEffectLight> = {}): FxEffectLight => ({
    role,
    set: '5',
    entity: '6',
    color: [1, 0.4524, 0.2143],
    radius: 5,
    lumens: 137325,
    entityColor: [1, 1, 1],
    params: { 'Light Intensity': 18 },
    curve: { t: [0, 0.0417, 0.3], v: [0.72, 1.0115, 0] },
    curves: [],
    candela: 91144,
    multiplier: 18,
    colorRaw: [0.84, 0.38, 0.18],
    ...over,
  });
  const screen = (over: Partial<FxScreenEffect> = {}): FxScreenEffect => ({
    role: 'stun',
    detonation: '1',
    status: '2',
    set: '3',
    inner: 3,
    outer: 15,
    fadeTime: 2.8,
    curve: { t: [0, 0.6, 2.8], v: [1, 1, 0] },
    curves: [],
    ...over,
  });
  const ENVELOPE = { t: [0, 0.94, 12.04, 13.98], v: [0, 1, 1, 0] };
  const SMOKE_CURVES = [
    { cls: 'b99ea01c', t: [0, 0.99], v: [0, 1] },
    { cls: 'b99ea01c', t: [0, 0.94, 12.04, 13.98], v: [0, 1, 1, 0] },
  ];

  it("carries the light's peak in candela (× the curve's stored peak)", () => {
    const base = estimateOf('frag').light;
    if (!base) throw new Error('frag has a light');
    expect(decodedLight(light('frag'), base).cd).toBeCloseTo(91144 * 1.0115);
    expect(decodedLight(light('frag', { curve: undefined }), base).cd).toBe(91144);
    expect(decodedLight(light('frag', { candela: undefined }), base).cd).toBeUndefined();
    expect(decodedLight(light('frag'), base).peak).toBe(base.peak); // the estimate stays the fallback
  });

  it("takes the white-out's radii and curve, stretched to the status effect's fade time", () => {
    const base = estimateOf('stun').blind;
    if (!base) throw new Error('stun blinds');
    const stun = screenBlind(screen(), base);
    expect(stun).toMatchObject({ near: 3, far: 15, hold: 0.6, curve: { t: [0, 0.6, 2.8], v: [1, 1, 0] } });
    expect(stun.fade).toBeCloseTo(2.2);
    expect(stun.max).toBe(base.max);
    const pop = screenBlind(screen({ role: 'flashPop', fadeTime: 1.6 }), base);
    expect(pop.curve?.t).toEqual([0, 0.3429, 1.6]);
    expect(pop.hold).toBe(0.3429);
    // no curve: the radii only; bad radii: the estimate
    const bare = screenBlind(screen({ curve: undefined, fadeTime: undefined }), base);
    expect(bare).toEqual({ ...base, near: 3, far: 15 });
    expect(screenBlind(screen({ inner: 5, outer: 2, curve: undefined }), base)).toEqual(base);
  });

  it("takes the smoke set's envelope and still puffs; other curves leave the cloud", () => {
    const base = estimateOf('smoke').cloud;
    if (!base) throw new Error('smoke is a cloud');
    const c = smokeSetCloud(base, SMOKE_CURVES);
    expect(c.envelope).toEqual(ENVELOPE);
    expect(c.expand).toBe(1e-3);
    expect(c.drift).toBe(0);
    expect(smokeSetCloud(base, [SMOKE_CURVES[0]])).toBe(base);
  });

  it('applies screens and set curves to the recipes; the A/B library drops them', () => {
    const lib = {
      sprites: SPRITES,
      effects: [],
      lights: [light('frag')],
      screens: [screen(), screen({ role: 'flashPop', fadeTime: 1.6 }), screen({ role: 'frag' })],
      setCurves: [{ role: 'smoke', set: '9', curves: SMOKE_CURVES }],
    };
    setDecodedRecipes(buildDecodedRecipes(lib));
    try {
      expect(recipeOf('stun').blind?.far).toBe(15);
      expect(recipeOf('flashPop').blind?.curve?.t.at(-1)).toBe(1.6);
      expect(recipeOf('frag').blind).toBeUndefined(); // a role without a white-out gains none
      expect(recipeOf('smoke').cloud?.envelope).toEqual(ENVELOPE);
      expect(recipeOf('frag').light?.cd).toBeCloseTo(91144 * 1.0115);
      const off = withoutUnit59(lib);
      expect(off.screens).toBeUndefined();
      expect(off.setCurves).toBeUndefined();
      expect(off.lights?.[0]).not.toHaveProperty('candela');
      expect(off.lights?.[0].radius).toBe(5);
      setDecodedRecipes(buildDecodedRecipes(off));
      expect(recipeOf('stun').blind).toEqual(estimateOf('stun').blind);
      expect(recipeOf('smoke').cloud).toEqual(estimateOf('smoke').cloud);
      expect(recipeOf('frag').light?.cd).toBeUndefined();
    } finally {
      setDecodedRecipes(new Map());
    }
  });
});
