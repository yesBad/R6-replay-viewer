/**
 * Destruction, melee and surface impact cues (unit 40). OWNER: unit 40.
 *
 *  - impacts: `round.misc` impact decals → `bullet.impact` resolved for the decal's surface material
 *    (`SoundMap.destruction.surfaces`); hits on one target closer than `impactMergeGap` / `impactMergeRadius`
 *    merge into one louder cue (shotgun pellets), and at most `impactMaxPerWindow` impact cues start per
 *    `impactWindow` round-wide (sprays across many surfaces).
 *  - `destruction` events: the object's own sounds when the map entity has object sound components
 *    (`destruction.objects`), else the barricade / generic categories by action and cause. Bullet holes that
 *    already have an impact decal play no second sound; merged like impacts.
 *  - `melee` events: the swing, plus the hit by what was hit (player, barricade, object / surface material).
 *  - barricade despawns (`misc` barricade `data.despawn`) without a `destruction` break → `barricade.break`.
 * Every cue is positioned (`pos`) and carries the recipe priority; the engine's speed policy drops them
 * above 2× (they are not key cues).
 */
import type { U64, Vec3 } from '../contracts/common';
import type { DestructionEvent, MeleeEvent } from '../contracts/destruction';
import type { GadgetEvent, MiscObject } from '../contracts/replay';
import type {
  DestructionSoundCategory,
  SoundCategory,
  SoundCue,
  SoundObjectSounds,
} from '../contracts/sound';
import { type CueContext, catRecipe, emit, ownBoost, playerPos } from './context';

const D_CATS: ReadonlySet<string> = new Set<DestructionSoundCategory>([
  'melee.swing',
  'melee.hit',
  'melee.hitPlayer',
  'barricade.deploy',
  'barricade.hit',
  'barricade.break',
  'destruction.hit',
  'destruction.break',
  'destruction.destroy',
  'reinforcement.deploy',
  'reinforcement.destroy',
]);
const isDCat = (c: string): c is DestructionSoundCategory => D_CATS.has(c);

/** The `n`-th existing recipe of a unit-40 category. */
export function destructionRecipe(ctx: CueContext, cat: DestructionSoundCategory, n = 0): string | undefined {
  const list = ctx.map.destruction?.categories[cat];
  if (!list?.length) return undefined;
  for (let k = 0; k < list.length; k++) {
    const id = list[(n + k) % list.length];
    if (ctx.map.recipes[id]) return id;
  }
  return undefined;
}

/** A category's recipe for a surface material state (falls back to the category's default recipe). */
export function materialRecipe(
  ctx: CueContext,
  cat: SoundCategory | DestructionSoundCategory,
  state: number | undefined,
): string | undefined {
  const byState = ctx.map.destruction?.surfaces?.recipes[cat];
  const id = state !== undefined ? byState?.[String(state)] : undefined;
  if (id && ctx.map.recipes[id]) return id;
  return isDCat(cat) ? destructionRecipe(ctx, cat) : catRecipe(ctx, cat);
}

/** Material state of an impact decal type (8-hex, any case). */
export function impactState(ctx: CueContext, type: unknown): number | undefined {
  if (typeof type !== 'string' && typeof type !== 'number') return undefined;
  const key = typeof type === 'number' ? (type >>> 0).toString(16) : type;
  return ctx.map.destruction?.surfaces?.byImpactType[key.toUpperCase().padStart(8, '0')];
}

/** Object sounds of a map entity (from game data), when the soundmap has them. */
export function objectSoundsOf(ctx: CueContext, target: U64 | undefined): SoundObjectSounds | undefined {
  if (target === undefined) return undefined;
  const o = ctx.map.destruction?.objects;
  const i = o?.entities[target];
  return i === undefined ? undefined : o?.sets[i];
}

const GADGET_KEY = (g: string) => g.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Recipe for a gadget event by gadget name: barricades and reinforcements use their unit-40 categories,
 * other gadgets the per-gadget recipes (`destruction.gadgets`) when the soundmap has them.
 */
