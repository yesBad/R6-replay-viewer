/**
 * Legacy scan → RoundData (unit 79). Times come from the container's frame time table through the tick of
 * the channel entry holding each marker; without channel framing they are rebuilt from the round clock.
 * The round winner before Y9S4 (no `startingteamscore` keys) comes from the team score in the body, else the
 * previous round's score, else r6-dissect `dissect/time.go` roundEnd (redraskal/r6-dissect commit e6c2ca8,
 * MIT © 2022 Benjamin Ryan) checked against the header score (unit 142, `outcome.ts`). Assembly (`assembleRound`) then fills
 * phases, the round end and the outcome, so the library and the HUD read a legacy round like any other.
 */
import { findOperator, operatorById, resolveOperator } from '@r6/game-data';
import type {
  ClockTrack,
  DecoderReport,
  GameEvent,
  KillEvent,
  OperatorRef,
  PlayerInfo,
  RoundData,
  RoundPhases,
  TeamIndex,
} from '@r6/shared';
import type { MatchEventsResult } from '../contracts';
import { headerFromKV, winnerOf } from '../core/summary';
import { assembleRound, DEFUSER_S } from '../match/assemble';
import { DECODER_ORDER } from '../match/decoders';
import type { LegacyContainer } from './container';
import { CODES, type LegacyEra } from './eras';
import { constrainWinner, type Scores, scoreWinner, treeScoreboard, treeTeamScores } from './outcome';
import { LegacyScanner, type LPlayer, RECRUIT_ID, type ScanResult, sideOfOp, type Update } from './scan';
import { readTree } from './tree';

const PHASE_JUMP_S = 5;
/** A last defender death this close to the detonation (s) is left to the detonation. */
const DETONATION_MARGIN_S = 2;
/** Repeated defuser-timer packets of one attempt are closer than this (s). */
const ATTEMPT_GAP_S = 2;

export interface BuildOptions {
  file: string;
  matchId?: string;
  roundIndex?: number;
  era: LegacyEra;
  containerMs: number;
  /** Team scores after the match's previous round (unit 142): decides the winner before Y9S4. */
  previousScores?: Scores;
}

const round1 = (x: number) => Math.round(x * 10) / 10;

const VERIFIED: Record<LegacyEra['verified'], string> = {
  golden: 'checked against r6-dissect golden output',
  real: 'checked on real replays against the header scores and the patched r6-dissect',
  layout: 'byte layout only, not checked on a real replay',
};

/** Header players → scanner players (r6-dissect Header.Players). */
function headerPlayers(players: PlayerInfo[], code: number): LPlayer[] {
  return players.map((p) => {
    const op = p.operator;
    // Y11S2+ headers name every operator (rolename); before, ids come only from the body
    const fromName =
      code >= CODES.Y11S2 ? findOperator({ name: op.name, heroName: op.heroName })?.ids[0] : undefined;
    return {
      id: p.playerId,
      profileId: p.profileId,
      username: p.name,
      teamIndex: p.teamIndex,
      op: fromName ?? '0',
      alliance: p.alliance,
      heroName: op.heroName,
      roleImage: op.roleImageUid,
      roleName: op.name,
      rolePortrait: op.rolePortraitUid,
      fromHeader: true,
    };
  });
}

function rawPlayerName(kv: [string, string][], index: number): string | undefined {
  let n = -1;
  for (const [k, v] of kv) {
    if (k === 'playerid') n++;
    if (n === index && k === 'playername') return v;
  }
  return undefined;
}

function operatorOf(p: LPlayer, warn: (m: string) => void): OperatorRef {
  const id = p.op !== '0' ? p.op : undefined;
  const header: OperatorRef = {
    name: p.roleName || undefined,
    heroName: p.heroName,
    roleImageUid: p.roleImage,
    rolePortraitUid: p.rolePortrait,
  };
  const hasHeader = !!(header.name || header.heroName || header.roleImageUid || header.rolePortraitUid);
  if (!id) return hasHeader ? resolveOperator(header) : {};
  const byId = operatorById(id);
  const byHeader = hasHeader ? findOperator(header) : undefined;
  if (!byId) warn(`operator id ${id} unknown to @r6/game-data`);
  if (hasHeader && (!byId || !byHeader || byId.key === byHeader.key))
    return resolveOperator({ ...header, id });
  if (hasHeader && byHeader && byId && byHeader.key !== byId.key)
    warn(
      `player ${p.username}: header operator ${byHeader.key} differs from the body's ${byId.key}; using the body`,
    );
  return resolveOperator({ id });
}

