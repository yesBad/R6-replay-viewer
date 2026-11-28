/**
 * Unit 40 soundmap rules (sound.md §9): per-material recipes behind the surface switch (bullet impacts,
 * melee hits), melee swings, reinforcement deploys, per-object destruction sounds from game data, and gadget
 * deploy/destroy recipes by gadget name. OWNER: unit 40.
 *
 * The named rules (barricade hit / break / deploy) run with the other named rules in build.ts; the
 * fallbacks (DESTRUCTION_FALLBACKS) after everything else.
 */
import type {
  SoundDestruction,
  SoundMap,
  SoundMapStats,
  SoundObjectSounds,
  SoundObjects,
  SoundRecipe,
  SoundSurfaces,
} from '@r6/shared';
import { type Builder, materialSwitched, pickBest, slug } from './build';
import type { SoundBankInfo, SoundEventInfo } from './provider';
import { eventDuration } from './provider';
import {
  type AnySoundCategory,
  categoryDefaults,
  DESTRUCTION_BANKS,
  DESTRUCTION_CATEGORIES,
  RULE_BANKS,
} from './rules';
import type { SurfaceScan } from './surfaces';

type Hit = { bank: SoundBankInfo; event: SoundEventInfo };

/** Media signature of a recipe (alternatives as sorted media id sets), to drop per-state duplicates. */
function mediaKey(r: SoundRecipe): string {
  return r.variants
    .map((v) =>
      v
        .map((l) => l.mediaId)
        .sort((a, b) => a - b)
        .join('+'),
    )
    .sort()
    .join('|');
}

/**
 * Resolves a material-switched event once per surface state and returns state → recipe id. States that play
 * the same media as the default recipe are left out (the cue then plays the default), equal states share one
 * recipe.
 */
function materialRecipes(
  b: Builder,
  cat: AnySoundCategory,
  baseId: string,
  hit: Hit,
  states: number[],
  rule: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const group = b.surfaceGroup;
  const base = b.recipes[baseId];
  if (group === undefined || !base || !b.p.resolveSwitched || !b.p.eventSwitches) return out;
  const sw = b.p.eventSwitches(hit.bank.id, hit.event.id).find((s) => s.groupId === group);
  if (!sw) return out;
  const byKey = new Map<string, string>([[mediaKey(base), baseId]]);
  for (const state of states) {
    if (state === sw.defaultState) continue;
    const ev = b.p.resolveSwitched(hit.bank.id, hit.event.id, { [group]: state });
    if (!ev?.voices.length && !ev?.variants?.length) continue;
    const id = `${baseId}.m${state}`;
    const r = b.recipeFromEvent(
      id,
      hit.bank,
      { ...ev, name: hit.event.name },
      {
        defaults: categoryDefaults(cat),
        category: cat,
        label: `${base.label ?? baseId} · material ${state}`,
        rule: `${rule}:state`,
        confidence: base.source?.confidence ?? 'medium',
      },
    );
    if (!r) continue;
    // a state may name media the install does not ship (not in the media index): keep what can be served
    if (b.p.media) {
      r.variants = r.variants.map((x) => x.filter((l) => b.p.media?.(l.mediaId))).filter((x) => x.length);
      if (!r.variants.length) {
        delete b.recipes[id];
        continue;
      }
      if (r.variants.length < 2) r.pick = 'first';
    }
    const key = mediaKey(r);
    const same = byKey.get(key);
    if (same) {
      delete b.recipes[id];
      if (same !== baseId) out[String(state)] = same;
      continue;
    }
    r.materialState = state;
    byKey.set(key, id);
    out[String(state)] = id;
  }
  return out;
}

const maxGain = (e: SoundEventInfo) =>
  e.voices.reduce((m, v) => Math.max(m, v.gainDb), Number.NEGATIVE_INFINITY);

interface ObjEvent {
  hit: Hit;
  d: number;
  g: number;
}

/**
 * Object sound sets: each distinct list of components an entity references → hit / break / destroy events.
 * Roles are structural: a short quiet event (< 1 s, ≤ −12 dB) is the hit; of the rest, the first in slot
 * order is the break and the longest later one the destroy.
 */
