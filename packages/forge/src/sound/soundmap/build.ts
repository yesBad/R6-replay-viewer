/**
 * SoundMap builder core (provider-agnostic): loads the banks the rules need, classifies weapon banks,
 * applies the category rules + tag overrides + fallbacks and returns a SoundMap.
 */
import type {
  PlugInfo,
  SoundCategory,
  SoundLayer,
  SoundMap,
  SoundMapStats,
  SoundRecipe,
  WeaponSound,
} from '@r6/shared';
import { classifyWeaponBank, type WeaponBankClassification, type WeaponEventRole } from './classify';
import { destructionRules, destructionStats } from './destruction';
import { fnv1Lower } from './fnv';
import type { SoundBankInfo, SoundBankRef, SoundEventInfo, SoundMapProvider, SoundTags } from './provider';
import { eventDuration } from './provider';
import {
  ALL_CATEGORIES,
  AMBIENCE_BANKS,
  type AnySoundCategory,
  ambienceMapKey,
  CATEGORY_DEFAULTS,
  type CategoryDefaults,
  categoryDefaults,
  DESTRUCTION_BANKS,
  DESTRUCTION_CATEGORIES,
  DESTRUCTION_FALLBACKS,
  DESTRUCTION_NAMED_RULES,
  FALLBACKS,
  isDestructionCategory,
  NAMED_RULE_CONFIDENCE,
  NAMED_RULES,
  RULE_BANKS,
  WEAPON_DEFAULTS,
} from './rules';
import type { SurfaceScan } from './surfaces';
import { eventToVariants } from './variants';
import {
  classifyBankNames,
  lookupWeaponKey,
  parseWeaponBankName,
  type WeaponEntry,
  weaponEntries,
  weaponNameIndex,
} from './weapons';
import { WEAPON_UID_HINTS } from './weaponUids';

export interface BuildSoundMapOptions {
  builtAt?: string;
  /** Replay weapon hash → display name (from @r6/game-data `WEAPONS`); these win over the uid hints. */
  weaponHashes?: { hash: string; name: string }[];
  /** Fill hashes `weaponHashes` leaves unmapped from the curated uid hints (weaponUids.ts). Default true. */
  uidHints?: boolean;
  /** Extra id → name (wwnames list) for banks/events. */
  names?: Map<number, string>;
  signal?: AbortSignal;
  onProgress?(done: number, total: number, message?: string): void;
  log?(msg: string): void;
  /** Surface material + object sound tables from game data (unit 40, surfaces.ts). */
  surfaces?: SurfaceScan;
}

/** id → name for every bank/event the rules know by name (FNV-1 of the lower-case name). */
export function knownNames(): Map<number, string> {
  const out = new Map<number, string>();
  const add = (n: string) => out.set(fnv1Lower(n), n);
  for (const w of weaponEntries()) add(w.bankName);
  for (const n of Object.values(RULE_BANKS)) add(n);
  for (const n of AMBIENCE_BANKS) add(n);
  for (const list of Object.values(NAMED_RULES)) for (const n of list ?? []) add(n);
  for (const n of Object.values(DESTRUCTION_BANKS)) add(n);
  for (const list of Object.values(DESTRUCTION_NAMED_RULES)) for (const n of list ?? []) add(n);
  return out;
}

const NON_RULE_BANK = /^BNK_(VO|CS|SE|Menu_MTX|ONB)_/i;
const RULE_BANK_NAME = /^BNK_(Global|G_|GM_|S_O_|S_Cam_|S_W_|A_)/i;

