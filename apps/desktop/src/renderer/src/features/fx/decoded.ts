/**
 * Decoded game emitters → recipes (unit 50). The fx library (packages/forge/src/fx/emitters.ts) carries,
 * for every effect the renderer uses, the game's own emitter parameters: spawn count / rate / duration,
 * lifetime, speed and cone, acceleration, drag, size (or absolute size over the particle's age), roll
 * speed, colour over life and the sheet each emitter draws. Each visible emitter becomes one `Layer`; what
 * the effect resources do not hold (lights, the stun white-out, the smoke cloud's spread motion, the blend
 * mode) stays unit 42's estimate. docs/research/fx.md lists, per effect, what comes from where.
 *
 * Interpretations (not stored as such in the data, documented in the research notes):
 *  - blend: sheets drawn additively are the bright ones unit 42 already drew additively (fireball, glows,
 *    stars, streak sparks, rings, specks); the renderer module's blend flag is not decoded;
 *  - an emitter without a lifetime module lives 1 s;
 *  - velocity mode 4 with no cone spreads from the spawn shape: all directions for gadgets, a cone of the
 *    shape's angle around the normal for surface hits;
 *  - the colour factor scales the colour of additive emitters (fireball 5, sparks 0.7 …);
 *  - size curves run on the particle's age in seconds (`sizeSpan`), colour tables on normalised life.
 */
import type { FxEffectInfo, FxEmitterInfo, FxLibrary, FxLibrarySprite, FxRand } from '@r6/shared';
import type { FxKind } from './catalog';
import type { Dir, Layer, Range, Recipe } from './recipes';
import { estimateOf, L, TILE } from './recipes';

/** Sheets drawn additively (bright, emissive): the keys unit 42 drew with `add: 1`. */
const ADDITIVE = new Set([
  'fireball',
  'glow',
  'star',
  'petal',
  'spark',
  'sparkBurst',
  'ring',
  'arc',
  'fx.glitter',
  'fx.flare',
  'fx.arc',
]);

/** Most particles one decoded layer may draw (the frag's 150 sparks fit; keeps one event bounded). */
export const DECODED_MAX_COUNT = 160;

/** Lifetime of emitters that have no lifetime module (interpretation). */
const DEFAULT_LIFE = 1;

/** Longest size-curve domain (s) the decoder trusts; the used effects span ≤ 5 s, one outlier 93 s. */
const MAX_CURVE_SPAN = 10;

/** Procedural fallback tile of a sprite key (unit 42's atlas), used when the cell is missing. */
export function tileOf(key: string): Range {
  if (key === 'flame') return TILE.flame;
  if (key === 'fireball' || key === 'fx.ball') return TILE.fireball;
  if (key === 'glow' || key === 'spark' || key === 'fx.glitter' || key === 'sparkBurst') return TILE.glow;
  if (key === 'star' || key === 'fx.flare') return TILE.star;
  if (key === 'petal') return TILE.petal;
  if (key === 'ring') return TILE.ring;
  if (key === 'arc' || key === 'fx.arc') return TILE.arc;
  if (key === 'wisp') return TILE.wisp;
  if (key === 'debris' || key.endsWith('.debris') || key === 'blood.drops') return TILE.debris;
  if (key === 'dust' || key.endsWith('.dust') || key.startsWith('blood.')) return TILE.dust;
  return TILE.smoke;
}

const mean = (r: FxRand | undefined, d = 0) => (r ? r[0] + r[1] / 2 : d);
const range = (r: FxRand | undefined, d: Range = [0, 0]): Range =>
  r ? [Math.min(r[0], r[0] + r[1]), Math.max(r[0], r[0] + r[1])] : d;
const rad = (deg: number) => (deg * Math.PI) / 180;

/**
 * Particles an emitter spawns. A burst (or an emitter with no emission time) spawns its count; one that
 * emits at a rate over a duration spawns rate × duration, capped by its count (0 = no cap). Evidence: the
 * frag's ring and flash say count 1 at 600/s for 0.04 s (one ring), the stun's flecks count 0 at 280/s for
 * 0.05 s (they do show) — interpretation.
 */