function objectSounds(
  b: Builder,
  scan: SurfaceScan,
  usedBank: (bank: SoundBankInfo) => void,
): { objects: SoundObjects; usage: Map<string, number> } {
  const info = new Map<number, ObjEvent | null>();
  const eventOf = (eid: number): ObjEvent | undefined => {
    let e = info.get(eid);
    if (e === undefined) {
      const h = b.events.get(eid);
      e = h?.event.voices.length ? { hit: h, d: eventDuration(h.event), g: maxGain(h.event) } : null;
      info.set(eid, e);
    }
    return e ?? undefined;
  };
  const lists = new Map<string, string[]>();
  for (const [uid, comps] of Object.entries(scan.entities)) {
    const k = comps.join(',');
    const l = lists.get(k);
    if (l) l.push(uid);
    else lists.set(k, [uid]);
  }
  const recipeFor = (role: keyof SoundObjectSounds, e: ObjEvent): string | undefined => {
    const cat: AnySoundCategory = `destruction.${role}`;
    const id = `${cat}.e${e.hit.event.id}`;
    if (b.recipes[id]) return id;
    const r = b.recipeFromEvent(id, e.hit.bank, e.hit.event, {
      defaults: categoryDefaults(cat),
      category: cat,
      label: `${e.hit.event.name ?? `${e.hit.bank.name ?? `bank ${e.hit.bank.id}`} · event ${e.hit.event.id}`} · object ${role}`,
      rule: `game-data:object-sound-${role}`,
      confidence: 'medium',
    });
    if (!r) return undefined;
    usedBank(e.hit.bank);
    return id;
  };
  const sets: SoundObjectSounds[] = [];
  const setIndex = new Map<string, number>();
  const entities: Record<string, number> = {};
  const usage = new Map<string, number>();
  for (const [k, uids] of lists) {
    const seen = new Set<number>();
    const evs: ObjEvent[] = [];
    for (const c of k.split(',').map(Number))
      for (const s of [...(scan.objects[c]?.slots ?? [])].sort((x, y) => x.slot - y.slot)) {
        if (seen.has(s.eventId)) continue;
        seen.add(s.eventId);
        const e = eventOf(s.eventId);
        if (e) evs.push(e);
      }
    if (!evs.length) continue;
    const hits = evs.filter((e) => e.d < 1 && e.g <= -12);
    const rest = evs.filter((e) => !hits.includes(e));
    const set: SoundObjectSounds = {};
    if (hits[0]) set.hit = recipeFor('hit', hits[0]);
    if (rest[0]) set.break = recipeFor('break', rest[0]);
    const later = pickBest(rest.slice(1), (e) => e.d);
    if (later && rest[0] && later.d > rest[0].d) set.destroy = recipeFor('destroy', later);
    for (const key of ['hit', 'break', 'destroy'] as const) if (!set[key]) delete set[key];
    if (!set.hit && !set.break && !set.destroy) continue;
    const sk = `${set.hit ?? ''}|${set.break ?? ''}|${set.destroy ?? ''}`;
    let i = setIndex.get(sk);
    if (i === undefined) {
      i = sets.length;
      sets.push(set);
      setIndex.set(sk, i);
    }
    for (const uid of uids) entities[uid] = i;
    for (const id of [set.hit, set.break, set.destroy])
      if (id) usage.set(id, (usage.get(id) ?? 0) + uids.length);
  }
  return { objects: { sets, entities }, usage };
}

const GADGET_EVENT =
  /^Play_[FS]_G_([A-Za-z0-9]+)_(Destroyed|Destruction|Destroy|Plant|Planted|Deploy|Deployed|Deployment|Placed)$/i;

/** Gadget deploy/destroy recipes by gadget key, from event names (wwnames list or bank-embedded names). */
function gadgetSounds(b: Builder): Record<string, { deploy?: string; destroy?: string }> {
  const out: Record<string, { deploy?: string; destroy?: string }> = {};
  const hits = [...b.events.values()].filter((h) => h.event.name && GADGET_EVENT.test(h.event.name));
  hits.sort((x, y) => ((x.event.name as string) < (y.event.name as string) ? -1 : 1));
  for (const h of hits) {
    const m = GADGET_EVENT.exec(h.event.name as string);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const role = /^destr/i.test(m[2]) ? 'destroy' : 'deploy';
    if (out[key]?.[role]) continue;
    const cat = role === 'destroy' ? 'gadget.destroy' : 'gadget.deploy';
    const id = `${cat}.${slug(h.event.name as string)}`;
    const r =
      b.recipes[id] ??
      b.recipeFromEvent(id, h.bank, h.event, {
        defaults: categoryDefaults(cat),
        category: cat,
        label: h.event.name,
        rule: 'named:gadget',
        confidence: 'high',
      });
    if (!r) continue;
    out[key] ??= {};
    out[key][role] = id;
  }
  return out;
}