/** Seconds per body offset: the tick of the channel entry holding it, else the round clock. */
function timeMapper(
  c: LegacyContainer,
  scan: ScanResult,
): { at: (off: number) => number | undefined; source: string } {
  const ft = c.frameTimes;
  if (ft && c.entries.size) {
    return {
      at: (off) => {
        const i = c.entries.find(off);
        return i >= 0 ? ft.at(c.entries.ticks[i]) : undefined;
      },
      source: 'frame table',
    };
  }
  // rebuild a timeline from the countdown: each phase runs from its first reading down
  const pts = scan.clock;
  const synth: number[] = [];
  let base = 0;
  let start = pts[0]?.remaining ?? 0;
  for (let i = 0; i < pts.length; i++) {
    const v = pts[i].remaining;
    if (i > 0 && v > pts[i - 1].remaining + PHASE_JUMP_S) {
      base = synth[i - 1];
      start = v;
    }
    synth.push(base + Math.max(0, start - v));
  }
  return {
    at: (off) => {
      let lo = 0;
      let hi = pts.length - 1;
      let hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].at <= off) {
          hit = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return hit >= 0 ? synth[hit] : pts.length ? 0 : undefined;
    },
    source: pts.length ? 'round clock' : 'none',
  };
}

interface ClockInfo {
  track?: ClockTrack;
  prepStart?: number;
  actionStart?: number;
}

function buildClock(samples: { t: number; v: number }[], plantAt: number | undefined): ClockInfo {
  const s = samples.filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
  let k = 0;
  while (k < s.length && s[k].v <= 0) k++;
  if (k >= s.length) return {};
  const out: ClockInfo = {};
  const startsInPrep = s[k].v <= 46;
  if (startsInPrep) out.prepStart = s[k].t;
  else out.actionStart = s[k].t;
  for (let i = k + 1; i < s.length && out.actionStart === undefined; i++)
    if (s[i].v > s[i - 1].v + PHASE_JUMP_S) out.actionStart = s[i].t;
  const t: number[] = [];
  const rem: number[] = [];
  const ph: number[] = [];
  for (let i = k; i < s.length; i++) {
    if (t.length && t[t.length - 1] === s[i].t && rem[rem.length - 1] === s[i].v) continue;
    const phase =
      plantAt !== undefined && s[i].t >= plantAt
        ? 2
        : out.actionStart !== undefined && s[i].t >= out.actionStart
          ? 1
          : 0;
    t.push(s[i].t);
    rem.push(s[i].v);
    ph.push(phase);
  }
  out.track = { t: Float32Array.from(t), remaining: Float32Array.from(rem), phase: Uint8Array.from(ph) };
  return out;
}

/** r6-dissect time.go roundEnd: the winner when the header has no starting scores (before Y9S4). */
export function dissectWinner(
  players: PlayerInfo[],
  events: GameEvent[],
  attackerTeam: TeamIndex | undefined,
): { winner?: TeamIndex; reason: string } {
  const sizes = [0, 0];
  for (const p of players) sizes[p.teamIndex]++;
  const deaths = [0, 0];
  const dead = new Set<number>();
  let planted: { player?: number } | undefined;
  for (const e of events) {
    if ((e.kind === 'kill' || e.kind === 'death') && !dead.has(e.victim)) {
      dead.add(e.victim);
      deaths[players[e.victim].teamIndex]++;
    }
    // an unknown defuser or planter still decides the round: their side is known
    if (e.kind === 'defuse' && e.phase === 'complete') {
      if (e.player !== undefined) return { winner: players[e.player].teamIndex, reason: 'DisabledDefuser' };
      if (attackerTeam !== undefined)
        return { winner: attackerTeam === 0 ? 1 : 0, reason: 'DisabledDefuser' };
    }
    if (e.kind === 'plant' && e.phase === 'complete') planted = { player: e.player };
  }
  if (planted?.player !== undefined)
    return { winner: players[planted.player].teamIndex, reason: 'DefusedBomb' };
  if (planted && attackerTeam !== undefined) return { winner: attackerTeam, reason: 'DefusedBomb' };
  for (const t of [0, 1] as const)
    if (sizes[t] && deaths[t] === sizes[t]) return { winner: t === 0 ? 1 : 0, reason: 'KilledOpponents' };
  if (attackerTeam === undefined) return { reason: 'unknown (no team roles)' };
  return { winner: attackerTeam === 0 ? 1 : 0, reason: 'Time' };
}

