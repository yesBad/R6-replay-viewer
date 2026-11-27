/**
 * Header → RoundHeader / PlayerInfo, and fast library summaries (header-only reads).
 * `summarizeMatch(folder)` reads only the KV headers of each round (~1 ms per file).
 */
import { gameModeName, mapByWorldId, mapName, matchTypeName, resolveOperator } from '@r6/game-data';
import type { MatchResult, MatchSummary, PlayerInfo, RoundHeader, RoundSummary, TeamIndex } from '@r6/shared';
import { openRecHeader, type RecHeader } from './container';

const PLAYER_KEYS = new Set([
  'playerid',
  'profileid',
  'playername',
  'team',
  'heroname',
  'alliance',
  'roleimage',
  'rolename',
  'roleportrait',
]);

function num(v: string | undefined, d = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

export interface ParsedHeader {
  header: RoundHeader;
  players: PlayerInfo[];
}

export function headerFromKV(kv: [string, string][]): ParsedHeader {
  const m = new Map<string, string>();
  const rawPlayers: Record<string, string>[] = [];
  let cur: Record<string, string> | undefined;
  for (const [k, v] of kv) {
    if (k === 'playerid') {
      cur = {};
      rawPlayers.push(cur);
    }
    if (cur && PLAYER_KEYS.has(k) && !(k in cur)) {
      cur[k] = v;
      continue;
    }
    if (!m.has(k)) m.set(k, v);
  }
  const g = (k: string) => m.get(k);
  const recordingPlayerId = g('recordingplayerid') ?? '';
  const header: RoundHeader = {
    version: g('version') ?? '',
    code: num(g('code')),
    datetime: g('datetime') ?? '',
    matchType: num(g('matchtype')),
    worldId: g('worldid') ?? '0',
    gameModeId: g('gamemodeid') ?? '0',
    roundsPerMatch: num(g('roundspermatch')),
    roundsPerMatchOvertime: num(g('roundspermatchovertime')),
    roundNumber: num(g('roundnumber')),
    overtimeRoundNumber: num(g('overtimeroundnumber')),
    teamNames: [g('teamname0') ?? 'Team 1', g('teamname1') ?? 'Team 2'],
    startingScores: [num(g('startingteamscore0')), num(g('startingteamscore1'))],
    finalScores: [num(g('teamscore0')), num(g('teamscore1'))],
    matchUuid: g('id') ?? '',
    startTime: num(g('starttime')),
    endTime: num(g('endtime')),
    recordingPlayerId,
    recordingProfileId: g('recordingprofileid') ?? '',
    matchResult: m.has('matchresult') ? num(g('matchresult')) : undefined,
    playlistCategory: g('playlistcategory'),
    additionalTags: g('additionaltags'),
    maxPlayersPerTeam: m.has('maxnbplayersperteam') ? num(g('maxnbplayersperteam')) : undefined,
    raw: kv,
  };
  const players: PlayerInfo[] = rawPlayers.map((p, index) => ({
    index,
    playerId: p.playerid ?? '0',
    profileId: p.profileid ?? '',
    name: p.playername ?? `Player ${index + 1}`,
    teamIndex: (num(p.team) === 1 ? 1 : 0) as TeamIndex,
    alliance: num(p.alliance),
    operator: resolveOperator({
      name: p.rolename || undefined,
      heroName: p.heroname || undefined,
      roleImageUid: p.roleimage || undefined,
      rolePortraitUid: p.roleportrait || undefined,
    }),
    isRecordingPlayer: !!recordingPlayerId && p.playerid === recordingPlayerId,
  }));
  return { header, players };
}

/** Team whose players are mostly attackers (by operator side), if determinable. */
export function attackerTeamOf(players: PlayerInfo[]): TeamIndex | undefined {
  const score = [0, 0];
  for (const p of players) {
    if (p.operator.side === 'attacker') score[p.teamIndex]++;
    else if (p.operator.side === 'defender') score[p.teamIndex]--;
  }
  if (score[0] === score[1]) return undefined;
  return score[0] > score[1] ? 0 : 1;
}

export function winnerOf(h: RoundHeader): TeamIndex | undefined {
  const d0 = h.finalScores[0] - h.startingScores[0];
  const d1 = h.finalScores[1] - h.startingScores[1];
  if (d0 > d1) return 0;
  if (d1 > d0) return 1;
  return undefined;
}

export interface RoundHeaderSummary extends ParsedHeader {
  summary: RoundSummary;
}

export async function summarizeRound(file: string, roundIndex: number): Promise<RoundHeaderSummary> {
  const fs = await import('node:fs/promises');
  const [h, st] = await Promise.all([openRecHeader(file), fs.stat(file)]);
  return summarizeFromHeader(h, file, st.size, roundIndex);
}

export function summarizeFromHeader(
  h: RecHeader,
  file: string,
  size: number,
  roundIndex: number,
): RoundHeaderSummary {
  const { header, players } = headerFromKV(h.kv);
  const summary: RoundSummary = {
    roundIndex,
    roundNumber: header.roundNumber,
    file,
    size,
    startTime: header.startTime,
    endTime: header.endTime,
    durationSec: Math.max(0, (header.endTime - header.startTime) / 1000),
    scoresAfter: header.finalScores,
    winnerTeam: winnerOf(header),
    attackerTeam: attackerTeamOf(players),
    operators: players.map((p) => p.operator),
  };
  return { header, players, summary };
}

/** List `.rec` files of a match folder in round order. */
export async function listRoundFiles(folder: string): Promise<string[]> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const names = (await fs.readdir(folder)).filter((f) => f.toLowerCase().endsWith('.rec')).sort();
  return names.map((n) => path.join(folder, n));
}

export async function summarizeMatch(
  folder: string,
  source: MatchSummary['source'] = 'game',
): Promise<MatchSummary> {
  const path = await import('node:path');
  const files = await listRoundFiles(folder);
  if (!files.length) throw new Error(`no .rec files in ${folder}`);
  const rounds = await Promise.all(files.map((f, i) => summarizeRound(f, i)));
  const first = rounds[0];
  const last = rounds[rounds.length - 1];
  const rec = last.players.find((p) => p.isRecordingPlayer) ?? first.players.find((p) => p.isRecordingPlayer);
  const finalScore = last.header.finalScores;
  let result: MatchResult = 'unknown';
  if (rec) {
    const mine = finalScore[rec.teamIndex];
    const theirs = finalScore[rec.teamIndex === 0 ? 1 : 0];
    result = mine > theirs ? 'win' : mine < theirs ? 'loss' : 'draw';
  }
  const worldId = first.header.worldId;
  return {
    matchId: path.basename(folder),
    folder,
    date: new Date(first.header.startTime).toISOString(),
    startTime: first.header.startTime,
    worldId,
    mapKey: mapByWorldId(worldId)?.key,
    mapName: mapName(worldId),
    gameModeId: first.header.gameModeId,
    gameMode: gameModeName(first.header.gameModeId),
    matchType: first.header.matchType,
    playlist: matchTypeName(first.header.matchType),
    version: first.header.version,
    teamNames: first.header.teamNames,
    finalScore,
    recordingPlayer: rec ? { playerId: rec.playerId, name: rec.name, teamIndex: rec.teamIndex } : undefined,
    result,
    durationSec: Math.max(0, (last.header.endTime - first.header.startTime) / 1000),
    players: last.players,
    rounds: rounds.map((r) => r.summary),
    archived: source === 'archive',
    totalBytes: rounds.reduce((s, r) => s + r.summary.size, 0),
    source,
  };
}
