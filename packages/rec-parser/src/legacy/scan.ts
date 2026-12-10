/**
 * Marker scanner for replays before Y11S3 (unit 79): finds r6-dissect's byte markers in the decompressed
 * body and runs its readers in file order (docs/research/rec-legacy.md §3).
 *
 * Ported with changes from r6-dissect (https://github.com/redraskal/r6-dissect, commit e6c2ca8, MIT
 * © 2022 Benjamin Ryan): `dissect/reader.go` (NewReader listeners, Read, Seek, Skip, String, Uint32, Uint64),
 * `dissect/player.go` (readPlayer, readAtkOpSwap), `dissect/feedback.go` (readMatchFeedback),
 * `dissect/defuse.go` (readDefuserTimer), `dissect/time.go` (readTime, readY7Time, roundEnd),
 * `dissect/site.go` (readSpawn), `dissect/scoreboard.go` and `dissect/header.go` (deriveTeamRoles); and
 * from its fork nicktstewart/r6-dissect (commit c65ca82, MIT © 2022 Benjamin Ryan, © 2026 Nick Stewart):
 * `dissect/deaths.go` (parseFeedRow, readY11S2FeedRow), `dissect/player.go` (Y11S2_1 id marker,
 * optional uiID / profile id, playerIDAfter) and `dissect/defuse.go` (Y10S4+ defuser actor fallback).
 * Differences: markers are found with an exact search (r6-dissect's matcher can miss overlapping starts and
 * matches across worker blocks); a reader that runs out of data is skipped instead of ending the read; the
 * defuser timer's 0.00 packet completes an attempt without starting another; a body record with a name no
 * header player has fills the one empty header playername (Y11S3 rounds show such players).
 */
import { resolveOperator } from '@r6/game-data';
import { BufferCtor, eq, findAll } from './bytes';
import { CODES } from './eras';
import { ownerOf, playerRecordRefs, readLinks, TREE, type TreeLink } from './tree';

export { findAll };

export const MARKERS = {
  player: [0x22, 0x07, 0x94, 0x9b, 0xdc],
  opSwap: [0x22, 0xa9, 0x26, 0x0b, 0xe4],
  spawn: [0xaf, 0x98, 0x99, 0xca],
  time: [0x1f, 0x07, 0xef, 0xc9],
  timeY7: [0x1e, 0xf1, 0x11, 0xab],
  feedback: [0x59, 0x34, 0xe5, 0x8b, 0x04],
  defuser: [0x22, 0xa9, 0xc8, 0x58, 0xd9],
  score: [0xec, 0xda, 0x4f, 0x80],
  assists: [0x4d, 0x73, 0x7f, 0x9e],
  kills: [0x1c, 0xd2, 0xb1, 0x9d],
} as const;
export type MarkerName = keyof typeof MARKERS;

const KILL_INDICATOR = [0x22, 0xd9, 0x13, 0x3c, 0xba];
const ACTIVITY2 = [0x00, 0x00, 0x00, 0x22, 0xe3, 0x09, 0x00, 0x79];
const CURRENT_SITE = [0xfc, 0xc6, 0xa8, 0x60, 0x01];
const PLAYER_ID_FIELD = [0xee, 0xd4, 0x45, 0xc8, 0x08];
const PROFILE_ID = [0x8a, 0x50, 0x9b, 0xd0];
const UI_ID = [0x38, 0xdf, 0xee, 0x88];
const ROLE_MARKER_Y7S4 = [0x40, 0xf2, 0x15, 0x04];

/** Recruit's operator id (r6-dissect header.go). */
export const RECRUIT_ID = '359656345734';

// Y11S2+ kill feed row properties (fork deaths.go)
const FEED_KILLER = 0xba3c13d9;
const FEED_KILLER_TEAM = 0x70de98c1;
const FEED_VICTIM = 0x700f19ac;
const FEED_VICTIM_TEAM = 0x507b2e78;
const FEED_HEADSHOT = 0x4ea45bc3;
const FEED_WEAPON = 0x65dd6cf8;

/** Reading ran past the data (r6-dissect io.EOF). */
class Eof extends Error {
  constructor() {
    super('end of data');
  }
}