export function slug(name: string): string {
  return name
    .replace(/^(Play|Stop)_/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function adjustLayers(variants: SoundLayer[][], adj: CategoryDefaults['adjust']): SoundLayer[][] {
  if (!adj) return variants;
  return variants.map((v) =>
    v.map((l) => {
      const out: SoundLayer = {
        ...l,
        gainDb: l.gainDb + (adj.gainDb ?? 0),
        pitchCents: l.pitchCents + (adj.pitchCents ?? 0),
        loop: adj.loop ?? l.loop,
      };
      if (adj.lpfHz !== undefined) out.lpfHz = Math.min(l.lpfHz ?? Number.POSITIVE_INFINITY, adj.lpfHz);
      return out;
    }),
  );
}

/** Largest Wwise attenuation distance among an event's voices (undefined when the model gives none). */
function eventMaxDistance(ev: SoundEventInfo): number | undefined {
  let m: number | undefined;
  for (const v of ev.voices)
    if (v.maxDistance !== undefined && v.maxDistance > 0) m = Math.max(m ?? 0, v.maxDistance);
  return m;
}

/** The category curve stretched to the game's own max distance (shape kept, distances scaled). */
function withMaxDistance(
  att: NonNullable<SoundRecipe['attenuation']>,
  maxDistance: number | undefined,
): NonNullable<SoundRecipe['attenuation']> {
  if (!maxDistance || maxDistance === att.maxDistance) return att;
  const k = maxDistance / att.maxDistance;
  const out: NonNullable<SoundRecipe['attenuation']> = { maxDistance: Math.round(maxDistance * 10) / 10 };
  if (att.curve) out.curve = att.curve.map(([d, db]) => [Math.round(d * k * 10) / 10, db]);
  return out;
}

export interface RecipeOpts {
  defaults: CategoryDefaults;
  category?: AnySoundCategory;
  label?: string;
  rule: string;
  confidence: 'high' | 'medium' | 'low';
}

export class Builder {
  recipes: Record<string, SoundRecipe> = {};
  /** Base and unit-40 categories (split into `SoundMap.categories` / `SoundMap.destruction` at the end). */
  categories: Partial<Record<AnySoundCategory, string[]>> = {};
  /** Surface material switch group (game data, else the bullet impact event's switch) (unit 40). */
  surfaceGroup?: number;
  weapons: Record<string, WeaponSound> = {};
  ambienceByMap: Record<string, string> = {};
  /** event id → owner bank + event (first loaded bank wins). */
  events = new Map<number, { bank: SoundBankInfo; event: SoundEventInfo }>();
  banks = new Map<number, SoundBankInfo>();
  tried = new Set<number>();
  classifications: WeaponBankClassification[] = [];
  names: Map<number, string>;
  ambienceRank: Record<string, number> = {};

  constructor(
    readonly p: SoundMapProvider,
    readonly opts: BuildSoundMapOptions,
  ) {
    this.names = new Map([...knownNames(), ...(opts.names ?? [])]);
  }

  log(msg: string) {
    this.opts.log?.(msg);
    this.p.log?.(msg);
  }

  bankName(b: SoundBankRef): string | undefined {
    return b.name ?? this.names.get(b.id);
  }

  /** Loads each bank once per build (a bank that failed is not retried by a later pass). */
  async load(refs: SoundBankRef[], done: number, total: number): Promise<number> {
    for (const r of refs) {
      if (this.opts.signal?.aborted) throw new Error('aborted');
      if (this.tried.has(r.id)) continue;
      this.tried.add(r.id);
      const name = this.bankName(r);
      this.opts.onProgress?.(done++, total, name ?? String(r.id));
      let bank: SoundBankInfo | undefined;
      try {
        bank = await this.p.loadBank(r.id);
      } catch (e) {
        this.log(`soundmap: bank ${name ?? r.id} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (!bank) continue;
      const named: SoundBankInfo = { ...bank, name: bank.name ?? name };
      this.banks.set(r.id, named);
      for (const ev of named.events) {
        const e = ev.name || !this.names.has(ev.id) ? ev : { ...ev, name: this.names.get(ev.id) };
        if (!this.events.has(e.id)) this.events.set(e.id, { bank: named, event: e });
      }
    }
    return done;
  }

  add(cat: AnySoundCategory, id: string, front = false) {
    const list = this.categories[cat] ?? [];
    if (!list.includes(id)) {
      if (front) list.unshift(id);
      else list.push(id);
    }
    this.categories[cat] = list;
  }

  recipeFromEvent(
    id: string,
    bank: SoundBankInfo | undefined,
    ev: SoundEventInfo,
    o: RecipeOpts,
  ): SoundRecipe | undefined {
    const { variants, pick } = eventToVariants(ev);
    if (!variants.length) return undefined;
    const d = o.defaults;
    const r: SoundRecipe = {
      id,
      variants: adjustLayers(variants, d.adjust),
      pick,
      bus: d.bus,
      priority: d.priority,
      spatial: d.spatial,
      source: {
        bankId: bank?.id,
        bankName: bank?.name,
        eventId: ev.id,
        eventName: ev.name,
        rule: o.rule,
        confidence: o.confidence,
      },
    };
    if (d.attenuation) r.attenuation = withMaxDistance(d.attenuation, eventMaxDistance(ev));
    if (o.category) setCategory(r, o.category);
    if (o.label) r.label = o.label;
    this.recipes[id] = r;
    return r;
  }

  /** Recipe for an event in a category (id `<cat>.<slug>`), registered in the category list. */
  categoryRecipe(
    cat: AnySoundCategory,
    hit: { bank: SoundBankInfo; event: SoundEventInfo },
    rule: string,
    confidence: RecipeOpts['confidence'],
    front = false,
  ): string | undefined {
    const ev = hit.event;
    const id = `${cat}.${ev.name ? slug(ev.name) : `e${ev.id}`}`;
    const r =
      this.recipes[id] ??
      this.recipeFromEvent(id, hit.bank, ev, {
        defaults: categoryDefaults(cat),
        category: cat,
        label: ev.name ?? `${hit.bank.name ?? `bank ${hit.bank.id}`} · event ${ev.id}`,
        rule,
        confidence,
      });
    if (!r) return undefined;
    this.add(cat, id, front);
    return id;
  }

  bankByName(name: string): SoundBankInfo | undefined {
    return this.banks.get(fnv1Lower(name));
  }
}

/** Base categories go to `category`, unit-40 ones to `destructionCategory`. */
export function setCategory(r: SoundRecipe, cat: AnySoundCategory): void {
  if (isDestructionCategory(cat)) {
    r.destructionCategory = cat;
    delete r.category;
  } else {
    r.category = cat;
    delete r.destructionCategory;
  }
}

const ROLE_PATH: Record<Exclude<WeaponEventRole, 'reload' | 'other'>, string> = {
  npcSingle: 'npc.single',
  npcAuto: 'npc.auto',
  npcSilencedSingle: 'npc.silenced.single',
  npcSilencedAuto: 'npc.silenced.auto',
  playerSingle: 'player.single',
  playerAuto: 'player.auto',
  playerSilencedSingle: 'player.silenced.single',
  playerSilencedAuto: 'player.silenced.auto',
};

const ROLE_LABEL: Record<Exclude<WeaponEventRole, 'reload' | 'other'>, string> = {
  npcSingle: '3P single',
  npcAuto: '3P auto',
  npcSilencedSingle: '3P suppressed single',
  npcSilencedAuto: '3P suppressed auto',
  playerSingle: '1P single',
  playerAuto: '1P auto',
  playerSilencedSingle: '1P suppressed single',
  playerSilencedAuto: '1P suppressed auto',
};

function roleDefaults(role: Exclude<WeaponEventRole, 'reload' | 'other'>): CategoryDefaults {
  if (role.startsWith('player')) return WEAPON_DEFAULTS.player;
  if (role.includes('Silenced')) return WEAPON_DEFAULTS.npcSilenced;
  return role === 'npcAuto' ? WEAPON_DEFAULTS.npcAuto : WEAPON_DEFAULTS.npc;
}

function plugCadence(info: PlugInfo): number | undefined {
  const shots = info.slices.filter((s) => s.kind === 'shot');
  if (shots.length < 2 || !info.rate) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < shots.length; i++) gaps.push(shots[i].start - shots[i - 1].start);
  return Math.round((median(gaps) / info.rate) * 10000) / 10000;
}

async function buildWeapon(
  b: Builder,
  bank: SoundBankInfo,
  cls: WeaponBankClassification,
  key: string,
  entry: WeaponEntry | undefined,
): Promise<WeaponSound> {
  const parsed = bank.name ? parseWeaponBankName(bank.name) : undefined;
  const ws: WeaponSound = { weaponKey: key, bankId: bank.id, bankName: bank.name, npc: {} };
  if (entry?.names[0]) ws.name = entry.names[0];
  if (parsed) ws.weaponClass = parsed.weaponClass;
  if (entry) ws.confidence = entry.confidence;
  const evById = new Map(bank.events.map((e) => [e.id, e]));
  const label = entry?.names[0] ?? bank.name ?? `bank ${bank.id}`;
  for (const [role, evId] of Object.entries(cls.roles) as [keyof typeof ROLE_PATH, number][]) {
    const ev = evById.get(evId);
    if (!ev) continue;
    const id = `weapon.${key}.${ROLE_PATH[role]}`;
    const auto = role.endsWith('Auto');
    const r = b.recipeFromEvent(id, bank, ev, {
      defaults: roleDefaults(role),
      category: 'shot.generic',
      label: `${label} · ${ROLE_LABEL[role]}`,
      rule: `structure:${ROLE_PATH[role].replace(/\./g, '-')}`,
      confidence: 'medium',
    });
    if (!r) continue;
    if (auto) {
      const plugVoice = ev.voices.find((v) => v.kind === 'plug');
      const info = plugVoice ? await b.p.plugInfo(plugVoice.mediaId) : undefined;
      if (!plugVoice || !info?.slices.length) {
        // without a slice table the PLUG would play a whole burst per shot: keep the recipe for the Sound
        // Lab but don't wire it to the weapon
        r.source = { ...r.source, rule: `${r.source?.rule} (no slices)`, confidence: 'low' };
        continue;
      }
      r.plug = { mediaId: plugVoice.mediaId, slices: info.slices, rate: info.rate };
      r.variants = [
        [
          {
            mediaId: plugVoice.mediaId,
            kind: 'plug',
            gainDb: plugVoice.gainDb,
            pitchCents: plugVoice.pitchCents,
            delayMs: 0,
            loop: false,
            channels: info.channels,
            durationSec: info.rate ? Math.round((info.samples / info.rate) * 1000) / 1000 : undefined,
          },
        ],
      ];
      r.pick = 'first';
      if (role === 'npcAuto' || ws.cadence === undefined) ws.cadence = plugCadence(info) ?? ws.cadence;
    }
    if (role.startsWith('npc')) {
      const k =
        role === 'npcSingle'
          ? 'single'
          : role === 'npcAuto'
            ? 'auto'
            : role === 'npcSilencedSingle'
              ? 'silencedSingle'
              : 'silencedAuto';
      ws.npc[k] = id;
    } else {
      ws.player ??= {};
      const k =
        role === 'playerSingle'
          ? 'single'
          : role === 'playerAuto'
            ? 'auto'
            : role === 'playerSilencedSingle'
              ? 'silencedSingle'
              : 'silencedAuto';
      ws.player[k] = id;
    }
  }
  const reloads: string[] = [];
  cls.reload.forEach((evId, i) => {
    const ev = evById.get(evId);
    if (!ev) return;
    const id = `weapon.${key}.reload.${i + 1}`;
    const r = b.recipeFromEvent(id, bank, ev, {
      defaults: WEAPON_DEFAULTS.reload,
      category: 'reload.generic',
      label: `${label} · reload part ${i + 1}/${cls.reload.length}`,
      rule: 'structure:reload-family',
      confidence: 'medium',
    });
    if (r) reloads.push(id);
  });
  if (reloads.length) ws.reload = reloads;
  return ws;
}

const PREFERRED_GENERIC = ['m4', 'ak_12', 'r4_c', '556xi', 'l85a2', 'mp5'];

export function pickBest<T>(xs: T[], score: (x: T) => number): T | undefined {
  let best: T | undefined;
  let bs = Number.NEGATIVE_INFINITY;
  for (const x of xs) {
    const s = score(x);
    if (s > bs) {
      bs = s;
      best = x;
    }
  }
  return best;
}

function structuralRules(b: Builder) {
  // footsteps: Global_Foley events with many short mono leaves behind surface switches
  const foley = b.bankByName(RULE_BANKS.foley);
  if (foley) {
    const cands = foley.events.filter((e) => {
      if (e.voices.length < 8) return false;
      const mono = e.voices.filter((v) => v.channels === 1).length / e.voices.length;
      const med = median(e.voices.map((v) => v.durationSec ?? 0.3));
      return mono >= 0.8 && med > 0.02 && med <= 1;
    });
    const best = pickBest(cands, (e) => e.voices.length);
    if (best)
      for (const cat of [
        'footstep.run',
        'footstep.walk',
        'footstep.crouch',
        'footstep.prone',
        'footstep.land',
      ] as SoundCategory[])
        b.categoryRecipe(cat, { bank: foley, event: best }, 'structure:foley-switch-default', 'low');
  }

  // defuser: unnamed PlantBomb events picked by duration (plant/disable ≈ 7 s, beep < 0.8 s)
  const diff = [b.bankByName(RULE_BANKS.diffuser), b.bankByName(RULE_BANKS.diffuserBomb)].filter(
    (x): x is SoundBankInfo => !!x,
  );
  if (diff.length) {
    const all = diff.flatMap((bank) =>
      bank.events.filter((e) => e.voices.length).map((event) => ({ bank, event, d: eventDuration(event) })),
    );
    const used = new Set<number>();
    const take = (cat: SoundCategory, score: (d: number) => number, ok: (d: number) => boolean) => {
      if (b.categories[cat]?.length) return;
      const hit = pickBest(
        all.filter((x) => !used.has(x.event.id) && ok(x.d)),
        (x) => score(x.d),
      );
      if (!hit) return;
      used.add(hit.event.id);
      b.categoryRecipe(cat, hit, 'structure:defuser-duration', 'low');
    };
    take(
      'defuser.beep',
      (d) => -d,
      (d) => d > 0 && d <= 0.8,
    );
    take(
      'defuser.plantStart',
      (d) => -Math.abs(d - 7),
      (d) => d >= 3 && d <= 12,
    );
    take(
      'defuser.disableStart',
      (d) => -Math.abs(d - 7),
      (d) => d >= 3 && d <= 12,
    );
    take(
      'defuser.planted',
      (d) => -Math.abs(d - 2),
      (d) => d > 0.8 && d < 5,
    );
    take(
      'defuser.disabled',
      (d) => -Math.abs(d - 2),
      (d) => d > 0.8 && d < 5,
    );
  }

  // bullet impacts: the Bullets bank event behind the surface material switch (unit 40), else the one
  // with the most short alternatives
  const bullets = b.bankByName(RULE_BANKS.bullets);
  const switched = bullets ? materialSwitched(b, bullets) : undefined;
  if (bullets && switched)
    b.categoryRecipe(
      'bullet.impact',
      { bank: bullets, event: switched.event },
      'structure:bullets-material-switch',
      'medium',
    );
  else if (bullets) {
    const best = pickBest(
      bullets.events.filter(
        (e) => e.voices.length && median(e.voices.map((v) => v.durationSec ?? 0.2)) <= 0.8,
      ),
      (e) => e.voices.length,
    );
    if (best)
      b.categoryRecipe(
        'bullet.impact',
        { bank: bullets, event: best },
        'structure:bullets-most-leaves',
        'low',
      );
  }

  // ambience: per map bank, the loop-heaviest / longest event
  for (const bank of b.banks.values()) {
    const am = bank.name ? ambienceMapKey(bank.name) : undefined;
    if (!am) continue;
    const best = pickBest(
      bank.events.filter((e) => e.voices.length),
      (e) => e.voices.filter((v) => v.loop).length * 1000 + eventDuration(e) + e.voices.length * 0.01,
    );
    if (!best) continue;
    // `_Common`/`_Day`/plain/`_Rework` banks of one map share a key: give each bank its own recipe id
    const slot = am.rank === 2 ? `${am.key}_night` : am.key;
    let id = `ambience.map.${slot}`;
    if (b.recipes[id]) id = `ambience.map.${slot}_${slug(bank.name ?? String(bank.id))}`;
    const r = b.recipeFromEvent(id, bank, best, {
      defaults: CATEGORY_DEFAULTS['ambience.map'],
      category: 'ambience.map',
      label: `${bank.name} · ambience`,
      rule: 'structure:ambience-longest-loop',
      confidence: 'low',
    });
    if (!r) continue;
    b.add('ambience.map', id);
    // per slot: Common before Day/plain; on a tie the reworked map's bank wins
    const prevRank = b.ambienceRank[slot];
    const rework = /rework/i.test(bank.name ?? '');
    if (prevRank === undefined || am.rank < prevRank || (am.rank === prevRank && rework)) {
      b.ambienceByMap[slot] = id;
      b.ambienceRank[slot] = am.rank;
    }
  }
  b.categories['ambience.map']?.sort();
}

/**
 * The short event of a bank whose container tree switches on the surface material group (most states, then
 * most voices) (unit 40). Without a known group, the group of the bank's most-switched short event is taken.
 */
export function materialSwitched(
  b: Builder,
  bank: SoundBankInfo,
  maxMedianSec = 0.8,
): { event: SoundEventInfo; states: number[] } | undefined {
  if (!b.p.eventSwitches) return undefined;
  const cands = bank.events.flatMap((event) => {
    if (!event.voices.length || median(event.voices.map((v) => v.durationSec ?? 0.2)) > maxMedianSec)
      return [];
    const sws = b.p.eventSwitches?.(bank.id, event.id) ?? [];
    return sws
      .filter((s) => (b.surfaceGroup === undefined ? s.states.length >= 4 : s.groupId === b.surfaceGroup))
      .map((s) => ({ event, sw: s }));
  });
  const best = pickBest(cands, (c) => c.sw.states.length * 1000 + c.event.voices.length);
  if (!best) return undefined;
  b.surfaceGroup ??= best.sw.groupId;
  return { event: best.event, states: best.sw.states };
}

function applyTags(b: Builder, tags: SoundTags) {
  for (const [key, t] of Object.entries(tags)) {
    if (!t?.category) continue;
    const m = /^(event|media):(\d+)$/.exec(key);
    if (!m) continue;
    const id = Number(m[2]);
    const cat = t.category;
    if (m[1] === 'event') {
      const hit = b.events.get(id);
      if (!hit) {
        b.log(`soundmap: tag ${key} → ${cat}: event not found in any loaded bank`);
        continue;
      }
      const rid = `tag.${cat}.e${id}`;
      const r = b.recipeFromEvent(rid, hit.bank, hit.event, {
        defaults: CATEGORY_DEFAULTS[cat],
        category: cat,
        label: t.note ?? hit.event.name ?? `tagged event ${id}`,
        rule: 'tag',
        confidence: 'high',
      });
      if (!r) continue;
      // a weaponKey routes shot/reload tags to that weapon; any other category is a plain category tag
      const w = t.weaponKey ? b.weapons[t.weaponKey] : undefined;
      if (w && cat === 'reload.generic') w.reload = [...(w.reload ?? []), rid];
      else if (w && cat === 'shot.generic') w.npc.single = rid;
      else b.add(cat, rid, true);
    } else {
      const info = b.p.media?.(id);
      if (!info) {
        b.log(`soundmap: tag ${key} → ${cat}: media not in the index`);
        continue;
      }
      const rid = `tag.${cat}.m${id}`;
      const d = CATEGORY_DEFAULTS[cat];
      const layer: SoundLayer = {
        mediaId: id,
        kind: info.kind,
        gainDb: 0,
        pitchCents: 0,
        delayMs: 0,
        loop: false,
        channels: info.channels,
      };
      if (info.durationSec !== undefined) layer.durationSec = info.durationSec;
      b.recipes[rid] = {
        id: rid,
        variants: adjustLayers([[layer]], d.adjust),
        pick: 'first',
        bus: d.bus,
        priority: d.priority,
        spatial: d.spatial,
        ...(d.attenuation ? { attenuation: d.attenuation } : {}),
        source: { rule: 'tag', confidence: 'high' },
        category: cat,
        label: t.note ?? `tagged media ${id}`,
      };
      const w = t.weaponKey ? b.weapons[t.weaponKey] : undefined;
      if (w && cat === 'reload.generic') w.reload = [...(w.reload ?? []), rid];
      else b.add(cat, rid, true);
    }
  }
}

const fallbacksOf = (c: AnySoundCategory): AnySoundCategory[] =>
  isDestructionCategory(c) ? DESTRUCTION_FALLBACKS[c] : FALLBACKS[c];

function applyFallbacks(b: Builder, cats: AnySoundCategory[] = ALL_CATEGORIES) {
  for (const cat of cats) {
    if (b.categories[cat]?.length) continue;
    // breadth-first over the fallback graph (only categories that have their own recipes)
    const seen = new Set<AnySoundCategory>([cat]);
    const queue = [...fallbacksOf(cat)];
    let src: string | undefined;
    while (queue.length && !src) {
      const c = queue.shift() as AnySoundCategory;
      if (seen.has(c)) continue;
      seen.add(c);
      // never borrow fallbacks or auto bursts (a PLUG without its slice scheduling plays a whole burst)
      const own = b.categories[c]?.find(
        (id) => !b.recipes[id]?.source?.rule?.startsWith('fallback') && !b.recipes[id]?.plug,
      );
      if (own) src = own;
      else queue.push(...fallbacksOf(c));
    }
    if (!src) continue;
    const base = b.recipes[src];
    const d = categoryDefaults(cat);
    const id = `${cat}.fallback`;
    const r: SoundRecipe = {
      ...base,
      id,
      variants: adjustLayers(base.variants, d.adjust),
      bus: d.bus,
      priority: d.priority,
      spatial: d.spatial,
      source: { ...base.source, rule: `fallback:${src}`, confidence: 'low' },
      label: `${base.label ?? src} (fallback)`,
    };
    delete r.materialState;
    setCategory(r, cat);
    if (d.attenuation) r.attenuation = d.attenuation;
    else delete r.attenuation;
    b.recipes[id] = r;
    b.categories[cat] = [id];
  }
}

export async function buildSoundMapFrom(
  p: SoundMapProvider,
  opts: BuildSoundMapOptions = {},
): Promise<SoundMap> {
  const b = new Builder(p, opts);
  const refs = new Map<number, SoundBankRef>();
  for (const r of p.listBanks()) if (!refs.has(r.id)) refs.set(r.id, r);
  const all = [...refs.values()];

  // 1. banks the rules need: weapon banks, rule banks, ambience, gadget/global banks
  const ruleIds = new Set<number>([
    ...weaponEntries().map((w) => w.bankId),
    ...Object.values(RULE_BANKS).map(fnv1Lower),
    ...AMBIENCE_BANKS.map(fnv1Lower),
    ...Object.values(DESTRUCTION_BANKS).map(fnv1Lower),
  ]);
  const first = all.filter((r) => {
    const n = b.bankName(r);
    return ruleIds.has(r.id) || (n !== undefined && RULE_BANK_NAME.test(n) && !NON_RULE_BANK.test(n));
  });
  let done = await b.load(first, 0, all.length);

  // named or tagged events not found yet → also scan the remaining non-VO banks; events tagged by hand
  // may live anywhere, so if one is still missing scan the VO/cinematic banks too
  const tags = p.tags?.() ?? {};
  const tagged = new Set<number>();
  for (const [k, t] of Object.entries(tags)) {
    const m = /^event:(\d+)$/.exec(k);
    if (m && t?.category) tagged.add(Number(m[1]));
  }
  const wanted = new Set<number>(tagged);
  for (const list of Object.values(NAMED_RULES)) for (const n of list ?? []) wanted.add(fnv1Lower(n));
  for (const list of Object.values(DESTRUCTION_NAMED_RULES))
    for (const n of list ?? []) wanted.add(fnv1Lower(n));
  if ([...wanted].some((id) => !b.events.has(id))) {
    const rest = all.filter((r) => {
      const n = b.bankName(r);
      return !(n && NON_RULE_BANK.test(n));
    });
    done = await b.load(rest, done, all.length);
  }
  if ([...tagged].some((id) => !b.events.has(id))) done = await b.load(all, done, all.length);
  opts.onProgress?.(done, all.length, 'rules');

  // 2. weapons — keys first: `bank:<id>` tag overrides claim theirs before curated/derived keys, and a
  // bank whose key is already taken falls back to `bank_<bankslug>` (never two banks on one key)
  const byBankId = new Map(weaponEntries().map((w) => [w.bankId, w]));
  const bankOverride = new Map<number, string>();
  for (const [k, t] of Object.entries(tags)) {
    const m = /^bank:(\d+)$/.exec(k);
    if (m && t?.weaponKey) bankOverride.set(Number(m[1]), t.weaponKey);
  }
  const plan = [...b.banks.values()].flatMap((bank) => {
    const parsed = bank.name ? parseWeaponBankName(bank.name) : undefined;
    if (!parsed || parsed.weaponClass === 'Bullets') return [];
    return [{ bank, parsed, entry: byBankId.get(bank.id), key: '', displaced: false }];
  });
  const claimed = new Set<string>();
  for (const w of plan) {
    const o = bankOverride.get(w.bank.id);
    if (o && !claimed.has(o)) {
      w.key = o;
      claimed.add(o);
    }
  }
  for (const w of plan) {
    if (w.key) continue;
    w.key = w.entry?.weaponKey ?? `bank_${slug(w.parsed.weapon)}`;
    if (claimed.has(w.key)) {
      b.log(`soundmap: weapon key ${w.key} already taken — ${w.bank.name} keyed by bank name`);
      w.displaced = true;
      w.key = `bank_${slug(w.bank.name as string)}`;
    }
    claimed.add(w.key);
  }
  const entriesByKey = new Map<string, WeaponEntry>();
  const displacedEntries: WeaponEntry[] = [];
  for (const w of plan) {
    const cls = classifyWeaponBank(w.bank);
    b.classifications.push(cls);
    if (w.entry && w.displaced) displacedEntries.push(w.entry);
    else if (w.entry) entriesByKey.set(w.key, w.entry);
    b.weapons[w.key] = await buildWeapon(b, w.bank, cls, w.key, w.entry);
  }
  // skin banks (`_USSS`, `_JGK`, FNMinimi) that hold no fire events of their own borrow the base weapon's
  for (const w of Object.values(b.weapons)) {
    const entry = w.bankId !== undefined ? byBankId.get(w.bankId) : undefined;
    const base = entry?.skinOf ? byBankId.get(fnv1Lower(`BNK_S_W_${entry.skinOf}`)) : undefined;
    const bw = base ? Object.values(b.weapons).find((x) => x.bankId === base.bankId) : undefined;
    if (!bw || w.npc.single || w.npc.auto) continue;
    w.npc = { ...bw.npc, ...w.npc };
    if (bw.player) w.player = { ...bw.player, ...w.player };
    w.reload ??= bw.reload;
    w.cadence ??= bw.cadence;
  }

  // generic shot + reload from a common rifle
  const generic =
    PREFERRED_GENERIC.map((k) => b.weapons[k]).find((w) => w?.npc.single || w?.npc.auto) ??
    Object.values(b.weapons).find((w) => w.npc.single) ??
    Object.values(b.weapons).find((w) => w.npc.auto);
  const shot = generic?.npc.single ?? generic?.npc.auto;
  if (shot) b.add('shot.generic', shot);
  const reloadSrc =
    PREFERRED_GENERIC.map((k) => b.weapons[k]).find((w) => w?.reload?.length) ??
    Object.values(b.weapons).find((w) => w.reload?.length);
  for (const r of reloadSrc?.reload ?? []) b.add('reload.generic', r);

  // 3. named rules
  for (const cat of ALL_CATEGORIES) {
    for (const name of NAMED_RULES[cat] ?? []) {
      const hit = b.events.get(fnv1Lower(name));
      if (!hit) continue;
      const ev = hit.event.name ? hit : { ...hit, event: { ...hit.event, name } };
      b.categoryRecipe(cat, ev, 'named', NAMED_RULE_CONFIDENCE[cat] ?? 'high');
    }
  }
  for (const cat of DESTRUCTION_CATEGORIES) {
    for (const name of DESTRUCTION_NAMED_RULES[cat] ?? []) {
      const hit = b.events.get(fnv1Lower(name));
      if (!hit) continue;
      const ev = hit.event.name ? hit : { ...hit, event: { ...hit.event, name } };
      b.categoryRecipe(cat, ev, 'named', 'high');
    }
  }

  // 4. structural rules (+ unit 40: materials, melee, reinforcements, object sounds), 5. tags (front),
  // 6. fallbacks (base categories first: unit-40 chains end in them)
  b.surfaceGroup = opts.surfaces?.groupId;
  structuralRules(b);
  const destruction = destructionRules(b, opts.surfaces);
  applyTags(b, tags);
  applyFallbacks(b);
  applyFallbacks(b, DESTRUCTION_CATEGORIES);
  for (const cat of DESTRUCTION_CATEGORIES) {
    const l = b.categories[cat];
    if (l?.length) destruction.destruction.categories[cat] = l;
  }
  const baseCategories: Partial<Record<SoundCategory, string[]>> = {};
  for (const [cat, l] of Object.entries(b.categories))
    if (!isDestructionCategory(cat)) baseCategories[cat as SoundCategory] = l;

  // names / hashes
  const present = new Set(Object.keys(b.weapons));
  // a displaced bank's names follow its curated key (now held by the bank re-tagged onto it)
  const nameIndex = weaponNameIndex(
    [...entriesByKey.values(), ...displacedEntries].filter((e) => present.has(e.weaponKey)),
  );
  for (const [key, e] of entriesByKey) {
    if (e.weaponKey === key) continue;
    // bank re-tagged to another key: its display names now point there
    for (const n of e.names) nameIndex[n.toLowerCase()] = key;
  }
  const weaponHashToKey: Record<string, string> = {};
  for (const w of opts.weaponHashes ?? []) {
    const k = lookupWeaponKey(nameIndex, w.name);
    if (k) weaponHashToKey[w.hash] = k;
  }
  if (opts.uidHints !== false)
    for (const [hash, h] of Object.entries(WEAPON_UID_HINTS)) {
      if (weaponHashToKey[hash]) continue;
      const k = lookupWeaponKey(nameIndex, h.name);
      if (k) weaponHashToKey[hash] = k;
    }

  const map: SoundMap = {
    version: 1,
    builtAt: opts.builtAt ?? new Date().toISOString(),
    recipes: b.recipes,
    weapons: b.weapons,
    weaponHashToKey,
    weaponNameToKey: nameIndex,
    categories: baseCategories,
    ambienceByMap: b.ambienceByMap,
    destruction: destruction.destruction,
  };
  map.stats = soundMapStats(map, {
    bankNames: all.map((r) => b.bankName(r)).filter((n): n is string => !!n),
    banksTotal: all.length,
    banksLoaded: b.banks.size,
    classifications: b.classifications,
  });
  map.stats.destruction = destructionStats(map, destruction.banks);
  return map;
}

export function soundMapStats(
  map: SoundMap,
  info: {
    bankNames: string[];
    banksTotal: number;
    banksLoaded: number;
    classifications: WeaponBankClassification[];
  },
): SoundMapStats {
  const cls = info.classifications;
  const missing = ALL_CATEGORIES.filter((c) => !map.categories[c]?.length);
  return {
    banks: {
      total: info.banksTotal,
      loaded: info.banksLoaded,
      weapon: info.bankNames.filter((n) => parseWeaponBankName(n)).length,
    },
    weaponBanksByName: classifyBankNames(info.bankNames),
    weaponBanks: {
      loaded: cls.length,
      classified: cls.filter((c) => c.identifiable).length,
      npcSingle: cls.filter((c) => c.roles.npcSingle !== undefined).length,
      npcAuto: cls.filter((c) => c.roles.npcAuto !== undefined).length,
      npcSilenced: cls.filter(
        (c) => c.roles.npcSilencedSingle !== undefined || c.roles.npcSilencedAuto !== undefined,
      ).length,
      player: cls.filter((c) => c.roles.playerSingle !== undefined || c.roles.playerAuto !== undefined)
        .length,
      reload: cls.filter((c) => c.reload.length > 0).length,
      unclassified: cls.filter((c) => !c.identifiable).map((c) => c.bankName ?? String(c.bankId)),
    },
    categories: { covered: ALL_CATEGORIES.length - missing.length, total: ALL_CATEGORIES.length, missing },
    recipes: Object.keys(map.recipes).length,
  };
}
