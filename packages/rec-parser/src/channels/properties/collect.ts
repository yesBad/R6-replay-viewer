/**
 * One pass over the property-tree static snapshot + records that collects the raw facts the match
 * events need. Entities are kept as ids here; `resolve.ts` maps them to header player indices.
 * Every value is keyed on its PROPERTY hash; class hashes are recorded only as hints.
 */
import { TOK } from '../../core/propertyTree';
import { CLASS, PROP } from './hashes';
import { looksLikeText, valId, valInt, valNum, valText, walkRecord } from './walk';

export interface PropRecord {
  /** Seconds from recording start. */
  t: number;
  data: Uint8Array;
}

/** A value of one property on one entity. `initial` = from the static snapshot. */
export interface EntValue<V> {
  t: number;
  ent: string;
  v: V;
  initial: boolean;
}

export interface TimedValue<V> {
  t: number;
  v: V;
}

/** State of one kill-feed entry entity after a record touched it. */
export interface FeedSnapshot {
  t: number;
  ent: string;
  type?: number;
  /** `feedKind`: 1 = kill entry. */
  kind?: number;
  killer?: string;
  victim?: string;
  headshot?: boolean;
  weapon?: string;
  /** Literal text (array element 0 of `feedText`). */
  text?: string;
  /** Localisation id of `feedText` (decimal u64; '18446744073709551615' = literal text). */
  textId?: string;
  /** Arguments of a localised message: argument hash → value text. */
  args?: Record<number, string>;
  /** Argument hash per array index (pairs `[2k]` hash, `[2k+1]` value). */
  argHashes?: Record<number, number>;
  initial: boolean;
}

/** State of one defuser interaction entity after a record touched it. */
export interface DefuserSnapshot {
  t: number;
  ent: string;
  /** Latest state (carried over from earlier records). */
  state?: number;
  /** Countdown written in THIS record only (a stale timer would leak into the next action). */
  timer?: number;
  carried?: boolean;
  initial: boolean;
}

export interface LinkFact {
  t: number;
  parent: string;
  hash: number;
  child: string;
  cls: number;
}

export interface PropFacts {
  /** entity → header playerid. */
  playerId: Map<string, string>;
  profileId: Map<string, string>;
  name: Map<string, string>;
  /** entity → team entity (from the player's `teamRef`). */
  teamRef: Map<string, string>;
  /** team entity → its player entities (latest array). */
  teamPlayers: Map<string, string[]>;
  /** child → parent player entity of every link / decl whose parent is not 0 (resolved later). */
  links: LinkFact[];
  /** decl children keyed by the declaring (current) entity. */
  decls: { parent: string; child: string; cls: number }[];
  /** entity → class hash (hash2 of the creating token). */
  classOf: Map<string, number>;
  operator: EntValue<string>[];
  /** kills / deaths / assists / score values on any entity (stats or team). */
  counters: Map<number, EntValue<number>[]>;
  clockSeconds: TimedValue<number>[];
  clockMs: TimedValue<number>[];
  roundState: TimedValue<number>[];
  feed: FeedSnapshot[];
  defuser: DefuserSnapshot[];
  /** location strings (spawns and sites) per entity. */
  locations: EntValue<string>[];
  /** `siteActive` flags of site entities. */
  siteActive: EntValue<number>[];
  stats: { records: number; tokens: number; badRecords: number; issues: string[] };
}

const COUNTERS = new Set<number>([PROP.kills, PROP.deaths, PROP.assists, PROP.score]);
const FEED_FIELDS = new Set<number>([
  PROP.feedType,
  PROP.feedText,
  PROP.feedKiller,
  PROP.feedVictim,
  PROP.feedKind,
  PROP.feedHeadshot,
  PROP.feedWeapon,
]);
const DEFUSER_FIELDS = new Set<number>([PROP.defuserState, PROP.defuserTimer, PROP.defuserCarried]);