export interface LPlayer {
  id: string;
  profileId: string;
  username: string;
  teamIndex: number;
  /** Operator id (decimal) at round end; '0' when unknown. */
  op: string;
  /** Operator id first read from the body (round start), if any. */
  startOp?: string;
  alliance: number;
  heroName?: string;
  roleImage?: string;
  roleName?: string;
  rolePortrait?: string;
  spawn?: string;
  /** 4-byte dissect id at the end of the player record (hex). */
  dissectId?: string;
  uiId?: string;
  fromHeader: boolean;
  /** Display name the header reader gives this player (headerFromKV). */
  headerName?: string;
  /** Player entity in the property tree (hex of 8 bytes), from the record's defuser link (unit 142). */
  entity?: string;
  /** Team entity the record references (`0x50161C95`, unit 142). */
  teamEntity?: string;
}

export type UpdateType =
  | 'kill'
  | 'death'
  | 'plantStart'
  | 'plantComplete'
  | 'disableStart'
  | 'disableComplete'
  | 'locateObjective'
  | 'operatorSwap'
  | 'battleye'
  | 'playerLeave'
  | 'other';

export interface Update {
  type: UpdateType;
  /** Player index (into ScanResult.players at the time it was read; names are kept for re-indexing). */
  username?: string;
  target?: string;
  headshot?: boolean;
  weapon?: string;
  teamKill?: boolean;
  message?: string;
  op?: string;
  fromOp?: string;
  /** Body offset of the marker (gives the tick). */
  at: number;
  /** Round clock seconds when it was read. */
  clock: number;
}

export interface ClockSample {
  at: number;
  remaining: number;
}

export interface ScoreRow {
  dissectId: string;
  score?: number;
  kills?: number;
  assists?: number;
}

export interface ScanOptions {
  code: number;
  recordingProfileId: string;
  /** Header players in header order. */
  players: LPlayer[];
}

export interface ScanResult {
  players: LPlayer[];
  updates: Update[];
  clock: ClockSample[];
  site?: string;
  /** Team roles from deriveTeamRoles (r6-dissect), if decided. */
  attackerTeam?: 0 | 1;
  scoreboard: Map<string, ScoreRow>;
  /** Marker hits per name. */
  hits: Record<string, number>;
  /** Reader failures per marker (ran out of data, failed checks). */
  failures: Record<string, number>;
  /** True when deriveTeamRoles ran (10 player records). */
  rolesDerived: boolean;
}

const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const utf8 = new TextDecoder('utf-8');

/** Operator side by id ('attacker' | 'defender'), undefined for Recruit / unknown. */
export function sideOfOp(op: string | undefined): 'attacker' | 'defender' | undefined {
  if (!op || op === '0' || op === RECRUIT_ID) return undefined;
  return resolveOperator({ id: op }).side;
}

export class LegacyScanner {
  private off = 0;
  /** Where the current reader started (just after its marker): inside the entry that holds the record. */
  private start = 0;
  private time = 0;
  private planted = false;
  private lastDefuser = -1;
  /** A defuser timer attempt (non-zero timer packets) is running. */
  private attempt = false;
  /** Y11S2 feed rows read as a death with no killer, by row entity (a re-send may add the killer). */
  private readonly feedDeaths = new Map<string, Update>();
  private playersRead = 0;
  private rolesDerived = false;
  private site = '';
  private attackerTeam?: 0 | 1;
  private readonly feedRows = new Set<string>();
  readonly players: LPlayer[];
  readonly updates: Update[] = [];
  readonly clock: ClockSample[] = [];
  readonly scoreboard = new Map<string, ScoreRow>();
  readonly hits: Record<string, number> = {};
  readonly failures: Record<string, number> = {};
  private readonly dv: DataView;
  /** The one header player with an empty playername, if exactly one (its feed rows have empty names). */
  private readonly anonymous?: LPlayer;
  /** Player → defuser entity links (read on the first defuser packet that needs them). */
  private defuserLinks?: TreeLink[];

  constructor(
    private readonly b: Uint8Array,
    private readonly opts: ScanOptions,
  ) {
    this.players = opts.players.map((p) => ({ ...p }));
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const unnamed = this.players.filter((p) => p.fromHeader && p.username === '');
    if (unnamed.length === 1) this.anonymous = unnamed[0];
  }

