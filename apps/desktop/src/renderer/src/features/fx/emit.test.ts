import type { Vec3 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { DURATION, type FxKind, PRIORITY } from './catalog';
import {
  blindAt,
  cloudDensityAt,
  cloudEnvelope,
  cloudOpticalDepth,
  type EmitEnv,
  emitActive,
  emitEvent,
  emitMuzzleFlash,
  emitMuzzleWisp,
  eventLight,
  FLAT_ENV,
  flashExposure,
  flashView,
  keyed,
  muzzleScaleOf,
  type Particle,
  type Sink,
} from './emit';
import { MUZZLE, recipeOf, setDecodedRecipes } from './recipes';
import { SpriteTable, setSprites } from './sprites';
import { durationOf, type FxEvent } from './timeline';

const FIELDS: (keyof Particle)[] = [
  'x',
  'y',
  'z',
  'w',
  'h',
  'rot',
  'r',
  'g',
  'b',
  'a',
  'tile',
  'add',
  'lit',
  'sx',
  'sy',
  'sz',
  'sun',
];

class Rec implements Sink {
  data: number[] = [];
  n = 0;
  constructor(private readonly cap = Number.POSITIVE_INFINITY) {}
  push(p: Particle): boolean {
    if (this.n >= this.cap) return false;
    for (const f of FIELDS) this.data.push(p[f]);
    this.n++;
    return true;
  }
}

const SPANS: Partial<Record<FxKind, number>> = { fire: 9, volcan: 9, thermite: 5.5, fireSpan: 4 };

function ev(kind: FxKind, id = 7, t = 10, pos: Vec3 = [1, 2, 3], normal?: Vec3): FxEvent {
  const span = SPANS[kind] ?? 0;
  return {
    id,
    kind,
    t,
    end: t + durationOf(kind, span),
    pos,
    normal,
    span,
    source: 'test',
    priority: PRIORITY[kind],
  };
}

/** Walls in some directions, cached like the system does. */
const WALL_ENV: EmitEnv = {
  ground: (e) => e.pos[2] - 0.5,
  reach: (_e, i, dir) => (dir[0] > 0.5 ? 0.4 : i % 7 === 0 ? 0.7 : 1),
  sunVis: () => 0.6,
  density: 1,
};

function snapshot(e: FxEvent, age: number, env: EmitEnv = WALL_ENV): number[] {
  const s = new Rec();
  emitEvent(e, age, env, s);
  return s.data;
}

const KINDS = (Object.keys(DURATION) as FxKind[]).filter((k) => k !== 'none');
const AGES = [0, 0.004, 0.016, 0.05, 0.12, 0.3, 0.7, 1.5, 3, 5, 8, 9.6, 11, 12.9];

describe('seek-exactness', () => {
  it('every effect is a pure function of its age (query order does not matter)', () => {
    for (const kind of KINDS) {
      const e = ev(kind, 3, 10, [1, 2, 3], [0, 0, 1]);
      const fresh = AGES.map((a) => snapshot(e, a));
      const reverse = [...AGES].reverse().map((a) => snapshot(e, a));
      reverse.reverse();
      const shuffled = new Map<number, number[]>();
      for (const i of [5, 0, 13, 2, 9, 1, 12, 4, 7, 3, 11, 6, 10, 8]) shuffled.set(i, snapshot(e, AGES[i]));
      for (let i = 0; i < AGES.length; i++) {
        expect(reverse[i], `${kind} @${AGES[i]} reverse`).toEqual(fresh[i]);
        expect(shuffled.get(i), `${kind} @${AGES[i]} shuffled`).toEqual(fresh[i]);
      }
    }
  });

  it('emits something while alive and nothing before the start or after the end', () => {
    for (const kind of KINDS) {
      const e = ev(kind);
      const dur = e.end - e.t;
      expect(snapshot(e, -0.01), kind).toEqual([]);
      expect(snapshot(e, dur + 0.01), kind).toEqual([]);
      const alive = [0.02, 0.1, 0.4, dur * 0.5].some((a) => snapshot(e, a).length > 0);
      expect(alive, kind).toBe(true);
    }
  });

  it('particles are finite and sane', () => {
    for (const kind of KINDS) {
      const e = ev(kind, 11, 10, [0, 0, 0], [0, 1, 0]);
      for (const a of AGES) {
        const d = snapshot(e, a);
        for (let i = 0; i < d.length; i += FIELDS.length) {
          for (let k = 0; k < FIELDS.length; k++)
            expect(Number.isFinite(d[i + k]), `${kind} ${FIELDS[k]}`).toBe(true);
          expect(d[i + 3], `${kind} w`).toBeGreaterThan(0);
          expect(d[i + 9], `${kind} alpha`).toBeGreaterThanOrEqual(0);
          expect(d[i + 9], `${kind} alpha`).toBeLessThanOrEqual(1.0001);
          expect(d[i + 10], `${kind} tile`).toBeGreaterThanOrEqual(0);
          expect(d[i + 10], `${kind} tile`).toBeLessThan(16);
        }
      }
    }
  });

  it('different events of the same kind differ (seeded by id)', () => {
    expect(snapshot(ev('frag', 1), 0.3)).not.toEqual(snapshot(ev('frag', 2), 0.3));
  });

  it('settled particles do not sink below the ground', () => {
    const e = ev('frag', 5, 10, [0, 0, 1]);
    const d = snapshot(e, 4, FLAT_ENV);
    for (let i = 0; i < d.length; i += FIELDS.length) expect(d[i + 2]).toBeGreaterThan(0.94);
  });

  it('quality density scales particle counts', () => {
    const e = ev('smoke');
    const full = new Rec();
    const half = new Rec();
    emitEvent(e, 4, WALL_ENV, full);
    emitEvent(e, 4, { ...WALL_ENV, density: 0.5 }, half);
    expect(half.n).toBeLessThan(full.n * 0.7);
    expect(half.n).toBeGreaterThan(0);
  });
});

describe('particle cap', () => {
  it('a full sink stops emission and reports it', () => {
    const s = new Rec(20);
    expect(emitEvent(ev('smoke'), 4, WALL_ENV, s)).toBe(-1);
    expect(s.n).toBe(20);
  });

  it('under overflow clouds are kept and impact puffs dropped first', () => {
    const smoke = ev('smoke', 100, 10);
    const smokeOnly = new Rec();
    emitEvent(smoke, 4, WALL_ENV, smokeOnly);
    const puffs = Array.from({ length: 40 }, (_, i) => ev('impactPuff', i, 13.9, [i, 0, 1], [0, 0, 1]));
    const s = new Rec(smokeOnly.n + 10);
    const active = [...puffs, smoke];
    expect(emitActive(active, 14, WALL_ENV, s)).toBe(false);
    expect(active[0]).toBe(smoke);
    expect(s.data.slice(0, smokeOnly.data.length)).toEqual(smokeOnly.data);
  });

  it('a round with every effect at once fits the system cap at peak', () => {
    const all = KINDS.map((k, i) => ev(k, i, 10, [i * 3, 0, 0], [0, 0, 1]));
    for (const age of [0.05, 0.3, 1, 3]) {
      const s = new Rec();
      for (const e of all) emitEvent(e, age, WALL_ENV, s);
      expect(s.n, `age ${age}`).toBeLessThan(4096);
    }
  });
});

describe('smoke clouds', () => {
  const smoke = ev('smoke', 1, 0, [0, 0, 0]);
  const c = recipeOf('smoke').cloud;
  const ground = -0.05;
  const through = (age: number, h = 1.2) =>
    cloudOpticalDepth([{ ev: smoke, age, ground }], [-8, 0.3, h], [8, 0.3, h]);

  it('last about 10 s, then dissipate', () => {
    expect(c).toBeDefined();
    if (!c) return;
    expect(cloudEnvelope(c, 0.5)).toBeGreaterThan(0.9);
    expect(cloudEnvelope(c, 8)).toBe(1);
    expect(cloudEnvelope(c, 10)).toBeGreaterThan(0.5);
    expect(cloudEnvelope(c, 11)).toBeLessThan(0.5);
    expect(cloudEnvelope(c, 12.2)).toBe(0);
  });

  it('expand, are opaque in the middle and block sight lines', () => {
    const d03 = through(0.3);
    const d3 = through(3);
    expect(d3).toBeGreaterThan(d03);
    expect(d3).toBeGreaterThan(2);
    expect(through(13)).toBe(0);
    expect(cloudDensityAt(smoke, 4, [0, 0, 1.0], ground)).toBeGreaterThan(0.7);
    expect(cloudDensityAt(smoke, 4, [7, 0, 1.0], ground)).toBe(0);
    // a sight line 8 m away is clear
    expect(cloudOpticalDepth([{ ev: smoke, age: 4, ground }], [-8, 8, 1.2], [8, 8, 1.2])).toBe(0);
  });

  it('puffs spread wider as the cloud expands', () => {
    const spread = (age: number) => {
      const d = snapshot(smoke, age, FLAT_ENV);
      let m = 0;
      for (let i = 0; i < d.length; i += FIELDS.length) m = Math.max(m, Math.hypot(d[i], d[i + 1]));
      return m;
    };
    expect(spread(0.3)).toBeLessThan(spread(3));
  });

  it('walls stop the cloud', () => {
    const open = snapshot(smoke, 4, FLAT_ENV);
    const walled = snapshot(smoke, 4, { ...FLAT_ENV, reach: (_e, _i, dir) => (dir[0] > 0 ? 0.2 : 1) });
    const maxX = (d: number[]) => {
      let m = 0;
      for (let i = 0; i < d.length; i += FIELDS.length) m = Math.max(m, d[i]);
      return m;
    };
    expect(maxX(walled)).toBeLessThan(maxX(open) * 0.6);
  });

  it('gas is a cloud too, thinner than smoke', () => {
    const gas = ev('gas', 1, 0, [0, 0, 0]);
    expect(cloudDensityAt(gas, 4, [0, 0, 1], ground)).toBeGreaterThan(0);
    expect(cloudDensityAt(gas, 4, [0, 0, 1], ground)).toBeLessThan(
      cloudDensityAt(smoke, 4, [0, 0, 1], ground),
    );
  });
});

describe('lights', () => {
  it('explosion light flashes and dies quickly', () => {
    const e = ev('frag', 1, 0);
    const peak = eventLight(e, 0.03)?.intensity ?? 0;
    expect(peak).toBeGreaterThan(50);
    expect(eventLight(e, 0.3)?.intensity ?? 0).toBeLessThan(peak);
    expect(eventLight(e, 2)).toBeNull();
    expect(eventLight(e, -0.01)).toBeNull();
  });

  it('fire light lasts for the burn span', () => {
    const e = ev('fire', 1, 0);
    expect(eventLight(e, 4)?.intensity ?? 0).toBeGreaterThan(0);
    expect(eventLight(e, 4)).toEqual(eventLight(e, 4));
    expect(eventLight(e, e.span + 1)).toBeNull();
  });

  it('smoke and impact puffs carry no light', () => {
    expect(eventLight(ev('smoke', 1, 0), 0.1)).toBeNull();
    expect(eventLight(ev('impactPuff', 1, 0), 0.01)).toBeNull();
  });
});

describe('stun blindness', () => {
  const spec = recipeOf('stun').blind;
  it('needs line of sight and falls off with distance and facing', () => {
    expect(spec).toBeDefined();
    if (!spec) return;
    const eye: Vec3 = [0, 0, 1.6];
    const fwd: Vec3 = [0, 1, 0];
    expect(flashExposure(spec, eye, fwd, [0, 2, 1.6], true)).toBeCloseTo(1, 5);
    expect(flashExposure(spec, eye, fwd, [0, 2, 1.6], false)).toBe(0);
    expect(flashExposure(spec, eye, fwd, [0, -2, 1.6], true)).toBeCloseTo(0.35, 5);
    expect(flashExposure(spec, eye, fwd, [0, 6, 1.6], true)).toBeGreaterThan(0);
    expect(flashExposure(spec, eye, fwd, [0, 6, 1.6], true)).toBeLessThan(1);
    expect(flashExposure(spec, eye, fwd, [0, 11, 1.6], true)).toBe(0);
  });

  it('holds white, then fades within a few seconds', () => {
    if (!spec) return;
    expect(blindAt(spec, 1, 0)).toBe(spec.max);
    expect(blindAt(spec, 1, spec.hold * 0.9)).toBe(spec.max);
    expect(blindAt(spec, 1, spec.hold + 1)).toBeLessThan(0.5);
    expect(blindAt(spec, 1, 8)).toBe(0);
    expect(blindAt(spec, 0.4, 0)).toBeLessThan(blindAt(spec, 1, 0));
    expect(blindAt(spec, 1, -0.1)).toBe(0);
  });
});

describe('muzzle', () => {
  const m = { pos: [1, 2, 3] as Vec3, fwd: [0, 1, 0] as Vec3 };
  it('flash lasts a couple of frames, the wisp under a second', () => {
    const a = new Rec();
    expect(emitMuzzleFlash(m, 0.01, 4, a)).toBeGreaterThanOrEqual(2);
    expect(emitMuzzleFlash(m, MUZZLE.flash + 0.001, 4, new Rec())).toBe(0);
    expect(emitMuzzleWisp(m, 0.3, 4, 0, new Rec())).toBe(1);
    expect(emitMuzzleWisp(m, MUZZLE.wisp + 0.01, 4, 0, new Rec())).toBe(0);
  });

  it('is deterministic per round seed', () => {
    const a = new Rec();
    const b = new Rec();
    emitMuzzleFlash(m, 0.02, 9, a);
    emitMuzzleFlash(m, 0.02, 9, b);
    expect(a.data).toEqual(b.data);
  });

  it('the petals stretch along the barrel', () => {
    const a = new Rec();
    emitMuzzleFlash(m, 0.01, 4, a);
    const petal = a.data.slice(FIELDS.length, FIELDS.length * 2);
    expect(petal[14]).toBeGreaterThan(0.1); // sy (barrel along +y)
    expect(Math.abs(petal[13])).toBeLessThan(1e-9);
  });
});

describe('keyed curves (unit 52)', () => {
  it('interpolate linearly between keys and hold past the ends', () => {
    const c = { t: [0, 0.1, 0.3], v: [0.5, 1, 0] };
    expect(keyed(c, -1)).toBe(0.5);
    expect(keyed(c, 0.05)).toBeCloseTo(0.75);
    expect(keyed(c, 0.2)).toBeCloseTo(0.5);
    expect(keyed(c, 5)).toBe(0);
    expect(keyed({ t: [], v: [] }, 0)).toBe(0);
  });
});

describe('mesh muzzle flash (unit 52)', () => {
  const m = { pos: [1, 2, 3] as Vec3, fwd: [0, 1, 0] as Vec3 };
  const sprite = (key: string, cell: number) => ({
    key,
    map: '1',
    effect: '2',
    verified: true,
    mode: 'variants',
    rgb: 'color',
    cell,
    count: 8,
    grid: [1, 8],
    gridSource: 'table',
    sheetFrames: 8,
    aspect: 1,
    rotated: key === 'fx.muzzleSide',
    format: 'bc3',
    width: 256,
    height: 1024,
    tier: 1,
    coverage: 'alpha',
    lum: 0.5,
    sat: 0.5,
    mean: [0.9, 0.6, 0.3],
  });
  const lib = {
    atlas: { uri: '', width: 2048, height: 2048, format: 'rgba8', cell: 128, grid: 16, reserved: 16, pad: 2 },
    sprites: [sprite('fx.muzzleSide', 16), sprite('fx.muzzleMid', 24), sprite('fx.muzzleStar', 32)],
  } as unknown as ConstructorParameters<typeof SpriteTable>[0];

  it('draws the side flame from the muzzle along the barrel, the small flames and the star facing the camera', () => {
    setSprites(new SpriteTable(lib));
    try {
      const a = new Rec();
      expect(emitMuzzleFlash(m, 0.01, 4, a)).toBe(3);
      const at = (k: number, f: keyof Particle) => a.data[k * FIELDS.length + FIELDS.indexOf(f)];
      // side flame: centred half its length out, a streak of its full length along +y
      expect(at(0, 'y')).toBeCloseTo(2 + MUZZLE.mesh.side[0] / 2);
      expect(at(0, 'sy')).toBeCloseTo(MUZZLE.mesh.side[0]);
      expect(at(0, 'w')).toBeCloseTo(MUZZLE.mesh.side[1]);
      // the camera-facing parts: no streak, square, at their mesh offsets
      expect(at(1, 'sy')).toBe(0);
      expect(at(1, 'w')).toBeCloseTo(MUZZLE.mesh.mid);
      expect(at(2, 'y')).toBeCloseTo(2 + MUZZLE.mesh.starAt);
      for (let k = 0; k < 3; k++) {
        expect(at(k, 'add')).toBe(1);
        expect(at(k, 'lit')).toBe(0);
      }
      // one variant row per shot, the same for every part, and a pure function of the seed
      const b = new Rec();
      emitMuzzleFlash(m, 0.01, 4, b);
      expect(b.data).toEqual(a.data);
      expect(emitMuzzleFlash(m, MUZZLE.flash + 0.001, 4, new Rec())).toBe(0);
      // unit 42's colours until the flash material is decoded, then its emission on every part
      const rgb = (r: Rec, k: number) =>
        ['r', 'g', 'b'].map((f) => r.data[k * FIELDS.length + FIELDS.indexOf(f as keyof Particle)]);
      expect(rgb(a, 0)).toEqual(MUZZLE.petal);
      expect(rgb(a, 1)).toEqual(MUZZLE.core);
      setDecodedRecipes(new Map([['muzzle', { layers: [], scale: 1, tint: [0.9, 0.7, 0.19] }]]));
      const c = new Rec();
      emitMuzzleFlash(m, 0.01, 4, c);
      for (let k = 0; k < 3; k++)
        for (const [i, v] of [0.9, 0.7, 0.19].entries()) expect(rgb(c, k)[i]).toBeCloseTo(v);
    } finally {
      setDecodedRecipes(new Map());
      setSprites(new SpriteTable(null));
    }
  });

  it('shows the star plane from the front and the flame planes from the side', () => {
    setSprites(new SpriteTable(lib));
    try {
      expect(flashView(m, [1, 10, 3])).toEqual({ across: 1, along: 0 });
      const side = flashView(m, [6, 2, 3]);
      expect(side.across).toBeCloseTo(0);
      expect(side.along).toBeCloseTo(1);
      const alpha = (eye: Vec3) => {
        const r = new Rec();
        const n = emitMuzzleFlash(m, 0.01, 4, r, eye);
        const a = FIELDS.indexOf('a');
        const w = FIELDS.indexOf('w');
        return Array.from({ length: n }, (_, k) => [
          r.data[k * FIELDS.length + w],
          r.data[k * FIELDS.length + a],
        ]);
      };
      // from the front: the side streak and the star; from the side: the side streak and the small flames
      expect(alpha([1, 10, 3]).map(([w]) => w)).toEqual([MUZZLE.mesh.side[1], MUZZLE.mesh.star]);
      expect(alpha([6, 2, 3]).map(([w]) => w)).toEqual([MUZZLE.mesh.side[1], MUZZLE.mesh.mid]);
      // at 45°, both at ≈ 0.71 opacity
      const oblique = alpha([6, 7, 3]);
      expect(oblique).toHaveLength(3);
      expect(oblique[1][1]).toBeCloseTo(Math.SQRT1_2, 3);
      expect(oblique[2][1]).toBeCloseTo(Math.SQRT1_2, 3);
    } finally {
      setSprites(new SpriteTable(null));
    }
  });
});

describe('game data (unit 59)', () => {
  const m = { pos: [1, 2, 3] as Vec3, fwd: [0, 1, 0] as Vec3 };
  const sprite = (key: string, cell: number) => ({
    key,
    map: '1',
    effect: '2',
    verified: true,
    mode: 'variants',
    rgb: 'color',
    cell,
    count: 8,
    grid: [1, 8],
    gridSource: 'table',
    sheetFrames: 8,
    aspect: 1,
    rotated: key === 'fx.muzzleSide',
    format: 'bc3',
    width: 256,
    height: 1024,
    tier: 1,
    coverage: 'alpha',
    lum: 0.5,
    sat: 0.5,
    mean: [0.9, 0.6, 0.3],
  });
  const lib = {
    atlas: { uri: '', width: 2048, height: 2048, format: 'rgba8', cell: 128, grid: 16, reserved: 16, pad: 2 },
    sprites: [sprite('fx.muzzleSide', 16), sprite('fx.muzzleMid', 24), sprite('fx.muzzleStar', 32)],
  } as unknown as ConstructorParameters<typeof SpriteTable>[0];

  it("scales a barrel's flash by its mesh against the default flash", () => {
    expect(muzzleScaleOf(MUZZLE.meshExtent)).toEqual({ len: 1, width: 1 });
    const small = muzzleScaleOf([0.24, 0.24, 0.4]); // a table-2 flash hider
    expect(small.len).toBeCloseTo(0.4 / 0.7845, 4);
    expect(small.width).toBeCloseTo(0.24 / 0.5923, 4);
    expect(muzzleScaleOf([0, 0, 0])).toEqual({ len: 1, width: 1 });
    setSprites(new SpriteTable(lib));
    try {
      const at = (r: Rec, k: number, f: keyof Particle) => r.data[k * FIELDS.length + FIELDS.indexOf(f)];
      const a = new Rec();
      const b = new Rec();
      expect(emitMuzzleFlash(m, 0.01, 4, a)).toBe(3);
      expect(emitMuzzleFlash(m, 0.01, 4, b, undefined, { len: 1, width: 1 })).toBe(3);
      expect(b.data).toEqual(a.data);
      const c = new Rec();
      emitMuzzleFlash(m, 0.01, 4, c, undefined, small);
      expect(at(c, 0, 'sy')).toBeCloseTo(MUZZLE.mesh.side[0] * small.len);
      expect(at(c, 0, 'w')).toBeCloseTo(MUZZLE.mesh.side[1] * small.width);
      expect(at(c, 2, 'y')).toBeCloseTo(2 + MUZZLE.mesh.starAt * small.len);
      expect(at(c, 2, 'w')).toBeCloseTo(at(a, 2, 'w') * small.width);
    } finally {
      setSprites(new SpriteTable(null));
    }
  });

  it("follows the screen set's white-out curve, its shape the same at any exposure", () => {
    const base = recipeOf('stun').blind;
    if (!base) throw new Error('stun blinds');
    const spec = { ...base, curve: { t: [0, 0.6, 2.8], v: [1, 1, 0] } };
    expect(blindAt(spec, 1, 0)).toBe(spec.max);
    expect(blindAt(spec, 1, 0.6)).toBe(spec.max);
    expect(blindAt(spec, 1, 1.7)).toBeCloseTo(spec.max * 0.5);
    expect(blindAt(spec, 0.5, 0.6)).toBeCloseTo(spec.max * 0.5);
    expect(blindAt(spec, 1, 2.8)).toBe(0);
    expect(blindAt(spec, 1, -0.1)).toBe(0);
    expect(blindAt(spec, 0, 0.1)).toBe(0);
  });

  it("fades a cloud in and out with the set's envelope and keeps it seek-exact", () => {
    const base = recipeOf('smoke').cloud;
    if (!base) throw new Error('smoke is a cloud');
    const c = { ...base, envelope: { t: [0, 0.94, 12.04, 13.98], v: [0, 1, 1, 0] }, expand: 1e-3, drift: 0 };
    expect(cloudEnvelope(c, 0)).toBe(0);
    expect(cloudEnvelope(c, 0.47)).toBeCloseTo(0.5);
    expect(cloudEnvelope(c, 11.5)).toBe(1); // the estimate (hold 9 s, fade 2.8 s) is out by then
    expect(cloudEnvelope(c, 13.01)).toBeCloseTo(0.5);
    expect(cloudEnvelope(c, 14)).toBe(0);
    setDecodedRecipes(new Map([['smoke', { ...recipeOf('smoke'), cloud: c }]]));
    try {
      const smoke = ev('smoke', 3, 0, [0, 0, 0]);
      const fwd = [0.5, 4, 11.5, 13.5].map((age) => snapshot(smoke, age, FLAT_ENV));
      const back = [13.5, 11.5, 4, 0.5].map((age) => snapshot(smoke, age, FLAT_ENV)).reverse();
      expect(back).toEqual(fwd);
      expect(fwd[2].length).toBeGreaterThan(0);
      // still puffs: the same place at 4 s and 11.5 s
      const xs = (d: number[]) => d.filter((_, i) => i % FIELDS.length === 0);
      expect(xs(fwd[2])).toEqual(xs(fwd[1]));
    } finally {
      setDecodedRecipes(new Map());
    }
  });
});