export function gadgetRecipe(ctx: CueContext, e: Pick<GadgetEvent, 'gadget' | 'action'>): string | undefined {
  if (!e.gadget) return undefined;
  const key = GADGET_KEY(e.gadget);
  if (key.includes('barricade')) {
    if (e.action === 'deploy') return destructionRecipe(ctx, 'barricade.deploy');
    if (e.action === 'destroy') return destructionRecipe(ctx, 'barricade.break');
  }
  if (key.includes('reinforc')) {
    if (e.action === 'deploy') return destructionRecipe(ctx, 'reinforcement.deploy');
    if (e.action === 'destroy') return destructionRecipe(ctx, 'reinforcement.destroy');
  }
  const g = ctx.map.destruction?.gadgets?.[key];
  const id = e.action === 'deploy' ? g?.deploy : e.action === 'destroy' ? g?.destroy : undefined;
  return id && ctx.map.recipes[id] ? id : undefined;
}

interface Pending {
  t: number;
  pos?: Vec3;
  target?: U64;
  recipe: string;
  kind: SoundCue['kind'];
  player?: number;
  /** Hits merged into this cue. */
  n: number;
  boost: number;
}

const near = (a: Vec3 | undefined, b: Vec3 | undefined, r: number) =>
  !a || !b || (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2 <= r * r;

const vec = (p: unknown): Vec3 | undefined =>
  Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every((x) => typeof x === 'number' && Number.isFinite(x))
    ? [p[0], p[1], p[2]]
    : undefined;

/** Merges hits on one target / one recipe that land within the gap and radius into one cue. */
function mergeHits(ctx: CueContext, hits: Pending[]): Pending[] {
  const { impactMergeGap: gap, impactMergeRadius: radius } = ctx.tune;
  hits.sort((a, b) => a.t - b.t);
  const out: Pending[] = [];
  const open: Pending[] = [];
  for (const h of hits) {
    // drop merge candidates that are too old
    for (let i = open.length - 1; i >= 0; i--) if (h.t - open[i].t > gap) open.splice(i, 1);
    const m = open.find(
      (o) =>
        o.recipe === h.recipe && o.kind === h.kind && o.target === h.target && near(o.pos, h.pos, radius),
    );
    if (m) {
      m.n++;
      continue;
    }
    const c = { ...h };
    out.push(c);
    open.push(c);
  }
  return out;
}

/** Round-wide rate cap: at most `max` cues start in any `window` seconds (the earliest win). */
function rateCap(hits: Pending[], window: number, max: number): Pending[] {
  if (!(max > 0) || !(window > 0)) return hits;
  const out: Pending[] = [];
  let lo = 0;
  for (const h of hits) {
    while (lo < out.length && h.t - out[lo].t >= window) lo++;
    if (out.length - lo < max) out.push(h);
  }
  return out;
}

function emitHits(ctx: CueContext, hits: Pending[]): void {
  for (const h of hits) {
    // merged hits: +3 dB per doubling, at most +6 dB
    const gainDb = h.n > 1 ? Math.min(6, 3 * Math.log2(h.n)) : undefined;
    const cue: SoundCue = { t: h.t, kind: h.kind, recipe: h.recipe };
    if (h.pos) cue.pos = h.pos;
    if (h.target !== undefined) cue.entityId = h.target;
    if (h.player !== undefined) cue.playerIndex = h.player;
    if (gainDb) cue.gainDb = Math.round(gainDb * 10) / 10;
    emit(ctx, cue, h.boost);
  }
}

interface Barricade {
  entityId: U64;
  pos?: Vec3;
  despawn?: number;
}

export function buildDestructionCues(ctx: CueContext): void {
  const { round } = ctx;
  const misc: MiscObject[] = round.misc ?? [];
  const impacts = misc.filter((m) => m.kind === 'impact' && Number.isFinite(m.t));
  const barricades = new Map<U64, Barricade>();
  for (const m of misc)
    if (m.kind === 'barricade' && m.entityId !== undefined) {
      const d = m.data?.despawn;
      barricades.set(m.entityId, {
        entityId: m.entityId,
        pos: vec(m.pos),
        despawn: typeof d === 'number' ? d : undefined,
      });
    }

  // material state per target (time-ordered), for hits without a decal of their own
  const targetStates = new Map<U64, { t: number; state: number }[]>();
  for (const m of impacts) {
    const s = impactState(ctx, m.data?.type);
    if (s === undefined || m.entityId === undefined) continue;
    const l = targetStates.get(m.entityId) ?? [];
    l.push({ t: m.t, state: s });
    targetStates.set(m.entityId, l);
  }
  const stateOf = (target: U64 | undefined, t: number): number | undefined => {
    const l = target !== undefined ? targetStates.get(target) : undefined;
    if (!l?.length) return undefined;
    let best = l[0];
    for (const x of l) if (Math.abs(x.t - t) < Math.abs(best.t - t)) best = x;
    return best.state;
  };
  const decalNear = (target: U64 | undefined, pos: Vec3 | undefined, t: number) =>
    impacts.some(
      (m) =>
        Math.abs(m.t - t) <= ctx.tune.impactMergeGap * 2 &&
        (target === undefined || m.entityId === target) &&
        near(vec(m.pos), pos, ctx.tune.impactMergeRadius),
    );

  // 1. impact decals
  const hits: Pending[] = [];
  for (const m of impacts) {
    if (m.t <= 0) continue; // decals present at recording start are map state, not hits
    const recipe = materialRecipe(ctx, 'bullet.impact', impactState(ctx, m.data?.type));
    if (!recipe) continue;
    hits.push({ t: m.t, pos: vec(m.pos), target: m.entityId, recipe, kind: 'impact', n: 1, boost: 0 });
  }
  emitHits(ctx, rateCap(mergeHits(ctx, hits), ctx.tune.impactWindow, ctx.tune.impactMaxPerWindow));

  // 2. destruction events (a melee-caused hit is voiced by its melee event when there is one)
  const meleeEvents = round.events.filter((e): e is MeleeEvent => e.kind === 'melee');
  const meleeNear = (target: U64 | undefined, t: number) =>
    target !== undefined && meleeEvents.some((m) => m.target === target && Math.abs(m.t - t) <= 0.5);
  const dEvents = round.events.filter((e): e is DestructionEvent => e.kind === 'destruction');
  const dHits: Pending[] = [];
  const brokenBarricades = new Map<U64, number>();
  // known hit points per object (destruction hits and impact decals), for breaks that carry no position
  // of their own (collateral breaks, unit 33): the object's latest hit at or before the break
  const hitPoints = new Map<U64, { t: number; pos: Vec3 }[]>();
  const addPoint = (id: U64 | undefined, t: number, p: Vec3 | undefined) => {
    if (id === undefined || !p) return;
    const l = hitPoints.get(id) ?? [];
    l.push({ t, pos: p });
    hitPoints.set(id, l);
  };
  for (const e of dEvents) addPoint(e.target ?? e.entityId, e.t, vec(e.pos));
  for (const m of impacts) addPoint(m.entityId, m.t, vec(m.pos));
  const lastHitPos = (id: U64 | undefined, t: number): Vec3 | undefined => {
    const l = id !== undefined ? hitPoints.get(id) : undefined;
    if (!l?.length) return undefined;
    let best: { t: number; pos: Vec3 } | undefined;
    for (const x of l) if (x.t <= t + 0.05 && (!best || x.t > best.t)) best = x;
    return best?.pos;
  };
  for (const e of dEvents) {
    const pos =
      vec(e.pos) ??
      (e.entityId !== undefined ? barricades.get(e.entityId)?.pos : undefined) ??
      lastHitPos(e.target ?? e.entityId, e.t) ??
      playerPos(ctx, e.player, e.t, 1);
    if (e.action === 'break' && e.entityId !== undefined && barricades.has(e.entityId))
      brokenBarricades.set(e.entityId, e.t);
    if (!pos) continue; // nowhere to place the sound (no hit, no barricade, no player)
    const recipe = destructionEventRecipe(ctx, e, barricades, stateOf, decalNear, meleeNear, pos);
    if (!recipe) continue;
    dHits.push({
      t: e.t,
      pos,
      target: e.target ?? e.entityId,
      recipe,
      kind: 'destruction',
      player: e.player,
      n: 1,
      boost: ownBoost(ctx, e.player),
    });
  }
  emitHits(ctx, mergeHits(ctx, dHits));

  // 3. melee
  for (const e of round.events) if (e.kind === 'melee') meleeCues(ctx, e, barricades, stateOf);

  // 4. barricade despawns that no destruction event explains
  const brk = destructionRecipe(ctx, 'barricade.break');
  if (brk)
    for (const b of barricades.values()) {
      if (b.despawn === undefined || !(b.despawn > 0)) continue;
      const tb = brokenBarricades.get(b.entityId);
      if (tb !== undefined && Math.abs(tb - b.despawn) < 2) continue;
      emit(ctx, { t: b.despawn, kind: 'destruction', recipe: brk, entityId: b.entityId, pos: b.pos });
    }
}

function destructionEventRecipe(
  ctx: CueContext,
  e: DestructionEvent,
  barricades: Map<U64, Barricade>,
  stateOf: (target: U64 | undefined, t: number) => number | undefined,
  decalNear: (target: U64 | undefined, pos: Vec3 | undefined, t: number) => boolean,
  meleeNear: (target: U64 | undefined, t: number) => boolean,
  pos: Vec3 | undefined,
): string | undefined {
  const cause = e.cause ?? 'unknown';
  const blast = cause === 'explosion' || cause === 'breach' || cause === 'gadget';
  const isBarricade = e.entityId !== undefined && barricades.has(e.entityId);
  if (e.action === 'repair') return isBarricade ? destructionRecipe(ctx, 'barricade.deploy') : undefined;
  if (isBarricade) {
    // partial (per-piece) breaks and hits are hits; a whole break is the barricade breaking
    if (e.action === 'break' && !e.pieces?.length) return destructionRecipe(ctx, 'barricade.break');
    if (cause === 'melee' && meleeNear(e.entityId ?? e.target, e.t)) return undefined; // the melee cue hits it
    return destructionRecipe(ctx, 'barricade.hit');
  }
  const obj = objectSoundsOf(ctx, e.target);
  const bullet = cause === 'bullet' || cause === 'shotgun';
  if (e.action === 'damage' || (e.action === 'hole' && !blast)) {
    // bullets: the impact decal already sounds; melee: the melee cue does
    if (bullet && decalNear(e.target, pos, e.t)) return undefined;
    if (cause === 'melee' && meleeNear(e.target, e.t)) return undefined;
    return (
      obj?.hit ??
      (bullet
        ? materialRecipe(ctx, 'bullet.impact', stateOf(e.target, e.t))
        : destructionRecipe(ctx, 'destruction.hit'))
    );
  }
  if (e.action === 'hole') return obj?.break ?? destructionRecipe(ctx, 'destruction.break');
  // break
  if (blast) return obj?.destroy ?? obj?.break ?? destructionRecipe(ctx, 'destruction.destroy');
  return obj?.break ?? obj?.destroy ?? destructionRecipe(ctx, 'destruction.break');
}

function meleeCues(
  ctx: CueContext,
  e: MeleeEvent,
  barricades: Map<U64, Barricade>,
  stateOf: (target: U64 | undefined, t: number) => number | undefined,
): void {
  const boost = ownBoost(ctx, e.player);
  const swing = destructionRecipe(ctx, 'melee.swing');
  const from = playerPos(ctx, e.player, e.t, 1.4);
  if (swing)
    emit(
      ctx,
      { t: e.t, kind: 'melee', recipe: swing, playerIndex: e.player, followPlayer: e.player, pos: from },
      boost,
    );
  if (e.hit === false) return;
  const at = vec(e.pos);
  let recipe: string | undefined;
  let pos = at;
  if (e.victim !== undefined) {
    recipe = destructionRecipe(ctx, 'melee.hitPlayer');
    pos = at ?? playerPos(ctx, e.victim, e.t, 1.2);
  } else if (e.target !== undefined && barricades.has(e.target)) {
    recipe = destructionRecipe(ctx, 'barricade.hit');
    pos = at ?? barricades.get(e.target)?.pos;
  } else if (e.target !== undefined || e.hit === true) {
    const obj = objectSoundsOf(ctx, e.target);
    // the surface under the melee (material of the target's decals), plus the object's own hit sound
    recipe = materialRecipe(ctx, 'melee.hit', stateOf(e.target, e.t));
    if (obj?.hit && obj.hit !== recipe)
      emit(
        ctx,
        {
          t: e.t,
          kind: 'melee',
          recipe: obj.hit,
          playerIndex: e.player,
          entityId: e.target,
          pos: pos ?? from,
        },
        boost,
      );
  }
  if (!recipe) return;
  const cue: SoundCue = { t: e.t, kind: 'melee', recipe, playerIndex: e.player };
  if (e.target !== undefined) cue.entityId = e.target;
  const p = pos ?? from;
  if (p) cue.pos = p;
  emit(ctx, cue, boost);
}