  private get code() {
    return this.opts.code;
  }

  // ── r6-dissect Reader primitives ──
  private skip(n: number) {
    this.off += n;
    if (this.off >= this.b.length) throw new Eof();
  }
  private bytes(n: number): Uint8Array {
    this.skip(n);
    return this.b.subarray(this.off - n, this.off);
  }
  private int(): number {
    return this.bytes(1)[0];
  }
  private str(): string {
    const n = this.int();
    return utf8.decode(this.bytes(n));
  }
  /** `[u8 size][u32]` (the size byte is skipped). */
  private u32(): number {
    this.skip(1);
    this.bytes(4);
    return this.dv.getUint32(this.off - 4, true);
  }
  /** `[u8 size][u64]` as a decimal string. */
  private u64(): string {
    this.skip(1);
    this.bytes(8);
    return this.dv.getBigUint64(this.off - 8, true).toString();
  }
  private seek(pat: readonly number[]) {
    const hits = this.indexFrom(pat, this.off);
    if (hits < 0) {
      this.off = this.b.length;
      throw new Eof();
    }
    this.off = hits + pat.length;
  }
  private seekFirst(pats: readonly (readonly number[])[]) {
    let best = -1;
    let len = 0;
    for (const p of pats) {
      const i = this.indexFrom(p, this.off);
      if (i >= 0 && (best < 0 || i < best)) {
        best = i;
        len = p.length;
      }
    }
    if (best < 0) {
      this.off = this.b.length;
      throw new Eof();
    }
    this.off = best + len;
  }
  private indexFrom(pat: readonly number[], from: number): number {
    if (BufferCtor) {
      const buf = BufferCtor.from(this.b.buffer, this.b.byteOffset, this.b.byteLength);
      return buf.indexOf(Uint8Array.from(pat), from);
    }
    for (let i = this.b.indexOf(pat[0], from); i >= 0; i = this.b.indexOf(pat[0], i + 1))
      if (eq(this.b, i, pat)) return i;
    return -1;
  }

  private indexByDissectId(id: string): number {
    return this.players.findIndex((p) => p.dissectId === id);
  }
  indexByName(name: string | undefined): number {
    return name === undefined ? -1 : this.players.findIndex((p) => p.username === name);
  }
  private push(u: Omit<Update, 'at' | 'clock'>, at = this.start) {
    this.updates.push({ ...u, at, clock: this.time });
  }