export function spawnCount(e: FxEmitterInfo): number {
  const s = e.spawn;
  if (!s) return 0;
  const n = Math.max(0, mean(s.count));
  let total = n;
  if (!s.burst && s.duration > 0) {
    const emitted = Math.max(0, mean(s.rate)) * s.duration;
    total = n > 0 ? Math.min(n, Math.max(1, emitted)) : emitted;
  }
  return Math.min(DECODED_MAX_COUNT, Math.round(total));
}

/**
 * Speed and drag of an emitter whose scalar life curve (module 6713F006) decays (5 → 0.3 on the concrete
 * dust jet): read as its speed over life in m/s, fitted with the closed-form exponential (speed = curve at
 * birth, drag from the decay over the first quarter of life). Interpretation: with the velocity module's
 * 14.75 m/s instead, the jet would cross 4 m in its 0.3 s.
 */
function lifeCurveMotion(e: FxEmitterInfo): { speed: Range; drag: number } | null {
  const c = e.lifeCurve?.samples;
  if (!c || c.length < 4 || !e.life) return null;
  const v0 = c[0][0];
  const q = c[Math.round((c.length - 1) / 4)][0];
  if (!(v0 > 0) || !(q > 0) || q >= v0) return null;
  const k = Math.log(v0 / q) / 0.25 / Math.max(0.05, mean(e.life));
  return { speed: [v0, v0], drag: k };
}

/** Peak opacity of an emitter's colour table (0 when it never shows). */
function peakAlpha(e: FxEmitterInfo): number {
  if (!e.color) return 1;
  let m = 0;
  for (const s of e.color.samples) m = Math.max(m, s[0]);
  return m;
}

/** Whether surfaces orient the effect (impacts, blood) or the world up axis does (gadgets). */
const surfaceRole = (role: string) => role.startsWith('impact.') || role === 'blood';

function direction(e: FxEmitterInfo, role: string): { dir: Dir; spread: number } {
  const axis: Dir = surfaceRole(role) ? 'normal' : 'up';
  const cone = e.cone ?? 0;
  if (cone >= 3.1) return { dir: 'sphere', spread: Math.PI };
  if (cone > 0.01) return { dir: axis, spread: cone };
  if (e.velocityMode === 4) {
    if (!surfaceRole(role)) return { dir: 'sphere', spread: Math.PI };
    return { dir: axis, spread: Math.max(0.1, rad(Math.min(90, e.shape?.angle ?? 30))) };
  }
  return { dir: axis, spread: 0.05 };
}