export function buildLegacyRound(c: LegacyContainer, opts: BuildOptions): RoundData {
  const t0 = performance.now();
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(`legacy: ${m}`);
  const { header, players: hdrPlayers } = headerFromKV(c.kv);
  const code = opts.era.code;
  // headerFromKV names a missing playername "Player N"; r6-dissect matches on the raw (possibly empty) name
  const hp = headerPlayers(hdrPlayers, code).map((p, i) => ({
    ...p,
    username: rawPlayerName(c.kv, i) ?? '',
    headerName: hdrPlayers[i].name,
  }));

  const scan = new LegacyScanner(c.body, {
    code,
    recordingProfileId: header.recordingProfileId,
    players: hp,
  }).run();
  const tree = readTree(c.body);

  // ── players ──
  const players: PlayerInfo[] = scan.players.map((p, index) => ({
    index,
    playerId: p.id || '0',
    profileId: p.profileId,
    // as headerFromKV: an empty playername stays empty, a missing one is "Player N"
    name: p.username !== '' ? p.username : (p.headerName ?? `Player ${index + 1}`),
    teamIndex: (p.teamIndex === 1 ? 1 : 0) as TeamIndex,
    alliance: p.alliance,
    operator: operatorOf(p, warn),
    isRecordingPlayer: !!header.recordingPlayerId && p.id === header.recordingPlayerId,
  }));
  const byName = new Map<string, number>();
  scan.players.forEach((p, i) => {
    if (p.username && !byName.has(p.username)) byName.set(p.username, i);
  });
  // feed rows name an unnamed player "" (fork deaths.go): only unambiguous with one such player
  const unnamed = scan.players.flatMap((p, i) => (p.username === '' ? [i] : []));
  if (unnamed.length === 1) byName.set('', unnamed[0]);
  const idx = (name: string | undefined) => (name === undefined ? undefined : byName.get(name));

  // ── times ──
  const tm = timeMapper(c, scan);
  const duration =
    c.frameTimes?.duration ||
    Math.max(0, ...scan.clock.map((x) => tm.at(x.at) ?? 0)) ||
    Math.max(0, (header.endTime - header.startTime) / 1000);
  const tOf = (u: Update) => {
    const t = tm.at(u.at);
    return t === undefined ? 0 : Math.min(Math.max(t, 0), duration);
  };

  // ── events ──
  const events: GameEvent[] = [];
  let droppedKills = 0;
  const lastAttempt = new Map<string, { t: number; player?: number }>();
  for (const u of scan.updates) {
    const t = tOf(u);
    switch (u.type) {
      case 'kill': {
        const victim = idx(u.target);
        const killer = idx(u.username);
        if (victim === undefined) {
          droppedKills++;
          break;
        }
        const ev: KillEvent = {
          kind: 'kill',
          t,
          victim,
          headshot: !!u.headshot,
          teamkill:
            u.teamKill ?? (killer !== undefined && players[killer].teamIndex === players[victim].teamIndex),
        };
        if (killer !== undefined) ev.killer = killer;
        else if (u.username) warn(`kill: killer "${u.username}" is not a known player`);
        if (u.weapon) ev.weaponHash = u.weapon;
        events.push(ev);
        break;
      }
      case 'death': {
        // a feed row without a killer: suicide or environment, a kill without a killer as the full parser has it
        const victim = idx(u.username);
        if (victim !== undefined) events.push({ kind: 'kill', t, victim, headshot: false, teamkill: false });
        else droppedKills++;
        break;
      }
      case 'plantStart':
      case 'plantComplete':
      case 'disableStart':
      case 'disableComplete': {
        const kind = u.type.startsWith('plant') ? 'plant' : 'defuse';
        const phase = u.type.endsWith('Start') ? 'start' : 'complete';
        const player = idx(u.username);
        if (phase === 'start') {
          // one start per attempt: the defuser timer packet repeats while the bar fills
          const prev = lastAttempt.get(kind);
          lastAttempt.set(kind, { t, player });
          if (prev && prev.player === player && t - prev.t <= ATTEMPT_GAP_S) break;
        }
        if (kind === 'plant')
          events.push({
            kind: 'plant',
            t,
            phase,
            ...(player !== undefined ? { player } : {}),
            ...(scan.site ? { site: scan.site } : {}),
          });
        else events.push({ kind: 'defuse', t, phase, ...(player !== undefined ? { player } : {}) });
        break;
      }
      case 'operatorSwap': {
        const player = idx(u.username);
        if (player === undefined || !u.op) break;
        const ev: GameEvent = { kind: 'operatorSwap', t, player, to: resolveOperator({ id: u.op }) };
        if (u.fromOp && u.fromOp !== '0') ev.from = resolveOperator({ id: u.fromOp });
        events.push(ev);
        break;
      }
      default:
        if (u.message) events.push({ kind: 'message', t, text: u.message });
    }
  }
  if (droppedKills) warn(`${droppedKills} kill feed entries name an unknown victim (dropped)`);
  events.sort((a, b) => a.t - b.t);

  // ── clock / phases ──
  const plantAt = events.find((e) => e.kind === 'plant' && e.phase === 'complete')?.t;
  const clock = buildClock(
    scan.clock.map((x) => ({ t: tm.at(x.at) ?? Number.NaN, v: x.remaining })),
    plantAt,
  );
  const phases: Partial<RoundPhases> = {};
  if (clock.prepStart !== undefined) phases.prepStart = clock.prepStart;
  if (clock.actionStart !== undefined) phases.actionStart = clock.actionStart;
  if (plantAt !== undefined) phases.plantAt = plantAt;

  // ── attacker team: every player's operator side votes (fork resolveTeamRoles), else r6-dissect's first ──
  let vote = 0;
  for (const p of players) {
    if (p.operator.side === 'attacker') vote += p.teamIndex === 0 ? 1 : -1;
    else if (p.operator.side === 'defender') vote += p.teamIndex === 0 ? -1 : 1;
  }
  const attackerTeam: TeamIndex | undefined = vote > 0 ? 0 : vote < 0 ? 1 : scan.attackerTeam;

  // ── winner before Y9S4: the header has no starting scores ──
  const hasStart = c.kv.some(([k]) => k === 'startingteamscore0');
  let winnerSource = 'header starting scores';
  if (!hasStart) {
    const fs = header.finalScores;
    const ts = treeTeamScores(scan.players, tree);
    winnerSource = '';
    const tried: string[] = [];
    if (!ts) tried.push('no team score in the body');
    else {
      if (ts.end[0] === fs[0] && ts.end[1] === fs[1] && scoreWinner(ts.start, ts.end) !== undefined) {
        header.startingScores = [ts.start[0], ts.start[1]];
        winnerSource = 'team score in the body';
      } else
        tried.push(
          `the team score in the body (${ts.start.join('-')} to ${ts.end.join('-')}) does not fit the header score ${fs.join('-')}`,
        );
    }
    const prev = opts.previousScores;
    if (!winnerSource && prev) {
      if (scoreWinner(prev, fs) !== undefined) {
        header.startingScores = [prev[0], prev[1]];
        winnerSource = "previous round's score";
      } else tried.push(`the previous round's score ${prev.join('-')} does not lead to ${fs.join('-')}`);
    }
    if (!winnerSource) {
      const w = dissectWinner(players, events, attackerTeam);
      const k = constrainWinner(w.winner, fs, header.roundNumber);
      const why = `no startingteamscore keys (before Y9S4); ${tried.join('; ') || 'no previous round score'}`;
      if (k.winner === undefined) {
        header.startingScores = [fs[0], fs[1]];
        warn(`${why}; no decidable winner: ${w.reason}`);
      } else {
        header.startingScores = [fs[0] - (k.winner === 0 ? 1 : 0), fs[1] - (k.winner === 1 ? 1 : 0)];
        winnerSource = k.changed ? 'header score' : `round events (${w.reason})`;
        warn(
          k.changed
            ? `${why}; winner team ${k.winner}: the only team with a point after round ${header.roundNumber + 1} (round events: ${w.winner === undefined ? 'no winner' : `team ${w.winner}`}, ${w.reason})`
            : `${why}; winner team ${k.winner} from the round events (${w.reason}, r6-dissect roundEnd)`,
        );
      }
    }
  }

  // ── round end after a plant: eliminating the defenders ends the round before the defuser goes off ──
  const winner = winnerOf(header);
  if (plantAt !== undefined && attackerTeam !== undefined && winner === attackerTeam) {
    const defenders = players.filter((p) => p.teamIndex !== attackerTeam).map((p) => p.index);
    const deathAt = new Map<number, number>();
    for (const e of events) if (e.kind === 'kill' && !deathAt.has(e.victim)) deathAt.set(e.victim, e.t);
    const lastDeath = Math.max(...defenders.map((i) => deathAt.get(i) ?? Number.POSITIVE_INFINITY));
    // a margin before the detonation: event times can be about 1 s off, and the blast itself kills
    if (defenders.length && lastDeath >= plantAt && lastDeath < plantAt + DEFUSER_S - DETONATION_MARGIN_S) {
      events.push({ kind: 'roundEnd', t: lastDeath, winnerTeam: winner, reason: 'elimination' });
      events.sort((a, b) => a.t - b.t);
    }
  }

  // ── scoreboard: per player, the stats entities (with deaths; unit 142), else r6-dissect's fixed offsets
  // (which miss rows whose id is not 30 bytes on, and every row from Y9S3) ──
  const scoreboard = treeScoreboard(scan.players, tree);
  const fromTree = scoreboard.length;
  const placed = new Set(scoreboard.map((r) => r.playerIndex));
  for (const row of scan.scoreboard.values()) {
    const i = scan.players.findIndex((p) => p.dissectId === row.dissectId);
    if (i >= 0 && !placed.has(i)) {
      placed.add(i);
      scoreboard.push({
        playerIndex: i,
        score: row.score ?? 0,
        kills: row.kills ?? 0,
        assists: row.assists ?? 0,
      });
    }
  }
  scoreboard.sort((a, b) => a.playerIndex - b.playerIndex);
  const fromOffsets = scoreboard.length - fromTree;
  const scoreboardSource = [fromTree ? 'stats entities' : '', fromOffsets ? 'r6-dissect offsets' : '']
    .filter(Boolean)
    .join(' and ');

  const startOperators = scan.players.map((p) =>
    p.startOp && p.startOp !== '0' && p.startOp !== p.op ? resolveOperator({ id: p.startOp }) : undefined,
  );

  const matchEvents: MatchEventsResult = { events, phases, startOperators };
  if (clock.track) matchEvents.clock = clock.track;
  if (scan.site) matchEvents.site = scan.site;
  if (attackerTeam !== undefined) matchEvents.attackerTeam = attackerTeam;
  if (scoreboard.length) matchEvents.scoreboard = scoreboard;

  // ── diagnostics ──
  const kills = events.filter((e) => e.kind === 'kill').length;
  const failures = Object.entries(scan.failures)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ');
  const ms = round1(performance.now() - t0);
  const reports: Record<string, DecoderReport> = {
    container: {
      ok: !c.truncated,
      ms: opts.containerMs,
      note: `legacy ${c.form} container v${c.containerVersion}; ${c.notes.join('; ')}${c.truncated ? `; ${c.truncated}` : ''}`,
    },
  };
  for (const n of DECODER_ORDER)
    reports[n] =
      n === 'matchEvents'
        ? {
            ok: true,
            ms,
            note: `legacy scanner (r6-dissect markers), ${opts.era.reason}: ${players.length} players, ${kills} kills, times from ${tm.source}, winner from the ${winnerSource || 'round events'}${scoreboardSource ? `, scoreboard from the ${scoreboardSource}` : ''}${failures ? `; reader stops: ${failures}` : ''}`,
          }
        : { ok: true, ms: 0, note: `not decoded (legacy ${opts.era.era} format)` };
  warn(
    `${opts.era.era} replay (${VERIFIED[opts.era.verified]}): tracks, weapons, devices, health, loadouts, misc and destruction are not decoded`,
  );
  if (tm.source !== 'frame table')
    warn(`event times rebuilt from the ${tm.source} (no channel framing): about ±1 s`);
  if (!scan.clock.length) warn('no round clock found');
  if (!kills) warn('no kill feed entries found');
  if (scan.players.length < hp.length)
    warn(
      `${hp.length - scan.players.length} header players had no operator in the body (dropped, r6-dissect deriveTeamRoles)`,
    );
  if (
    code >= CODES.Y10S4 &&
    events.some((e) => (e.kind === 'plant' || e.kind === 'defuse') && e.player === undefined)
  )
    warn('Y10S4+: defuser actor only known when one player of the side is alive (fork defuse.go)');
  for (const p of scan.players)
    if (p.op !== '0' && p.op !== RECRUIT_ID && !sideOfOp(p.op))
      warn(`operator id ${p.op} (${p.username}) has no known side`);

  return assembleRound({
    file: opts.file,
    header,
    players,
    duration,
    results: { matchEvents },
    reports,
    warnings,
    matchId: opts.matchId,
    roundIndex: opts.roundIndex,
  });
}