  // ── the read loop (reader.go Read) ──
  run(): ScanResult {
    const code = this.code;
    const listeners: [MarkerName, () => void][] = [
      ['player', () => this.readPlayer()],
      ['opSwap', () => this.readAtkOpSwap()],
      ['spawn', () => this.readSpawn()],
      code >= CODES.Y8S1 ? ['time', () => this.readTime()] : ['timeY7', () => this.readY7Time()],
      ['feedback', () => (code >= CODES.Y11S2 ? this.readFeedRow() : this.readMatchFeedback())],
      ['defuser', () => this.readDefuserTimer()],
      ['score', () => this.readScoreboard('score')],
      ['assists', () => this.readScoreboard('assists')],
      ['kills', () => this.readScoreboard('kills')],
    ];
    const matches: [number, number][] = [];
    listeners.forEach(([name], li) => {
      const hits = findAll(this.b, MARKERS[name]);
      this.hits[name] = hits.length;
      for (const h of hits) matches.push([h + MARKERS[name].length, li]);
    });
    matches.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [at, li] of matches) {
      this.off = at;
      this.start = at;
      const [name, fn] = listeners[li];
      try {
        fn();
      } catch (e) {
        this.failures[name] = (this.failures[name] ?? 0) + 1;
        if (!(e instanceof Eof) && !(e instanceof RangeError)) throw e;
      }
    }
    if (!this.rolesDerived) this.deriveTeamRoles();
    return {
      players: this.players,
      updates: this.updates,
      clock: this.clock,
      site: this.site || undefined,
      attackerTeam: this.attackerTeam,
      scoreboard: this.scoreboard,
      hits: this.hits,
      failures: this.failures,
      rolesDerived: this.rolesDerived,
    };
  }

  // ── player.go ──
  private readPlayer() {
    const code = this.code;
    let idMarkers: number[][] = [[0x33, 0xd8, 0x3d, 0x4f, 0x23]];
    if (code <= CODES.Y7S2) idMarkers = [[0xe6, 0xf9, 0x7d, 0x86]];
    else if (code >= CODES.Y11S2_1) idMarkers.push([0x8c, 0x61, 0x1a, 0x75, 0x23]);
    this.playersRead++;
    try {
      this.readPlayerRecord(idMarkers);
    } finally {
      if (this.playersRead === 10) this.deriveTeamRoles();
    }
  }

  private readPlayerRecord(idMarkers: number[][]) {
    const code = this.code;
    const refs = playerRecordRefs(this.b, this.start - MARKERS.player.length);
    const username = this.str();
    if (code >= CODES.Y7S4) {
      this.seek(ROLE_MARKER_Y7S4);
      this.skip(8);
      // 0x40 F2 15 04 is sometimes sent twice; 0x9D marks the repeat
      if (this.bytes(1)[0] === 0x9d) return;
    } else this.seek(MARKERS.opSwap);
    const op = this.u64();
    if (op === '0') return; // empty slot
    if (this.bytes(1)[0] !== 0x22) return; // not a player record
    this.seekFirst(idMarkers);
    const dissectId = hexOf(this.bytes(4));
    this.seek(MARKERS.spawn);
    let spawn = this.str();
    if (spawn === '') {
      this.skip(10);
      if (this.bytes(1)[0] !== 0x1b) return;
    }
    const teamIndex = this.playersRead > 5 ? 1 : 0;
    let uiId: string | undefined;
    if (code >= CODES.Y9S3) {
      const saved = this.off;
      try {
        this.seek(UI_ID);
        this.skip(13);
        uiId = this.u64();
      } catch (e) {
        if (!(e instanceof Eof)) throw e;
        this.off = saved;
      }
    }
    let profileId = '';
    let id = '0';
    if (this.opts.recordingProfileId) {
      const saved = this.off;
      try {
        this.seek(PROFILE_ID);
        profileId = this.str();
        const start = this.off;
        if (start + 14 > this.b.length || this.b[start + 5] !== 4 || code < CODES.Y11S2) {
          this.skip(5); // 22 ee d4 45 c8
          id = this.u64();
        } else id = this.playerIdAfter(start);
      } catch (e) {
        if (!(e instanceof Eof)) throw e;
        this.off = saved;
      }
    }
    if (op !== RECRUIT_ID && sideOfOp(op) === 'defender' && this.site) spawn = this.site;
    let found = this.players.findIndex(
      (x) =>
        x.username === username ||
        (code < CODES.Y8S2 && x.id === id && id !== '0') ||
        (code >= CODES.Y8S2 && x.dissectId !== undefined && x.dissectId === dissectId) ||
        (code <= CODES.Y7S2 && username.startsWith(x.username) && x.username !== ''),
    );
    // a record with a name no header player has belongs to the one header player whose playername is empty,
    // when its operator agrees (same id or same side); the record gives the name the header left out
    const anon = this.anonymous;
    if (
      found < 0 &&
      username &&
      anon &&
      anon.username === '' &&
      (anon.op === '0' || anon.op === op || sideOfOp(anon.op) === sideOfOp(op))
    )
      found = this.players.indexOf(anon);
    if (found >= 0) {
      const x = this.players[found];
      x.profileId = profileId || x.profileId;
      x.username = username;
      if (op !== '0') {
        x.startOp ??= op;
        // Y11S2+ headers name the operator the player ended with; the record keeps the one from before a
        // prep-phase swap, so the header wins (fork player.go)
        if (!(code >= CODES.Y11S2 && x.fromHeader && (x.op !== '0' || x.roleName))) x.op = op;
      }
      x.spawn = spawn;
      x.dissectId = dissectId;
      x.uiId = uiId;
      if (refs.entity) x.entity = refs.entity;
      if (refs.teamEntity) x.teamEntity = refs.teamEntity;
    } else if (username) {
      this.players.push({
        id,
        profileId,
        username,
        teamIndex,
        op,
        startOp: op,
        alliance: 0,
        spawn,
        dissectId,
        uiId,
        fromHeader: false,
        ...refs,
      });
    }
  }

  /** fork player.go playerIDAfter: `[EE D4 45 C8][08][u64]` within 4 KiB, before the next profile marker. */
  private playerIdAfter(start: number): string {
    const end = Math.min(this.b.length, start + 4096);
    let win = this.b.subarray(start, end);
    const next = findAll(win, PROFILE_ID)[0];
    if (next !== undefined) win = win.subarray(0, next);
    const k = findAll(win, PLAYER_ID_FIELD)[0];
    if (k === undefined || k + 13 > win.length) return '0';
    return new DataView(win.buffer, win.byteOffset).getBigUint64(k + 5, true).toString();
  }

  /** header.go deriveTeamRoles: drop players without an operator, then roles from the first known side. */
  private deriveTeamRoles() {
    this.rolesDerived = true;
    if (this.code < CODES.Y11S2) {
      for (let i = this.players.length - 1; i >= 0; i--)
        if (this.players[i].op === '0') this.players.splice(i, 1);
    }
    for (const p of this.players) {
      const side = p.op === RECRUIT_ID ? undefined : sideOfOp(p.op);
      if (!side) continue;
      const t = p.teamIndex === 1 ? 1 : 0;
      this.attackerTeam = side === 'attacker' ? t : t === 0 ? 1 : 0;
      break;
    }
  }

  private readAtkOpSwap() {
    const op = this.u64();
    if (this.code < CODES.Y9S3) {
      this.skip(5);
      const i = this.indexByDissectId(hexOf(this.bytes(4)));
      if (i < 0) return;
      const p = this.players[i];
      this.push({ type: 'operatorSwap', username: p.username, op, fromOp: p.op });
      p.op = op;
      return;
    }
    // after the Y9S3 caster view overhaul
    this.skip(402);
    const uiId = this.u64();
    const p = this.players.find((x) => x.uiId === uiId);
    if (!p) return;
    this.push({ type: 'operatorSwap', username: p.username, op, fromOp: p.op });
    p.op = op;
  }

  // ── site.go ──
  private readSpawn() {
    const location = this.str();
    this.skip(150);
    const pattern = this.bytes(5);
    if (!location.includes('<br/>')) return;
    if (this.site === '' || eq(pattern, 0, CURRENT_SITE)) {
      const formatted = location.replace('<br/>', ', ');
      const defTeam = this.attackerTeam === undefined ? undefined : this.attackerTeam === 0 ? 1 : 0;
      for (const p of this.players)
        if (p.teamIndex === defTeam || (p.op !== RECRUIT_ID && sideOfOp(p.op) === 'defender'))
          p.spawn = formatted;
      this.site = formatted;
    }
  }

  // ── time.go ──
  private readTime() {
    this.time = this.u32();
    this.clock.push({ at: this.start, remaining: this.time });
  }
  private readY7Time() {
    const s = this.str();
    const parts = s.split(':');
    let v: number;
    if (parts.length === 1) v = Number.parseFloat(parts[0]);
    else v = Number.parseInt(parts[0], 10) * 60 + Number.parseInt(parts[1], 10);
    if (!Number.isFinite(v)) return;
    this.time = v;
    this.clock.push({ at: this.start, remaining: v });
  }

  // ── feedback.go ──
  private readMatchFeedback() {
    const code = this.code;
    const markerAt = this.off - MARKERS.feedback.length;
    if (code >= CODES.Y9S1Update3) this.skip(38);
    else if (code >= CODES.Y9S1) {
      this.skip(9);
      if (this.int() !== 4) {
        this.failures.feedbackCheck = (this.failures.feedbackCheck ?? 0) + 1;
        return;
      }
      this.skip(24);
    } else {
      this.skip(1);
      this.seek(ACTIVITY2);
    }
    const size = this.int();
    if (size === 0) {
      if (!eq(this.bytes(5), 0, KILL_INDICATOR)) {
        // not a kill row in the fixed layout: try the property list (Y9S1U3+ rows are 0x22 TLVs)
        if (code >= CODES.Y9S1Update3) this.readFeedRow(markerAt);
        return;
      }
      const username = this.str();
      this.skip(15);
      const target = this.str();
      if (!username) {
        if (target) this.push({ type: 'death', username: target }, markerAt);
        return;
      }
      this.skip(56);
      const headshot = this.int() === 1;
      if (this.updates.some((u) => u.type === 'kill' && u.username === username && u.target === target))
        return;
      this.push({ type: 'kill', username, target, headshot }, markerAt);
      return;
    }
    if (code >= CODES.Y9S1) return; // Y9S1 removed or changed the text messages
    const msg = utf8.decode(this.bytes(size));
    let type: UpdateType = 'other';
    if (msg.includes('bombs') || msg.includes('objective')) type = 'locateObjective';
    if (msg.includes('BattlEye')) type = 'battleye';
    if (msg.includes('left')) type = 'playerLeave';
    const username = type === 'other' ? undefined : msg.split(' ')[0];
    this.push({ type, username, message: msg }, markerAt);
  }

  /**
   * fork deaths.go readY11S2FeedRow / parseFeedRow: `0x23 [u64 row]` + marker + `[u32]`, then
   * `0x22 [u32 hash][u8 n][n]` values and `0x26 [u32 hash][u32 index][u8 n][n]` list elements until any
   * other byte. A row is re-sent when it changes; the first appearance with a victim is the kill.
   */
  private readFeedRow(markerAt = this.off - MARKERS.feedback.length) {
    const b = this.b;
    const strings = new Map<number, string>();
    const values = new Map<number, bigint>();
    const entity =
      markerAt >= 9 && b[markerAt - 9] === 0x23
        ? this.dv.getBigUint64(markerAt - 8, true).toString()
        : undefined;
    let o = markerAt + MARKERS.feedback.length + 4;
    while (o + 6 <= b.length) {
      if (b[o] === 0x22) {
        const hash = this.dv.getUint32(o + 1, true);
        const n = b[o + 5];
        o += 6;
        if (o + n > b.length) break;
        if (hash === FEED_KILLER || hash === FEED_VICTIM)
          strings.set(hash, utf8.decode(b.subarray(o, o + n)));
        else if (n === 1) values.set(hash, BigInt(b[o]));
        else if (n === 4) values.set(hash, BigInt(this.dv.getUint32(o, true)));
        else if (n === 8) values.set(hash, this.dv.getBigUint64(o, true));
        o += n;
      } else if (b[o] === 0x26) {
        if (o + 10 > b.length) break;
        o += 10 + b[o + 9];
      } else break;
    }
    const kt = values.get(FEED_KILLER_TEAM);
    const vt = values.get(FEED_VICTIM_TEAM);
    // a player with an empty header playername has empty names in the feed too; their side of the row
    // still has a team (0 = no one), so the row is theirs (fork deaths.go hasUnnamedPlayer). When a body
    // record gave that player a name, the empty name is replaced by it.
    const unnamed = this.anonymous !== undefined || this.players.some((p) => p.username === '');
    const victimSet = (strings.get(FEED_VICTIM) ?? '') !== '' || (unnamed && vt !== undefined && vt !== 0n);
    const killerSet = (strings.get(FEED_KILLER) ?? '') !== '' || (unnamed && kt !== undefined && kt !== 0n);
    const anonName = this.anonymous?.username ?? '';
    const victim = strings.get(FEED_VICTIM) || (victimSet ? anonName : '');
    const killer = strings.get(FEED_KILLER) || (killerSet ? anonName : '');
    if (!victimSet) return;
    if (entity !== undefined && this.feedRows.has(entity)) return;
    const weapon = values.get(FEED_WEAPON);
    const kill = {
      type: 'kill' as const,
      username: killer,
      target: victim,
      headshot: values.get(FEED_HEADSHOT) === 1n,
      weapon: weapon ? weapon.toString() : undefined,
      teamKill: kt !== undefined && kt !== 0n && kt === vt,
    };
    const earlier = entity === undefined ? undefined : this.feedDeaths.get(entity);
    if (earlier) {
      // the row was first sent without its killer: the re-send that names one makes it the kill
      if (killerSet && earlier.username === victim) {
        Object.assign(earlier, kill);
        this.feedDeaths.delete(entity as string);
        this.feedRows.add(entity as string);
      }
      return;
    }
    const already = (name: string) =>
      this.updates.some(
        (u) => (u.type === 'kill' && u.target === name) || (u.type === 'death' && u.username === name),
      );
    if (already(victim)) return;
    if (!killerSet) {
      this.push({ type: 'death', username: victim }, markerAt);
      if (entity !== undefined) this.feedDeaths.set(entity, this.updates[this.updates.length - 1]);
      return;
    }
    if (entity !== undefined) this.feedRows.add(entity);
    this.push(kill, markerAt);
  }

  // ── defuse.go ──
  private readDefuserTimer() {
    const at = this.off;
    const timer = this.str();
    // Y9S3 (measured, unit 142): every player's defuser entity is created with an empty timer at round and
    // phase start, which is no attempt; and the carrier id is no longer 34 bytes on: the timer is a property
    // of the carrier's defuser entity, so the defuser link names the carrier (the old slot is a fallback)
    const tree = this.code >= CODES.Y9S3 && this.code < CODES.Y10S4;
    if (tree && timer === '') return;
    let i = -1;
    if (this.code < CODES.Y10S4) {
      if (tree) i = this.carrierOf(at);
      if (i < 0) {
        this.skip(34);
        i = this.indexByDissectId(hexOf(this.bytes(4)));
      }
    } else i = this.soleAliveOf(this.planted ? 'defender' : 'attacker');
    if (!timer.startsWith('0.00')) {
      this.attempt = true;
      if (i >= 0) {
        this.push(
          { type: this.planted ? 'disableStart' : 'plantStart', username: this.players[i].username },
          at,
        );
        this.lastDefuser = i;
      }
      return;
    }
    // the 0.00 packet ends the attempt the earlier packets started; a 0.00 with no attempt open (a repeat)
    // completes nothing
    if (!this.attempt) {
      this.failures.defuserRepeat = (this.failures.defuserRepeat ?? 0) + 1;
      return;
    }
    if (i >= 0) this.lastDefuser = i;
    const type: UpdateType = this.planted ? 'disableComplete' : 'plantComplete';
    this.planted = true;
    this.attempt = false;
    this.push({ type, username: this.players[this.lastDefuser]?.username }, at);
    this.lastDefuser = -1;
  }

  /**
   * Player whose defuser entity owns the timer read at `at` (just after the marker): the latest
   * `player -0xCA8DC027-> defuser` link before it (unit 142). -1 when the chain or the link is missing.
   */
  private carrierOf(at: number): number {
    const owner = ownerOf(this.b, at - 4);
    if (!owner) return -1;
    this.defuserLinks ??= readLinks(this.b, TREE.defuserLink);
    let parent: string | undefined;
    for (const l of this.defuserLinks) {
      if (l.at > at) break;
      if (l.child === owner) parent = l.parent;
    }
    return parent === undefined ? -1 : this.players.findIndex((p) => p.entity === parent);
  }

  /** fork defuse.go playerIndexForDefuserRole: the only living player of the side's team, else -1. */
  private soleAliveOf(side: 'attacker' | 'defender'): number {
    if (this.attackerTeam === undefined) return -1;
    const team = side === 'attacker' ? this.attackerTeam : this.attackerTeam === 0 ? 1 : 0;
    const dead = new Set<string>();
    for (const u of this.updates) {
      if (u.type === 'kill' && u.target) dead.add(u.target);
      if (u.type === 'death' && u.username) dead.add(u.username);
    }
    const alive = this.players
      .map((p, i) => [p, i] as const)
      .filter(([p]) => p.teamIndex === team && p.username && !dead.has(p.username));
    return alive.length === 1 ? alive[0][1] : -1;
  }

  // ── scoreboard.go ──
  private readScoreboard(kind: 'score' | 'assists' | 'kills') {
    const value = this.u32();
    if (value === 0 && kind !== 'kills') return;
    this.skip(kind === 'score' ? 13 : 30);
    const id = hexOf(this.bytes(4));
    if (this.indexByDissectId(id) < 0) return;
    const row = this.scoreboard.get(id) ?? { dissectId: id };
    row[kind] = value;
    this.scoreboard.set(id, row);
  }
}
