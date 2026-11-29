/**
 * Decoded game emitters → recipes (unit 50). The fx library (packages/forge/src/fx/emitters.ts) carries,
 * for every effect the renderer uses, the game's own emitter parameters: spawn count / rate / duration,
 * lifetime, speed and cone, acceleration, drag, size (or absolute size over the particle's age), roll
 * speed, colour over life and the sheet each emitter draws. Each visible emitter becomes one `Layer`.
 * Unit 52 adds the renderer flags (blend, emissive, distortion), the sub-emitter links (carrier and child
 * layers) and the effect sets' lights. What the data does not give (the stun white-out, the smoke cloud's
 * spread motion, the peak light intensity) stays unit 42's estimate. docs/research/fx.md lists, per effect,
 * what comes from where.
 *
 * Interpretations (not stored as such in the data, documented in the research notes):
 *  - blend before v3 (no renderer flags): sheets drawn additively are the bright ones unit 42 already drew
 *    additively (fireball, glows, stars, streak sparks, rings, specks);
 *  - an emitter without a lifetime module lives 1 s;
 *  - velocity mode 4 with no cone spreads from the spawn shape: all directions for gadgets, a cone of the
 *    shape's angle around the normal for surface hits;
 *  - the colour factor scales the colour of emissive emitters (fireball 5, sparks 0.7 …);
 *  - size curves run on the particle's age in seconds (`sizeSpan`), colour tables on normalised life.
 */
import type {
  FxEffectInfo,
  FxEffectLight,
  FxEmitterEvent,
  FxEmitterInfo,
  FxLibrary,
  FxLibrarySprite,
  FxMeshMaterial,
  FxRand,
  FxScreenEffect,
} from '@r6/shared';
import type { FxKind } from './catalog';
import type { BlindSpec, CloudSpec, Dir, Layer, LightSpec, Range, Recipe } from './recipes';
import { estimateOf, L, MUZZLE_LIGHT, TILE } from './recipes';

/**
 * Sheets drawn additively (bright, emissive): the keys unit 42 drew with `add: 1`. Only used for emitters
 * whose renderer flags are absent (libraries before v3); unit 52 reads the blend from the data.
 */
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

/** How an emitter takes part in a recipe besides drawing itself (unit 52). */
export interface EmitterRole {
  /** It is a sub-emitter, spawned by another emitter's particles through this event link. */
  link?: FxEmitterEvent;
  /** It draws nothing but spawns sub-emitters: kept as a hidden carrier layer. */
  carrier?: boolean;
}

