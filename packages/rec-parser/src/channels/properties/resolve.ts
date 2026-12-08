/**
 * Facts (collect.ts) → MatchEventsResult. Every player reference is resolved to a header player index:
 * player entity → `playerId` → ctx.playerIndexById, with profile id and name as fallbacks; per-player
 * child entities (stats, defuser, …) resolve through the link from their player entity; kill-feed names
 * resolve through the header names and the names the property tree attaches to player entities.
 */
import { resolveOperator, weaponByHash } from '@r6/game-data';
import type {
  ClockTrack,
  DefuseEvent,
  GameEvent,
  KillEvent,
  MessageEvent,
  OperatorRef,
  PhaseEvent,
  PlantEvent,
  RoundEndEvent,
  RoundPhases,
  ScoreboardRow,
  TeamIndex,
} from '@r6/shared';
import type { DecodeContext, MatchEventsResult } from '../../contracts';
import { winnerOf } from '../../core/summary';
import type { EntValue, PropFacts, TimedValue } from './collect';
import { CLASS, feedTemplateText, LINK, PROP } from './hashes';

export interface ResolveOptions {
  /** Seconds from recording start to the last frame. */
  duration: number;
}

/** Countdown jump (seconds) that separates clock phases. */
const PHASE_JUMP = 5;
/** Plant / defuse timer value at or below which the action counts as completed. */
const COMPLETE_TIMER = 0.12;
/** A countdown written this long after the round-end record still belongs to the round (one record). */
const END_SLACK = 0.1;
/** Clock simplification tolerance (seconds). */
const CLOCK_TOL = 0.02;
/** Max distance (seconds) between a kill-feed entry and the scoreboard counters it moved. */
const KILL_MATCH_S = 0.25;
/** Counter rises this soon after a stats entity appears are a reconnect restore, not events. */
const RESTORE_S = 1;

// ───────────────────────────── players ─────────────────────────────

/** Header names in header player order (same walk as `headerFromKV`). */
export function headerNames(raw: [string, string][]): string[] {
  const names: string[] = [];
  let idx = -1;
  for (const [k, v] of raw) {
    if (k === 'playerid') idx++;
    else if (k === 'playername' && idx >= 0 && names[idx] === undefined) names[idx] = v;
  }
  return names;
}

export class PlayerResolver {
  /** entity → player index (player entities and their direct children). */
  readonly entIndex = new Map<string, number>();
  /** Every name variant → player index. */
  private readonly byName = new Map<string, number>();
  private readonly byNameLower = new Map<string, number>();
  /** Real name per player index (header, else property tree) — used to normalise message text. */
  readonly realNames: (string | undefined)[] = [];
  readonly playerEnts = new Set<string>();

  constructor(
    f: PropFacts,
    private readonly ctx: DecodeContext,
  ) {
    const byProfile = new Map<string, number>();
    for (const p of ctx.players) if (p.profileId) byProfile.set(p.profileId.toLowerCase(), p.index);
    const hdr = headerNames(ctx.header.raw);
    hdr.forEach((n, i) => {
      if (n) this.addName(n, i);
    });
    for (const p of ctx.players) this.addName(p.name, p.index);
    for (const p of ctx.players) this.realNames[p.index] = hdr[p.index];

    // player entities: playerid first, then profile id, then name
    const cand = new Set<string>([...f.playerId.keys(), ...f.profileId.keys()]);
    for (const ent of cand) {
      const pid = f.playerId.get(ent);
      let i = pid !== undefined ? ctx.playerIndexById[pid] : undefined;
      if (i === undefined) {
        const prof = f.profileId.get(ent);
        if (prof) i = byProfile.get(prof.toLowerCase());
      }
      if (i === undefined) {
        const nm = f.name.get(ent);
        if (nm) i = this.nameIndex(nm);
      }
      if (i === undefined || i < 0 || i >= ctx.players.length) continue;
      this.entIndex.set(ent, i);
      this.playerEnts.add(ent);
    }
    // property-tree names of resolved player entities (may differ in case / be the only source)
    for (const [ent, i] of this.entIndex) {
      const nm = f.name.get(ent);
      if (nm) {
        this.addName(nm, i);
        this.realNames[i] ??= nm;
      }
    }
    // direct children of player entities (stats, defuser, inventory holder, spawn, …)
    for (const l of f.links) {
      if (l.child === '0') continue;
      const i = this.entIndex.get(l.parent);
      if (i !== undefined && !this.playerEnts.has(l.child)) this.entIndex.set(l.child, i);
    }
    for (const d of f.decls) {
      const i = this.entIndex.get(d.parent);
      if (i !== undefined && !this.playerEnts.has(d.child)) this.entIndex.set(d.child, i);
    }
  }