/** Value of `key`, created with `make` when missing. */
function getOr<K, V>(m: Map<K, V>, key: K, make: () => NoInfer<V>): V {
  let v = m.get(key);
  if (v === undefined) {
    v = make();
    m.set(key, v);
  }
  return v;
}

export function emptyFacts(): PropFacts {
  return {
    playerId: new Map(),
    profileId: new Map(),
    name: new Map(),
    teamRef: new Map(),
    teamPlayers: new Map(),
    links: [],
    decls: [],
    classOf: new Map(),
    operator: [],
    counters: new Map(),
    clockSeconds: [],
    clockMs: [],
    roundState: [],
    feed: [],
    defuser: [],
    locations: [],
    siteActive: [],
    stats: { records: 0, tokens: 0, badRecords: 0, issues: [] },
  };
}

/** Collect facts from the static snapshot (if any) and the records (time-ordered). */
export function collectFacts(staticData: Uint8Array | undefined, records: PropRecord[]): PropFacts {
  const f = emptyFacts();
  // feed entities are recognised by their type token or their class; fields of other entities with the
  // same hashes (e.g. the HUD entity also uses `feedKiller`) are ignored.
  const feedEnts = new Set<string>();
  const isFeed = (ent: string) => feedEnts.has(ent) || f.classOf.get(ent) === CLASS.feedEntry;
  const feedState = new Map<string, FeedSnapshot>();
  const defuserState = new Map<string, DefuserSnapshot>();
  const teamArr = new Map<string, string[]>();

  const handle = (data: Uint8Array, t: number, initial: boolean) => {
    f.stats.records++;
    const w = walkRecord(data);
    if (!w.ok) {
      f.stats.badRecords++;
      if (f.stats.issues.length < 8) f.stats.issues.push(`t=${t.toFixed(2)}: ${w.issues.join('; ')}`);
    }
    f.stats.tokens += w.entries.length;
    const touchedFeed = new Set<string>();
    const touchedDefuser = new Set<string>();
    const touchedTeams = new Set<string>();

    for (const { tok, ent } of w.entries) {
      const op = tok.op;
      if (op === TOK.link || op === TOK.decl || op === TOK.arrRef) {
        const child = tok.child ?? '0';
        const cls = tok.hash2 ?? 0;
        if (child !== '0') f.classOf.set(child, cls);
        if (op === TOK.link) f.links.push({ t, parent: ent, hash: tok.hash, child, cls });
        else if (op === TOK.decl) {
          if (ent !== '0' && child !== '0') f.decls.push({ parent: ent, child, cls });
        } else if (tok.hash === PROP.teamPlayers) {
          getOr(teamArr, ent, () => [])[tok.index ?? 0] = child;
          touchedTeams.add(ent);
        }
        continue;
      }
      if (op !== TOK.prop && op !== TOK.entProp && op !== TOK.arr) continue;
      const h = tok.hash;

      if (FEED_FIELDS.has(h)) {
        if (h === PROP.feedType && op !== TOK.arr) {
          feedEnts.add(ent);
          // an entry (re-)sent in a later record starts with its type: begin a fresh snapshot so a
          // recycled entry does not inherit fields; within one record the fields seen so far are kept
          // (partial updates without a type token merge into the current snapshot)
          if (!touchedFeed.has(ent)) feedState.set(ent, { t, ent, initial });
        }
        if (!isFeed(ent)) continue;
        const s = getOr(feedState, ent, () => ({ t, ent, initial }));
        s.t = t;
        s.initial = initial;
        touchedFeed.add(ent);
        if (h === PROP.feedType) s.type = valNum(data, tok);
        else if (h === PROP.feedKiller && op !== TOK.arr) s.killer = valText(data, tok);
        else if (h === PROP.feedVictim && op !== TOK.arr) s.victim = valText(data, tok);
        else if (h === PROP.feedKind) s.kind = valNum(data, tok);
        else if (h === PROP.feedHeadshot) s.headshot = valNum(data, tok) === 1;
        else if (h === PROP.feedWeapon) s.weapon = valId(data, tok);
        else if (h === PROP.feedText && op === TOK.arr && tok.index === 0)
          s.text =
            tok.len !== 1 && tok.len !== 4 && looksLikeText(data, tok) ? valText(data, tok) : undefined;
        else if (h === PROP.feedText && op !== TOK.arr && tok.len === 8) s.textId = valId(data, tok);
        else if (h === PROP.feedText && op === TOK.arr && (tok.index ?? 0) >= 2) {
          const i = tok.index ?? 0;
          // localised message arguments: [2k] u32 argument hash, [2k+1] value
          if (i % 2 === 0) {
            if (tok.len === 4) s.argHashes = { ...s.argHashes, [i]: valNum(data, tok) };
          } else {
            const hash = s.argHashes?.[i - 1];
            if (hash !== undefined) s.args = { ...s.args, [hash]: valText(data, tok) };
          }
        }
        continue;
      }

      if (DEFUSER_FIELDS.has(h)) {
        const s = getOr(defuserState, ent, () => ({ t, ent, initial }));
        s.t = t;
        s.initial = initial;
        if (!touchedDefuser.has(ent)) s.timer = undefined;
        touchedDefuser.add(ent);
        if (h === PROP.defuserState) s.state = valNum(data, tok);
        else if (h === PROP.defuserCarried) s.carried = valNum(data, tok) === 1;
        else {
          const txt = valText(data, tok);
          const n = txt ? Number.parseFloat(txt) : Number.NaN;
          s.timer = Number.isFinite(n) ? n : undefined;
        }
        continue;
      }

      if (COUNTERS.has(h)) {
        getOr(f.counters, h, () => []).push({ t, ent, v: valInt(data, tok), initial });
        continue;
      }

      switch (h) {
        case PROP.playerId:
          if (tok.len === 8) f.playerId.set(ent, valId(data, tok));
          break;
        case PROP.profileId:
          if (tok.len > 8) f.profileId.set(ent, valText(data, tok));
          break;
        case PROP.playerName:
          if (op !== TOK.arr) f.name.set(ent, valText(data, tok));
          break;
        case PROP.operatorId:
          if (tok.len === 8) f.operator.push({ t, ent, v: valId(data, tok), initial });
          break;
        case PROP.teamRef:
          if (tok.len === 8) f.teamRef.set(ent, valId(data, tok));
          break;
        // clock values of the static snapshot are the pre-round state: records only
        case PROP.clockSeconds:
          if (!initial) f.clockSeconds.push({ t, v: valNum(data, tok) });
          break;
        case PROP.clockMs:
          if (!initial) f.clockMs.push({ t, v: valNum(data, tok) });
          break;
        case PROP.roundState:
          if (!initial) f.roundState.push({ t, v: valNum(data, tok) });
          break;
        case PROP.locationName:
          if (op !== TOK.arr && looksLikeText(data, tok))
            f.locations.push({ t, ent, v: valText(data, tok), initial });
          break;
        case PROP.siteActive:
          if (op !== TOK.arr && f.classOf.get(ent) === CLASS.site)
            f.siteActive.push({ t, ent, v: valNum(data, tok), initial });
          break;
      }
    }

    for (const e of touchedFeed) {
      const s = feedState.get(e);
      if (s) f.feed.push({ ...s });
    }
    for (const e of touchedDefuser) {
      const s = defuserState.get(e);
      if (s) f.defuser.push({ ...s });
    }
    for (const e of touchedTeams) {
      const arr = teamArr.get(e);
      // elements accumulate across records (the plain `teamPlayers` token is not a length: it is 1 for
      // a full team). A player who left stays listed, which is harmless: the array only votes for the
      // team entity's index, and that player was on the team.
      if (arr)
        f.teamPlayers.set(
          e,
          arr.filter((x) => x && x !== '0'),
        );
    }
  };

  if (staticData) handle(staticData, 0, true);
  for (const r of records) handle(r.data, r.t, false);
  return f;
}