/** One layer from one emitter, or null when it draws nothing the renderer can show. */
export function emitterLayer(
  e: FxEmitterInfo,
  index: number,
  effect: string,
  role: string,
  sprites: ReadonlyMap<string, FxLibrarySprite>,
): Layer | null {
  if (e.child || !e.spawn || !e.sprite || !sprites.has(e.sprite)) return null;
  // a size curve over 93 s on an emitter with no lifetime or colour module (the frag-family flare
  // spawner; every other used curve spans ≤ 5 s): its own life is unknown, so it is not drawn
  if (e.sizeCurve && e.sizeCurve.t1 > MAX_CURVE_SPAN) return null;
  const count = spawnCount(e);
  if (count < 1 || peakAlpha(e) < 0.02) return null;
  const add = ADDITIVE.has(e.sprite);
  const lr = e.life ? range(e.life) : ([DEFAULT_LIFE, DEFAULT_LIFE] as Range);
  const life: Range = [Math.max(0.02, lr[0]), Math.max(0.02, lr[0], lr[1])];
  const { dir, spread } = direction(e, role);
  const accel = e.accel ? e.accel[0][2] + e.accel[1][2] / 2 : 0;
  const spin = e.spin ? rad(Math.max(Math.abs(e.spin[0]), Math.abs(e.spin[0] + e.spin[1]))) : 0;
  const shape = e.shape && e.shape.type !== 0 ? Math.min(3, e.shape.radius) : 0;
  const delay: Range = e.spawn.burst ? [0, 0] : [0, Math.max(0, e.spawn.duration)];
  const layer = L({
    tiles: tileOf(e.sprite),
    key: e.sprite,
    count,
    add: add ? 1 : 0,
    lit: add ? 0 : 1,
    delay,
    life,
    speed: e.speed ? range(e.speed) : [0, 0],
    dir,
    spread,
    drag: Math.max(0, mean(e.drag)),
    accel,
    offset: [0, shape],
    fadeIn: 0,
    fadeOut: 1,
    spin,
    floor: accel < -1,
    src: `${effect}/E${index}`,
  });
  if (e.sizeCurve) {
    const n = e.sizeCurve.samples.length;
    const c = new Float32Array(n * 4);
    e.sizeCurve.samples.forEach((s, i) => {
      // [x base, x range, y base, y range]; curves without a random range give [x, y]
      if (e.sizeCurve?.rand) c.set([s[0], s[1], s[2], s[3]], i * 4);
      else c.set([s[0], 0, s[1], 0], i * 4);
    });
    layer.sizeCurve = c;
    if (e.sizeCurve.age) layer.sizeSpan = e.sizeCurve.age;
    layer.size = [1, 1];
  } else if (e.size) {
    layer.size = range([e.size.base[0], e.size.range[0]]);
    const w = e.size.base[0] + e.size.range[0] / 2;
    const h = e.size.base[1] + e.size.range[1] / 2;
    if (w > 1e-4 && h > 1e-4 && Math.abs(h / w - 1) > 0.05) layer.aspect = h / w;
  }
  if (e.color) {
    const n = e.color.samples.length;
    const lut = new Float32Array(n * 4);
    for (const [i, s] of e.color.samples.entries()) lut.set([s[0], s[1], s[2], s[3]], i * 4);
    layer.lut = lut;
    layer.lutScale = add ? (e.colorFactor ?? 1) : 1;
    layer.color0 = [lut[1], lut[2], lut[3]];
    layer.color1 = [lut[(n - 1) * 4 + 1], lut[(n - 1) * 4 + 2], lut[(n - 1) * 4 + 3]];
  }
  if (e.sheet) {
    if (!e.sheet.animated) layer.frame = 'random';
    else if (!e.sheet.overLife && e.sheet.rate[0] > 0) {
      layer.frame = 'fps';
      layer.fps = e.sheet.rate[0] + e.sheet.rate[1] / 2;
    }
  }
  const lc = lifeCurveMotion(e);
  if (lc) {
    layer.speed = lc.speed;
    layer.drag = lc.drag;
  }
  if (e.stretch !== undefined) layer.stretch = 0.035; // streak module: length scale not decoded (unit 42's)
  if (e.shape && Math.abs(e.shape.offset[2]) > 1e-3) layer.lift = e.shape.offset[2];
  return layer;
}

/** Layers of every visible emitter of an effect, in effect order. */
export function effectLayers(
  eff: FxEffectInfo,
  role: string,
  sprites: ReadonlyMap<string, FxLibrarySprite>,
): Layer[] {
  const out: Layer[] = [];
  eff.emitters?.forEach((e, i) => {
    const l = emitterLayer(e, i, eff.uid, role, sprites);
    if (l) out.push(l);
  });
  return out;
}

/**
 * The smoke grenade's cloud from its emitters: the puffs (31 emitters, 14 s each) sit on a dome of rings
 * (radius 2.1 → 0.35 m at 0.46 → 2.53 m) and single puffs ±1.6 m out; their colour table fades them out
 * over the last 13–20 % of life. The spread motion (`expand`) and the opacity stay unit 42's.
 */