export function destructionRules(
  b: Builder,
  scan: SurfaceScan | undefined,
): { destruction: SoundDestruction; banks: Set<string> } {
  const banks = new Set<string>();
  const usedBank = (bank: SoundBankInfo) => banks.add(bank.name ?? String(bank.id));
  const out: SoundDestruction = { categories: {} };
  const recipes: SoundSurfaces['recipes'] = {};
  // only states the replay can name (impact decal types) get their own recipe
  const impactStates = scan ? new Set(Object.values(scan.impactTypes)) : undefined;
  const statesOf = (all: number[]) => (impactStates ? all.filter((s) => impactStates.has(s)) : all);

  // bullet impacts by material (the base recipe is the structural rule's, build.ts)
  const bullets = b.bankByName(RULE_BANKS.bullets);
  const bs = bullets ? materialSwitched(b, bullets) : undefined;
  if (bullets && bs) {
    const hit = { bank: bullets, event: bs.event };
    const id = b.categoryRecipe('bullet.impact', hit, 'structure:bullets-material-switch', 'medium');
    if (id) {
      recipes['bullet.impact'] = materialRecipes(
        b,
        'bullet.impact',
        id,
        hit,
        statesOf(bs.states),
        'structure:bullets-material-switch',
      );
      usedBank(bullets);
    }
  }

  // melee: the material-switched hit + the unswitched events with alternatives (swings)
  const melee = b.bankByName(DESTRUCTION_BANKS.melee);
  if (melee) {
    const ms = materialSwitched(b, melee);
    if (ms) {
      const hit = { bank: melee, event: ms.event };
      const id = b.categoryRecipe('melee.hit', hit, 'structure:melee-material-switch', 'medium');
      if (id) {
        recipes['melee.hit'] = materialRecipes(
          b,
          'melee.hit',
          id,
          hit,
          statesOf(ms.states),
          'structure:melee-material-switch',
        );
        usedBank(melee);
      }
    }
    const swings = melee.events
      .filter((e) => e.id !== ms?.event.id && e.voices.length >= 2)
      .filter((e) => !(b.p.eventSwitches?.(melee.id, e.id) ?? []).some((s) => s.groupId === b.surfaceGroup))
      .sort((x, y) => x.id - y.id);
    for (const e of swings)
      if (b.categoryRecipe('melee.swing', { bank: melee, event: e }, 'structure:melee-unswitched', 'low'))
        usedBank(melee);
  }

  // reinforcement deploy: the long (3–6 s) events of the reinforcement bank, alternatives first
  const reinf = b.bankByName(DESTRUCTION_BANKS.reinforcement);
  if (reinf) {
    const long = reinf.events.filter((e) => {
      const d = eventDuration(e);
      return e.voices.length > 0 && d >= 3 && d <= 6;
    });
    const best = pickBest(long, (e) => e.voices.length * 10 + eventDuration(e));
    if (
      best &&
      b.categoryRecipe(
        'reinforcement.deploy',
        { bank: reinf, event: best },
        'structure:reinforcement-long',
        'low',
      )
    )
      usedBank(reinf);
  }

  // named barricade rules ran in build.ts: record their bank
  for (const cat of ['barricade.deploy', 'barricade.hit', 'barricade.break'] as const)
    for (const id of b.categories[cat] ?? []) {
      const n = b.recipes[id]?.source?.bankName;
      if (n) banks.add(n);
    }

  // per-object sounds from game data; the most used event per role is the category's generic recipe
  if (scan && Object.keys(scan.entities).length) {
    const { objects, usage } = objectSounds(b, scan, usedBank);
    if (objects.sets.length) out.objects = objects;
    for (const role of ['hit', 'break', 'destroy'] as const) {
      const cat = `destruction.${role}` as const;
      const best = pickBest(
        [...usage].filter(([id]) => b.recipes[id]?.destructionCategory === cat),
        ([, n]) => n,
      );
      if (best) b.add(cat, best[0]);
    }
  }

  const gadgets = gadgetSounds(b);
  if (Object.keys(gadgets).length) out.gadgets = gadgets;

  if (b.surfaceGroup !== undefined && (scan || Object.keys(recipes).length))
    out.surfaces = { groupId: b.surfaceGroup, byImpactType: scan?.impactTypes ?? {}, recipes };
  return { destruction: out, banks };
}

export function destructionStats(
  map: SoundMap,
  banks: Set<string>,
): NonNullable<SoundMapStats['destruction']> {
  const d = map.destruction;
  const byCategory: NonNullable<SoundMapStats['destruction']>['byCategory'] = {};
  for (const r of Object.values(map.recipes)) {
    const c = r.destructionCategory;
    if (!c || r.source?.rule?.startsWith('fallback')) continue;
    byCategory[c] = (byCategory[c] ?? 0) + 1;
  }
  const materialRecipes: NonNullable<SoundMapStats['destruction']>['materialRecipes'] = {};
  for (const [c, m] of Object.entries(d?.surfaces?.recipes ?? {}))
    materialRecipes[c as AnySoundCategory] = new Set(Object.values(m ?? {})).size;
  const types = d?.surfaces?.byImpactType ?? {};
  return {
    byCategory,
    missing: DESTRUCTION_CATEGORIES.filter((c) => !d?.categories[c]?.length),
    impactTypes: Object.keys(types).length,
    materialStates: new Set(Object.values(types)).size,
    materialRecipes,
    objectSets: d?.objects?.sets.length ?? 0,
    objectEntities: Object.keys(d?.objects?.entities ?? {}).length,
    gadgets: Object.keys(d?.gadgets ?? {}).length,
    banks: [...banks].sort(),
  };
}