/** One layer from one emitter, or null when it draws nothing the renderer can show. */
export function emitterLayer(
  e: FxEmitterInfo,
  index: number,
  effect: string,
  role: string,
  sprites: ReadonlyMap<string, FxLibrarySprite>,
  part: EmitterRole = {},
): Layer | null {
  const { link, carrier } = part;
  // a sub-emitter is drawn only through its parent's link
  if ((e.child || !e.spawn) && !link) return null;
  if (carrier) return carrierLayer(e, index, effect, role, link);
  if (!e.sprite || !sprites.has(e.sprite)) return null;
  // the distortion pass (a refraction map or a red ring mask) bends the image behind; it is not a sprite
  if (e.render?.distortion) return null;
  // a size curve over 93 s on an emitter with no lifetime or colour module (the frag-family flare
  // spawner; every other used curve spans ≤ 5 s): its own life is unknown, so it is not drawn
  if (e.sizeCurve && e.sizeCurve.t1 > MAX_CURVE_SPAN) return null;
  const count = link ? link.count : spawnCount(e);
  if (count < 1 || peakAlpha(e) < 0.02) return null;
  // unit 52: blend and lighting from the renderer module; before v3, the sheets unit 42 drew additively
  const add = e.render ? e.render.additive : ADDITIVE.has(e.sprite);
  const emissive = e.render ? e.render.emissive : add;
  const lr = e.life ? range(e.life) : ([DEFAULT_LIFE, DEFAULT_LIFE] as Range);
  const life: Range = [Math.max(0.02, lr[0]), Math.max(0.02, lr[0], lr[1])];
  const { dir, spread } = linkDirection(direction(e, role), link);
  const accel = e.accel ? e.accel[0][2] + e.accel[1][2] / 2 : 0;
  const spin = e.spin ? rad(Math.max(Math.abs(e.spin[0]), Math.abs(e.spin[0] + e.spin[1]))) : 0;
  const shape = e.shape && e.shape.type !== 0 ? Math.min(3, e.shape.radius) : 0;
  const delay: Range = !e.spawn || e.spawn.burst ? [0, 0] : [0, Math.max(0, e.spawn.duration)];
  const layer = L({
    tiles: tileOf(e.sprite),
    key: e.sprite,
    count,
    add: add ? 1 : 0,
    lit: emissive ? 0 : 1,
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
    // emissive emitters are drawn at colour × factor (fireball 5, sparks 0.7); lit ones take the scene light
    layer.lutScale = emissive ? (e.colorFactor ?? 1) : 1;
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
  if (link) linkLayer(layer, e, link);
  return layer;
}

/** A sub-emitter's cone is around its parent's direction (the `normal` the spawn passes in). */
function linkDirection(d: { dir: Dir; spread: number }, link: FxEmitterEvent | undefined) {
  if (!link || d.dir === 'sphere') return d;
  return { dir: 'normal' as Dir, spread: d.spread };
}

/** Sub-emitter fields of a layer (the parent's layer index is set by `effectLayers`). */
function linkLayer(layer: Layer, e: FxEmitterInfo, link: FxEmitterEvent): void {
  layer.delay = [0, 0];
  layer.emit = 'burst';
  layer.lift = undefined;
  layer.offset = [0, 0];
  layer.parent = {
    layer: -1,
    type: link.type,
    count: link.count,
    interval: link.type === 2 ? Math.max(0, link.param?.[0] ?? 0) : 0,
    // velocity mode 7: along the parent's direction (interpretation)
    inherit: e.velocityMode === 7,
  };
}

/** A carrier: an emitter with no sheet whose particles spawn sub-emitters (frag E4 / E10, nitro E6 / E9). */
function carrierLayer(
  e: FxEmitterInfo,
  index: number,
  effect: string,
  role: string,
  link: FxEmitterEvent | undefined,
): Layer | null {
  const count = link ? link.count : spawnCount(e);
  if (count < 1) return null;
  const lr = e.life ? range(e.life) : ([DEFAULT_LIFE, DEFAULT_LIFE] as Range);
  const { dir, spread } = linkDirection(direction(e, role), link);
  const accel = e.accel ? e.accel[0][2] + e.accel[1][2] / 2 : 0;
  const shape = e.shape && e.shape.type !== 0 ? Math.min(3, e.shape.radius) : 0;
  const layer = L({
    tiles: TILE.smoke,
    count,
    delay: !e.spawn || e.spawn.burst ? [0, 0] : [0, Math.max(0, e.spawn.duration)],
    life: [Math.max(0.02, lr[0]), Math.max(0.02, lr[0], lr[1])],
    speed: e.speed ? range(e.speed) : [0, 0],
    dir,
    spread,
    drag: Math.max(0, mean(e.drag)),
    accel,
    offset: [0, shape],
    src: `${effect}/E${index}`,
  });
  layer.hidden = true;
  if (e.shape && Math.abs(e.shape.offset[2]) > 1e-3) layer.lift = e.shape.offset[2];
  if (link) linkLayer(layer, e, link);
  return layer;
}

/**
 * Layers of every visible emitter of an effect, in effect order, with the sub-emitters their particles
 * spawn (unit 52): each linked child becomes a layer that names its parent's layer; a parent that draws
 * nothing is kept as a hidden carrier. Children whose parent is neither drawn nor carried are dropped.
 */
export function effectLayers(
  eff: FxEffectInfo,
  role: string,
  sprites: ReadonlyMap<string, FxLibrarySprite>,
): Layer[] {
  const ems = eff.emitters ?? [];
  // the first link naming an emitter makes it a sub-emitter of that parent
  const linkOf = new Map<number, { parent: number; link: FxEmitterEvent }>();
  ems.forEach((e, i) => {
    for (const ev of e.events ?? [])
      if (ev.child !== undefined && ev.child !== i && !linkOf.has(ev.child))
        linkOf.set(ev.child, { parent: i, link: ev });
  });
  const layers = new Map<number, Layer>();
  ems.forEach((e, i) => {
    const link = linkOf.get(i)?.link;
    let l = emitterLayer(e, i, eff.uid, role, sprites, { link });
    if (!l && e.events?.some((v) => v.child !== undefined))
      l = emitterLayer(e, i, eff.uid, role, sprites, { link, carrier: true });
    if (l) layers.set(i, l);
  });
  // drop orphans and carriers nobody uses, until stable
  for (let changed = true; changed; ) {
    changed = false;
    for (const [i, l] of layers) {
      const lk = linkOf.get(i);
      const orphan = !!l.parent && !(lk && layers.has(lk.parent));
      const idle = l.hidden && ![...layers.keys()].some((j) => linkOf.get(j)?.parent === i);
      if (orphan || idle) {
        layers.delete(i);
        changed = true;
      }
    }
  }
  const order = [...layers.keys()].sort((a, b) => a - b);
  const at = new Map(order.map((i, k) => [i, k]));
  const out = order.map((i) => layers.get(i) as Layer);
  order.forEach((i, k) => {
    const p = out[k].parent;
    const lk = linkOf.get(i);
    if (p && lk) p.layer = at.get(lk.parent) ?? -1;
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

/**
 * A recipe light from an effect set's light (unit 52): colour, radius and the intensity curve's shape and
 * length are the game's; the peak stays the estimate (`Light Intensity` has no known unit).
 */
export function decodedLight(l: FxEffectLight, base: LightSpec): LightSpec {
  const out: LightSpec = { ...base, color: l.color, radius: l.radius, src: `${l.set}/${l.entity}` };
  const c = l.curve;
  const max = c ? Math.max(0, ...c.v) : 0;
  if (c && max > 0 && c.t.length >= 2) {
    const v = c.v.map((x) => Math.max(0, x) / max);
    // the light is out at the first key after its last lit key
    let last = -1;
    for (let i = 0; i < v.length; i++) if (v[i] > 1e-3) last = i;
    const end = c.t[Math.min(c.t.length - 1, last + 1)];
    out.curve = { t: [...c.t], v };
    out.dur = Math.max(1 / 120, end);
    out.rise = 0;
    out.flicker = 0;
  }
  // unit 59: the game's peak (cd): candela at a curve value of 1 × the curve's peak as stored
  if (l.candela !== undefined && Number.isFinite(l.candela)) out.cd = l.candela * (c && max > 0 ? max : 1);
  return out;
}

/**
 * Unit 59: a blinding gadget's white-out from its screen effect: the detonation's radii and the screen set's
 * white-out curve, stretched to the status effect's fade-by-time value (the stun's 2.8 s is the curve's own
 * length, so only the flash pop's 1.6 s rescales it: an interpretation). The facing law and the peak stay
 * the estimate.
 */
export function screenBlind(sc: FxScreenEffect, base: BlindSpec): BlindSpec {
  const out: BlindSpec = { ...base };
  if (sc.outer > sc.inner && sc.inner >= 0) {
    out.near = sc.inner;
    out.far = sc.outer;
  }
  const c = sc.curve;
  const end = c?.t[c.t.length - 1] ?? 0;
  if (c && end > 0) {
    const k = sc.fadeTime && sc.fadeTime > 0 ? sc.fadeTime / end : 1;
    const t = c.t.map((x) => Math.round(x * k * 1e4) / 1e4);
    out.curve = { t, v: [...c.v] };
    let hold = 0;
    for (let i = 0; i < c.v.length && c.v[i] >= 0.999; i++) hold = t[i];
    out.hold = hold;
    out.fade = Math.max(1 / 120, t[t.length - 1] - hold);
  }
  return out;
}

/**
 * Unit 59: the smoke grenade's cloud as the set animates it: the fade (keyed curve 0 → 1 over 0.94 s, held,
 * → 0 from 12.0 to 14.0 s) and still puffs (its 31 emitters spawn every puff at t = 0 in place, speed
 * 0.001 m/s, no acceleration or drag, no spin).
 */
export function smokeSetCloud(c: CloudSpec, curves: readonly { t: number[]; v: number[] }[]): CloudSpec {
  const env = curves.find(
    (k) => k.v.length >= 3 && k.v[0] <= 0.01 && Math.max(...k.v) >= 0.99 && k.v[k.v.length - 1] <= 0.01,
  );
  if (!env) return c;
  return { ...c, envelope: { t: [...env.t], v: [...env.v] }, expand: 1e-3, drift: 0 };
}

/** Light roles the renderer takes from the library (others keep the estimate; see docs/research/fx.md). */
export const DECODED_LIGHT_ROLES: readonly string[] = [
  'frag',
  'nitro',
  'breach',
  'hardBreach',
  'stun',
  'flashPop',
  'emp',
  'muzzle',
];

/** Decoded recipes by role from a loaded library (kinds whose effect is missing keep their estimate). */
export function buildDecodedRecipes(
  lib: Pick<FxLibrary, 'effects' | 'sprites'> &
    Pick<Partial<FxLibrary>, 'lights' | 'meshes' | 'screens' | 'setCurves'>,
): Map<string, Recipe> {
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
  // unit 52: lights from the effect sets (the muzzle light under 'muzzle', read by the muzzle flashes)
  for (const l of lib.lights ?? []) {
    if (!DECODED_LIGHT_ROLES.includes(l.role)) continue;
    if (l.role === 'muzzle') {
      out.set('muzzle', { layers: [], scale: 1, light: decodedLight(l, MUZZLE_LIGHT) });
      continue;
    }
    const r = out.get(l.role) ?? estimateOf(l.role as FxKind);
    if (r.light) out.set(l.role, { ...r, light: decodedLight(l, r.light) });
  }
  // unit 52: the muzzle flash mesh's colour, from its material
  const flash = lib.meshes?.find((m) => m.role === 'muzzle');
  if (flash) out.set('muzzle', { ...(out.get('muzzle') ?? { layers: [], scale: 1 }), tint: meshTint(flash) });
  // unit 59: the blinding gadgets' white-out and the smoke grenade's fade
  for (const sc of lib.screens ?? []) {
    const r = out.get(sc.role) ?? estimateOf(sc.role as FxKind);
    if (r.blind) out.set(sc.role, { ...r, blind: screenBlind(sc, r.blind) });
  }
  const smoke = lib.setCurves?.find((c) => c.role === 'smoke');
  const sr = out.get('smoke') ?? estimateOf('smoke');
  if (smoke && sr?.cloud) out.set('smoke', { ...sr, cloud: smokeSetCloud(sr.cloud, smoke.curves) });
  return out;
}

/**
 * Test A/B (unit 59): the library as unit 52 read it: no candela, screen effects or set curves (the
 * estimated peaks, white-out and smoke motion).
 */
export function withoutUnit59<T extends Pick<Partial<FxLibrary>, 'lights' | 'screens' | 'setCurves'>>(
  lib: T,
): T {
  return {
    ...lib,
    lights: lib.lights?.map(({ candela: _c, multiplier: _m, colorRaw: _r, ...l }) => l),
    screens: undefined,
    setCurves: undefined,
  };
}

/**
 * Emission of a mesh material (unit 52): its emissive colour (linear) × the intensity map materials get for
 * its strength × the material colour's alpha, read as opacity as for glass. The flash: (0.96, 0.74, 0.21) ×
 * 16 × 15/255 ≈ (0.9, 0.7, 0.19).
 */
export function meshTint(m: FxMeshMaterial): [number, number, number] {
  const k = m.intensity * m.opacity;
  return [m.color[0] * k, m.color[1] * k, m.color[2] * k];
}

/**
 * Test A/B (unit 52): the library as unit 50 read it: no renderer flags (unit 42's additive sheets), no
 * sub-emitter links (children are skipped) and no effect-set lights. The grown atlas stays.
 */
export function withoutUnit52<
  T extends Pick<FxLibrary, 'effects'> & Pick<Partial<FxLibrary>, 'lights' | 'meshes'>,
>(lib: T): T {
  return {
    ...lib,
    lights: undefined,
    meshes: undefined,
    effects: lib.effects.map((e) => ({
      ...e,
      emitters: e.emitters?.map(({ render: _r, events: _e, ...m }) => m),
    })),
  };
}