  private addName(name: string, i: number) {
    if (!name) return;
    if (!this.byName.has(name)) this.byName.set(name, i);
    const lo = name.trim().toLowerCase();
    if (!this.byNameLower.has(lo)) this.byNameLower.set(lo, i);
  }

  nameIndex(name: string | undefined): number | undefined {
    if (!name) return undefined;
    return this.byName.get(name) ?? this.byNameLower.get(name.trim().toLowerCase());
  }

  of(ent: string | undefined): number | undefined {
    return ent === undefined ? undefined : this.entIndex.get(ent);
  }

  team(i: number | undefined): TeamIndex | undefined {
    return i === undefined ? undefined : this.ctx.players[i]?.teamIndex;
  }
}

/**
 * Replace real player names in a feed text with the names the caller uses (anonymised in the CLI).
 * One pass, longest name first, and only where the name is not part of a longer word, so a replacement
 * is never rewritten again and "Al" does not touch "Alpha".
 */
export function normaliseText(text: string, real: (string | undefined)[], shown: string[]): string {
  const map = new Map<string, string>();
  real.forEach((r, i) => {
    const s = shown[i];
    if (r && s !== undefined && r !== s && !map.has(r)) map.set(r, s);
  });
  if (!map.size) return text;
  const alt = [...map.keys()]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alt})(?![\\p{L}\\p{N}_])`, 'gu');
  return text.replace(re, (m) => map.get(m) ?? m);
}

// ───────────────────────────── clock & phases ─────────────────────────────

export interface ClockAnalysis {
  /** Remaining seconds, record-time ordered (ms field when present). */
  series: TimedValue<number>[];
  startsInPrep: boolean;
  prepStart?: number;
  actionStart?: number;
  /** Clock discontinuities after the action started (the post-plant reset to 45 s is one). */
  jumps: number[];
  /** Round end (round state → not running after the round ran). */
  end?: number;
}

function firstAfter(list: TimedValue<number>[], t: number, pred: (v: number) => boolean): number | undefined {
  for (const x of list) if (x.t >= t && pred(x.v)) return x.t;
  return undefined;
}

/**
 * Time in [from, until] at which the countdown ran out by itself. The game also zeroes the clock when a
 * round ends early, so the FIRST zero after `from` only counts when the sample before it was ≤ 1.5 s.
 */
export function naturalZero(series: TimedValue<number>[], from: number, until: number): number | undefined {
  for (let i = 1; i < series.length; i++) {
    const s = series[i];
    if (s.t < from) continue;
    if (s.t > until) return undefined;
    if (s.v <= 0.05) return series[i - 1].v <= 1.5 ? s.t : undefined;
  }
  return undefined;
}

export function analyseClock(f: PropFacts): ClockAnalysis {
  const series: TimedValue<number>[] = f.clockMs.length
    ? f.clockMs.map((x) => ({ t: x.t, v: x.v / 1000 }))
    : f.clockSeconds.map((x) => ({ t: x.t, v: x.v }));
  const out: ClockAnalysis = { series, startsInPrep: false, jumps: [] };
  if (!series.length) return out;
  // skip leading zero samples (clock not started yet)
  let k = 0;
  while (k < series.length && series[k].v <= 0) k++;
  if (k >= series.length) return out;
  // prep is 45 s, action 180 s; a recording that starts mid-action starts above 46 s
  out.startsInPrep = series[k].v <= 46;
  if (out.startsInPrep) out.prepStart = series[k].t;
  else out.actionStart = series[k].t;
  for (let i = k + 1; i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if (Math.abs(b.v - a.v) <= PHASE_JUMP || b.v <= 0) continue;
    if (out.actionStart === undefined) {
      if (b.v > a.v) out.actionStart = b.t;
    } else out.jumps.push(b.t);
  }
  out.end = firstAfter(f.roundState, out.actionStart ?? series[k].t, (v) => v === 3);
  return out;
}

function simplify(t: number[], v: number[], ph: number[]): ClockTrack {
  const keep: number[] = [];
  for (let i = 0; i < t.length; i++) {
    if (i === 0 || i === t.length - 1 || ph[i] !== ph[i - 1] || ph[i] !== ph[i + 1]) {
      keep.push(i);
      continue;
    }
    const a = keep[keep.length - 1];
    const b = i + 1;
    const span = t[b] - t[a];
    const pred = span > 0 ? v[a] + ((v[b] - v[a]) * (t[i] - t[a])) / span : v[a];
    if (Math.abs(pred - v[i]) > CLOCK_TOL) keep.push(i);
  }
  return {
    t: Float32Array.from(keep, (i) => t[i]),
    remaining: Float32Array.from(keep, (i) => v[i]),
    phase: Uint8Array.from(keep, (i) => ph[i]),
  };
}

export function buildClock(c: ClockAnalysis, plantAt: number | undefined): ClockTrack | undefined {
  if (!c.series.length) return undefined;
  const t: number[] = [];
  const v: number[] = [];
  const ph: number[] = [];
  for (const s of c.series) {
    // drop a repeated sample at the same time (keeps the last value)
    if (t.length && t[t.length - 1] === s.t) {
      v[v.length - 1] = s.v;
      continue;
    }
    t.push(s.t);
    v.push(s.v);
    const p =
      plantAt !== undefined && s.t >= plantAt
        ? 2
        : c.startsInPrep && (c.actionStart === undefined || s.t < c.actionStart)
          ? 0
          : 1;
    ph.push(p);
  }
  return simplify(t, v, ph);
}

// ───────────────────────────── helpers ─────────────────────────────

/** Latest value per entity of a list (time ordered). */
function lastByEnt<V>(list: EntValue<V>[] | undefined): Map<string, EntValue<V>> {
  const m = new Map<string, EntValue<V>>();
  for (const x of list ?? []) m.set(x.ent, x);
  return m;
}

/** A rise of a scoreboard counter (records only). */
export interface CounterRise {
  t: number;
  ent: string;
  by: number;
}

/**
 * Times at which a counter rose, per entity. A player who reconnects gets a fresh stats entity whose
 * counters are restored from 0 right after it appears, so rises within `RESTORE_S` of an entity's first
 * value are not events.
 */
export function counterRises(list: EntValue<number>[] | undefined): CounterRise[] {
  const prev = new Map<string, number>();
  const born = new Map<string, number>();
  const out: CounterRise[] = [];
  for (const x of list ?? []) {
    const p = prev.get(x.ent);
    prev.set(x.ent, x.v);
    if (!born.has(x.ent)) born.set(x.ent, x.initial ? Number.NEGATIVE_INFINITY : x.t);
    if (x.initial || p === undefined || x.v <= p) continue;
    if (x.t - (born.get(x.ent) ?? 0) < RESTORE_S) continue;
    out.push({ t: x.t, ent: x.ent, by: x.v - p });
  }
  return out;
}

/** Unused counter rises, consumed while kill-feed entries claim them. */
class RisePool {
  private readonly left: { t: number; player: number; n: number }[] = [];
  constructor(rises: CounterRise[], pr: PlayerResolver) {
    for (const r of rises) {
      const p = pr.of(r.ent);
      if (p !== undefined) this.left.push({ t: r.t, player: p, n: r.by });
    }
  }
  /** Take the nearest rise within the match window whose player passes `ok`. */
  take(t: number, ok: (player: number) => boolean): number | undefined {
    let best = -1;
    let bestD = KILL_MATCH_S;
    for (let i = 0; i < this.left.length; i++) {
      const r = this.left[i];
      const d = Math.abs(r.t - t);
      if (r.n > 0 && d <= bestD && ok(r.player)) {
        best = i;
        bestD = d;
      }
    }
    if (best < 0) return undefined;
    this.left[best].n--;
    return this.left[best].player;
  }
  remaining(): { t: number; player: number }[] {
    return this.left.filter((r) => r.n > 0);
  }
}

// ───────────────────────────── main ─────────────────────────────

interface ActionState {
  kind: 'plant' | 'defuse';
  start: number;
  player?: number;
  /** Time the countdown reached ~0 (the action completed). */
  doneAt?: number;
}

export function resolveFacts(f: PropFacts, ctx: DecodeContext, opts: ResolveOptions): MatchEventsResult {
  const warn = (m: string) => ctx.warnings.push(`matchEvents: ${m}`);
  const pr = new PlayerResolver(f, ctx);
  const events: GameEvent[] = [];
  const nPlayers = ctx.players.length;

  if (f.stats.badRecords) warn(`${f.stats.badRecords} property records did not tokenize cleanly`);
  const resolvedPlayers = new Set(pr.entIndex.values());
  const unresolvedPlayers = ctx.players.filter((p) => !resolvedPlayers.has(p.index));
  if (unresolvedPlayers.length)
    warn(`${unresolvedPlayers.length} header players have no property-tree entity`);

  // ── clock / round state ──
  const clock = analyseClock(f);
  const roundEnd = clock.end;
  const endLimit = roundEnd ?? Number.POSITIVE_INFINITY;

  // ── teams ──
  const teamEnts = new Set<string>(f.teamPlayers.keys());
  for (const [ent, cls] of f.classOf) if (cls === CLASS.team) teamEnts.add(ent);
  const teamIndexOfEnt = new Map<string, TeamIndex>();
  for (const te of teamEnts) {
    const votes = [0, 0];
    for (const pe of f.teamPlayers.get(te) ?? []) {
      const tm = pr.team(pr.of(pe));
      if (tm !== undefined) votes[tm]++;
    }
    for (const [pe, ref] of f.teamRef) {
      if (ref !== te) continue;
      const tm = pr.team(pr.of(pe));
      if (tm !== undefined) votes[tm]++;
    }
    if (votes[0] !== votes[1]) teamIndexOfEnt.set(te, votes[0] > votes[1] ? 0 : 1);
  }

  // ── kill feed ──
  // Names resolve the participants; a name the feed hides ("" — e.g. an enemy shown anonymously) is
  // recovered from the scoreboard counters (`kills` / `deaths`) that moved in the same record.
  const killRises = new RisePool(counterRises(f.counters.get(PROP.kills)), pr);
  const deathRises = new RisePool(counterRises(f.counters.get(PROP.deaths)), pr);
  const kills: KillEvent[] = [];
  const messages: MessageEvent[] = [];
  const seenMsg = new Set<string>();
  const shownNames = ctx.players.map((p) => p.name);
  interface Pending {
    t: number;
    s: (typeof f.feed)[number];
    victim?: number;
    killer?: number;
    /** killer field names a player that is the victim (suicide) */
    self: boolean;
    killerNamed: boolean;
  }
  const pending: Pending[] = [];
  // the feed re-sends its rows whenever the feed array changes, and recycles row entities: a row is
  // identified by its entity AND its content
  const seenFeed = new Set<string>();
  for (const s of f.feed) {
    if (s.initial) continue;
    if (s.type === 2) {
      // literal text (Y11S3), else a localised template whose wording is known (Y11S4)
      const text = s.text || feedTemplateText(s.textId, s.args);
      const key = `${s.ent}\u0000${text}`;
      if (text && !seenMsg.has(key)) {
        seenMsg.add(key);
        messages.push({ kind: 'message', t: s.t, text: normaliseText(text, pr.realNames, shownNames) });
      }
      continue;
    }
    const isKill = s.type === 0 && (s.kind === 1 || !!s.victim || !!s.killer);
    const key = `${s.ent}\u0000${s.killer ?? ''}\u0000${s.victim ?? ''}`;
    if (!isKill || seenFeed.has(key)) continue;
    seenFeed.add(key);
    const victim = pr.nameIndex(s.victim);
    const killer = pr.nameIndex(s.killer);
    pending.push({
      t: s.t,
      s,
      victim,
      killer,
      self: killer !== undefined && killer === victim,
      killerNamed: !!s.killer,
    });
  }
  // pass 1: named participants claim their own counter rises
  for (const k of pending) {
    if (k.victim !== undefined) deathRises.take(k.t, (p) => p === k.victim);
    if (k.killer !== undefined && !k.self) killRises.take(k.t, (p) => p === k.killer);
  }
  // pass 2: hidden / unknown names take the remaining rises of that record
  let recovered = 0;
  let unresolved = 0;
  for (const k of pending) {
    if (k.victim === undefined) {
      k.victim = deathRises.take(k.t, () => true);
      if (k.victim !== undefined) recovered++;
    }
    if (k.killer === undefined && k.victim !== undefined) {
      const vt = pr.team(k.victim);
      const v = k.victim;
      k.killer = killRises.take(k.t, (p) => p !== v && pr.team(p) !== vt);
      if (k.killer !== undefined) recovered++;
      else if (k.killerNamed) unresolved++;
    }
    if (k.victim === undefined) unresolved++;
  }
  const victimDone = new Set<number>();
  let duplicates = 0;
  for (const k of pending) {
    const victim = k.victim;
    if (victim === undefined) continue;
    if (victimDone.has(victim)) {
      duplicates++;
      continue;
    }
    victimDone.add(victim);
    const killer = k.self ? undefined : k.killer;
    const s = k.s;
    const ev: KillEvent = {
      kind: 'kill',
      t: k.t,
      killer,
      victim,
      headshot: !!s.headshot,
      teamkill: killer !== undefined && pr.team(killer) === pr.team(victim),
    };
    if (s.weapon && s.weapon !== '0') {
      ev.weaponHash = s.weapon;
      const wn = weaponByHash(s.weapon)?.name;
      if (wn) ev.weaponName = wn;
    }
    kills.push(ev);
  }
  if (recovered) warn(`${recovered} hidden kill-feed names recovered from scoreboard counters`);
  if (unresolved) warn(`${unresolved} kill-feed participants did not resolve to a player`);
  if (duplicates) warn(`${duplicates} duplicate kill-feed entries for an already dead victim dropped`);

  // a death the feed missed entirely: a deaths rise during the round that coincides with another
  // player's kills rise (stat corrections and reconnect restores have no partner)
  const actionFrom = clock.actionStart ?? 0;
  for (const d of deathRises.remaining()) {
    if (victimDone.has(d.player) || d.t < actionFrom || d.t > endLimit + 1) continue;
    const vt = pr.team(d.player);
    const killer = killRises.take(d.t, (p) => p !== d.player && pr.team(p) !== vt);
    if (killer === undefined) continue;
    victimDone.add(d.player);
    kills.push({ kind: 'kill', t: d.t, killer, victim: d.player, headshot: false, teamkill: false });
    warn(`kill of player ${d.player} at ${d.t.toFixed(1)} s has no kill-feed entry (from scoreboard)`);
  }
  kills.sort((a, b) => a.t - b.t);
  events.push(...kills, ...messages);

  // ── operators ──
  const opsByPlayer: { t: number; id: string; initial: boolean }[][] = Array.from(
    { length: nPlayers },
    () => [],
  );
  for (const o of f.operator) {
    const p = pr.of(o.ent);
    if (p === undefined || o.v === '0') continue;
    const list = opsByPlayer[p];
    if (list.length && list[list.length - 1].id === o.v) continue;
    list.push({ t: o.t, id: o.v, initial: o.initial });
  }
  const opRef = (p: number, id: string): OperatorRef => {
    const list = opsByPlayer[p];
    const hdr = ctx.players[p]?.operator ?? {};
    if (list.length && list[list.length - 1].id === id) return { ...hdr, id };
    return resolveOperator({ id, side: hdr.side });
  };
  const startOperators: (OperatorRef | undefined)[] = opsByPlayer.map((list, p) =>
    list.length ? opRef(p, list[0].id) : undefined,
  );
  for (let p = 0; p < nPlayers; p++) {
    const list = opsByPlayer[p];
    for (let i = 1; i < list.length; i++)
      events.push({
        kind: 'operatorSwap',
        t: list[i].t,
        player: p,
        from: opRef(p, list[i - 1].id),
        to: opRef(p, list[i].id),
      });
  }

  // ── defuser: plant / defuse ──
  const plants: PlantEvent[] = [];
  const defuses: DefuseEvent[] = [];
  const active = new Map<string, ActionState>();
  const carriers = new Set<number>();
  const finish = (a: ActionState, t: number, completed: boolean) => {
    const phase = completed ? 'complete' : 'cancel';
    if (a.kind === 'plant') plants.push({ kind: 'plant', t, phase, player: a.player });
    else defuses.push({ kind: 'defuse', t, phase, player: a.player });
  };
  // An action completed when its countdown reached ~0 by the round end. The record that ends an action
  // writes the time left (~0.00x on completion, e.g. 4.3 on a cancel); the idle state may arrive after
  // the round end. Countdowns after the round end do not count: the game lets a cut-off action run on.
  const timerLimit = endLimit + END_SLACK;
  const prevState = new Map<string, number>();
  for (const s of f.defuser) {
    const owner = pr.of(s.ent);
    if (s.carried && owner !== undefined && !s.initial && s.t < endLimit) carriers.add(owner);
    const a = active.get(s.ent);
    if (a && s.timer !== undefined && s.timer <= COMPLETE_TIMER && s.t <= timerLimit) a.doneAt ??= s.t;
    if (s.state === undefined) continue;
    const prev = prevState.get(s.ent) ?? 2;
    prevState.set(s.ent, s.state);
    if (s.initial || s.state === prev) continue;
    if (a) {
      active.delete(s.ent);
      const t = s.t <= endLimit ? s.t : (a.doneAt ?? endLimit);
      finish(a, t, a.doneAt !== undefined);
    }
    if ((s.state === 0 || s.state === 1) && s.t < endLimit) {
      const kind = s.state === 0 ? 'plant' : 'defuse';
      active.set(s.ent, { kind, start: s.t, player: owner });
      if (kind === 'plant') plants.push({ kind: 'plant', t: s.t, phase: 'start', player: owner });
      else defuses.push({ kind: 'defuse', t: s.t, phase: 'start', player: owner });
    }
  }
  // actions still running at the round end: completed if the countdown ran out, else interrupted
  if (roundEnd !== undefined)
    for (const a of active.values()) finish(a, a.doneAt ?? roundEnd, a.doneAt !== undefined);
  plants.sort((a, b) => a.t - b.t);
  defuses.sort((a, b) => a.t - b.t);

  const plantComplete = plants.find((p) => p.phase === 'complete');
  const defuseComplete = defuses.find((d) => d.phase === 'complete');
  // fallback without defuser data: the post-plant clock reset is the first discontinuity of the action
  const plantAt =
    plantComplete?.t ??
    (f.defuser.length === 0 && clock.jumps.length && clock.jumps[0] < endLimit ? clock.jumps[0] : undefined);
  events.push(...plants, ...defuses);

  // ── detonation: the post-plant countdown ran out without a defuse ──
  let detonateAt: number | undefined;
  if (plantAt !== undefined && !defuseComplete)
    detonateAt = naturalZero(clock.series, plantAt + 1, endLimit + 0.5);
  if (detonateAt !== undefined) events.push({ kind: 'detonate', t: detonateAt });

  // ── attackers ──
  const votes = [0, 0];
  for (const c of carriers) {
    const tm = pr.team(c);
    if (tm !== undefined) votes[tm] += 2;
  }
  for (const p of plants) {
    const tm = pr.team(p.player);
    if (tm !== undefined) votes[tm] += 3;
  }
  for (const d of defuses) {
    const tm = pr.team(d.player);
    if (tm !== undefined) votes[tm === 0 ? 1 : 0] += 3;
  }
  const attackerTeam: TeamIndex | undefined = votes[0] === votes[1] ? undefined : votes[0] > votes[1] ? 0 : 1;

  // ── site: the objective (bomb-site pair) of this round ──
  // Each team entity links (`teamSite`) to a site entity with that team's latest pick; `siteActive` = 1
  // marks the current defenders' one (the other is stale from when that team defended).
  const siteText = lastByEnt(f.locations.filter((l) => f.classOf.get(l.ent) === CLASS.site));
  const usable = (ent: string) => {
    const v = siteText.get(ent)?.v.trim();
    return v && v.toUpperCase() !== 'RANDOM' ? v : undefined;
  };
  const activeSites = [...lastByEnt(f.siteActive)].filter(([, x]) => x.v === 1).map(([e]) => e);
  const defenderSites = f.links
    .filter((l) => l.hash === LINK.teamSite && attackerTeam !== undefined)
    .filter(
      (l) => teamIndexOfEnt.get(l.parent) !== undefined && teamIndexOfEnt.get(l.parent) !== attackerTeam,
    )
    .map((l) => l.child);
  const anySite = [...siteText.keys()].filter((e) => usable(e));
  let site = [...activeSites, ...defenderSites].map(usable).find((v) => v !== undefined);
  if (site === undefined && anySite.length === 1) site = usable(anySite[0]);
  if (site) site = site.replace(/\s*<br\s*\/?>\s*/gi, ' / ').trim();
  if (site) for (const p of plants) p.site = site;

  // ── scoreboard ──
  const statEnts = new Set<string>();
  for (const l of f.links) if (l.hash === LINK.stats && l.child !== '0') statEnts.add(l.child);
  for (const [ent, cls] of f.classOf) if (cls === CLASS.stats) statEnts.add(ent);
  const lastKills = lastByEnt(f.counters.get(PROP.kills));
  const lastAssists = lastByEnt(f.counters.get(PROP.assists));
  const lastScore = lastByEnt(f.counters.get(PROP.score));
  // a reconnecting player has an old and a new stats entity: keep the most recently updated one
  const rows = new Map<number, { row: ScoreboardRow; at: number }>();
  for (const ent of statEnts) {
    const p = pr.of(ent);
    if (p === undefined || teamEnts.has(ent)) continue;
    const k = lastKills.get(ent);
    const a = lastAssists.get(ent);
    const s = lastScore.get(ent);
    if (!k && !a && !s) continue;
    const at = Math.max(k?.t ?? -1, a?.t ?? -1, s?.t ?? -1);
    const prev = rows.get(p);
    if (prev && prev.at > at) continue;
    rows.set(p, { at, row: { playerIndex: p, score: s?.v ?? 0, kills: k?.v ?? 0, assists: a?.v ?? 0 } });
  }
  const scoreboard = rows.size
    ? [...rows.values()].map((r) => r.row).sort((a, b) => a.playerIndex - b.playerIndex)
    : undefined;

  // ── winner: header scores (authoritative), cross-checked with the team score rise at round end ──
  const headerWinner = winnerOf(ctx.header);
  let treeWinner: TeamIndex | undefined;
  for (const r of counterRises((f.counters.get(PROP.score) ?? []).filter((x) => teamEnts.has(x.ent)))) {
    const ti = teamIndexOfEnt.get(r.ent);
    if (ti !== undefined && r.t >= actionFrom) treeWinner = ti;
  }
  if (headerWinner !== undefined && treeWinner !== undefined && headerWinner !== treeWinner)
    warn(`round winner: header says team ${headerWinner}, team score rise says team ${treeWinner}`);
  const winnerTeam = headerWinner ?? treeWinner;
  // reason: bomb outcome, else the action clock running out, else elimination (the last enemy may be
  // downed rather than killed, so a full kill count is not required)
  let reason: RoundEndEvent['reason'] | undefined;
  if (defuseComplete) reason = 'defuse';
  else if (detonateAt !== undefined) reason = 'detonate';
  else if (winnerTeam !== undefined && roundEnd !== undefined) {
    const timeUp =
      plantAt === undefined && clock.actionStart !== undefined
        ? naturalZero(clock.series, clock.actionStart + 1, roundEnd + 0.5)
        : undefined;
    reason = timeUp !== undefined ? 'time' : 'elimination';
  }

  // ── phases ──
  const phases: Partial<RoundPhases> = {};
  if (clock.prepStart !== undefined) phases.prepStart = clock.prepStart;
  if (clock.actionStart !== undefined) phases.actionStart = clock.actionStart;
  if (plantAt !== undefined) phases.plantAt = plantAt;
  phases.end = roundEnd ?? opts.duration;
  const phaseEvents: PhaseEvent[] = [];
  if (clock.prepStart !== undefined) phaseEvents.push({ kind: 'phase', t: clock.prepStart, phase: 'prep' });
  if (clock.actionStart !== undefined)
    phaseEvents.push({ kind: 'phase', t: clock.actionStart, phase: 'action' });
  if (plantAt !== undefined) phaseEvents.push({ kind: 'phase', t: plantAt, phase: 'postPlant' });
  if (roundEnd !== undefined) {
    phaseEvents.push({ kind: 'phase', t: roundEnd, phase: 'end' });
    const re: RoundEndEvent = { kind: 'roundEnd', t: roundEnd };
    if (winnerTeam !== undefined) re.winnerTeam = winnerTeam;
    if (reason) re.reason = reason;
    events.push(re);
  }
  events.push(...phaseEvents);
  events.sort((a, b) => a.t - b.t);

  // player entities only (the contract's meaning); their child entities stay internal to this decoder
  const playerEntityToPlayer: Record<string, number> = {};
  for (const ent of pr.playerEnts) {
    const i = pr.entIndex.get(ent);
    if (i !== undefined) playerEntityToPlayer[ent] = i;
  }

  const result: MatchEventsResult = {
    events,
    phases,
    startOperators,
    playerEntityToPlayer,
  };
  const ct = buildClock(clock, plantAt);
  if (ct) result.clock = ct;
  if (site) result.site = site;
  if (attackerTeam !== undefined) result.attackerTeam = attackerTeam;
  if (scoreboard) result.scoreboard = scoreboard;
  return result;
}