function smokeRecipe(eff: FxEffectInfo, base: Recipe): Recipe | null {
  const c0 = base.cloud;
  const ems = (eff.emitters ?? []).filter((e) => e.spawn && e.life && (e.size || e.sizeCurve));
  if (!c0 || ems.length < 3) return null;
  let count = 0;
  let radius = 0;
  let height = 0;
  let life = 0;
  let fadeFrom = 1;
  const sizes: number[] = [];
  let grey = 0;
  for (const e of ems) {
    count += spawnCount(e);
    const o = e.shape?.offset ?? [0, 0, 0];
    const r = Math.hypot(o[0], o[1]) + (e.shape && e.shape.type !== 0 ? e.shape.radius : 0);
    radius = Math.max(radius, r);
    height = Math.max(height, o[2]);
    life = Math.max(life, mean(e.life));
    if (e.size) sizes.push(Math.max(e.size.base[0], e.size.base[1]));
    const col = e.color?.samples;
    if (col) {
      // first sample after which the opacity drops below 99 % of its start
      const i = col.findIndex((s) => s[0] < col[0][0] * 0.99);
      if (i > 0) fadeFrom = Math.min(fadeFrom, (i - 1) / (col.length - 1));
      grey = Math.max(grey, (col[0][1] + col[0][2] + col[0][3]) / 3);
    }
  }
  sizes.sort((a, b) => a - b);
  const med = sizes.length ? sizes[sizes.length >> 1] : c0.size[0];
  const hold = life * fadeFrom;
  return {
    ...base,
    layers: [],
    cloud: {
      ...c0,
      count: Math.min(c0.count, count),
      radius: radius || c0.radius,
      height: height || c0.height,
      hold,
      fade: Math.max(0.5, life - hold),
      size: [med * 0.9, med * 1.1],
      color: grey > 0 ? [grey, grey, grey] : c0.color,
    },
  };
}

/** Fire: the flame layer from the fire effect's emitter; embers, smoke and glow stay unit 42's. */
function fireRecipe(layers: Layer[], base: Recipe): Recipe | null {
  const flame = layers.find((l) => l.key === 'flame');
  if (!flame) return null;
  return {
    ...base,
    layers: base.layers.map((l) =>
      l.tiles === TILE.flame && l.emit === 'loop'
        ? {
            ...flame,
            emit: 'loop',
            count: l.count,
            offset: l.offset,
            dir: 'up',
            spread: l.spread,
            lift: undefined,
          }
        : l,
    ),
  };
}

/** Roles decoded but drawn from estimates (the effect found is not the one the kind needs). */
const ESTIMATE_ROLES = new Set(['gas']);

/**
 * Kinds whose detonation is another kind's effect (reference chains in docs/research/fx.md): Ash's
 * breaching round (gadget 391794703535 → projectile 2733781093 → detonation 104281054845 → FX entity
 * 758322987) plays the frag effect 758322989.
 */
const SAME_EFFECT: Readonly<Record<string, string>> = { breachRound: 'frag' };

/** Decoded recipes by role from a loaded library (kinds whose effect is missing keep their estimate). */
export function buildDecodedRecipes(lib: Pick<FxLibrary, 'effects' | 'sprites'>): Map<string, Recipe> {
  const sprites = new Map(lib.sprites.map((s) => [s.key as string, s]));
  const out = new Map<string, Recipe>();
  for (const eff of lib.effects) {
    const role = eff.role;
    if (!role || !eff.emitters?.length || ESTIMATE_ROLES.has(role)) continue;
    const kind = role.startsWith('impact.') ? 'impactPuff' : role;
    const base = estimateOf(kind as Parameters<typeof estimateOf>[0]);
    const layers = effectLayers(eff, role, sprites);
    let r: Recipe | null;
    if (role === 'smoke') r = smokeRecipe(eff, base);
    else if (role === 'fire') r = fireRecipe(layers, base);
    else r = layers.length ? { ...base, scale: 1, layers } : null;
    if (r) out.set(role, r);
  }
  // kinds that detonate with another kind's effect keep their own light and timing, and take its layers
  for (const [kind, role] of Object.entries(SAME_EFFECT)) {
    const r = out.get(role);
    if (r?.layers.length) out.set(kind, { ...estimateOf(kind as FxKind), scale: 1, layers: r.layers });
  }
  return out;
}
