/**
 * Header → RoundHeader / PlayerInfo, and fast library summaries (header-only reads).
 * `summarizeMatch(folder)` reads only the KV headers of each round (~1 ms per file).
 */
import { gameModeName, mapByWorldId, mapName, matchTypeName, resolveOperator } from '@r6/game-data';
import type {
  MatchResult,
  MatchSummary,
  PlayerInfo,
  ReplayFormatSupport,
  RoundHeader,
  RoundSummary,
  TeamIndex,
} from '@r6/shared';
import { parseLegacyRound } from '../legacy';
import { chainStartingScores as legacyChainStarts } from '../legacy/outcome';
import { openRecProbe, type RecHeader } from './container';
import {
  type FormatSupport,
  formatSupport,
  identityFromKV,
  KNOWN_CONTAINER_VERSIONS,
  type ReplayIdentity,
} from './formatSupport';
import { UnsupportedReplayError } from './version';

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
  /** Version profile of the round (support level and reason; unit 78). */
  profile: FormatSupport;
}

const baseName = (file: string) => file.replace(/\\/g, '/').split('/').pop() || file;

/**
 * Header summary of one round, routed on its version profile (unit 78):
 *  - a header the full layout reads (`full`, and `legacy` / `unsupported` seasons on the same container):
 *    summarized from its KV header (~1 ms);
 *  - `legacy` in another layout: summarized from `parseLegacyRound` (unit 79);
 *  - otherwise (unknown container version, or a legacy parse that failed): an identity-only summary
 *    (version / code, no players) marked `unsupported`.
 * Throws `UnsupportedReplayError` for a file that is not a replay (bad magic) and an Error for a known layout
 * whose header is cut short.
 */
export async function summarizeRound(file: string, roundIndex: number): Promise<RoundHeaderSummary> {
  const probe = await openRecProbe(file);
  if (!probe.magic) throw new UnsupportedReplayError(`${baseName(file)}: ${probe.error}`);
  const profile = formatSupport(probe);
  if (probe.header) return summarizeFromHeader(probe.header, file, probe.size, roundIndex);
  if (KNOWN_CONTAINER_VERSIONS.includes(probe.containerVersion ?? -1))
    throw new Error(`${baseName(file)}: replay ${probe.error ?? 'header is unreadable'}`);
  if (profile.support === 'legacy') {
    try {
      const fs = await import('node:fs/promises');
      const b = await fs.readFile(file);
      const round = await parseLegacyRound(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), {
        file,
        roundIndex,
      });
      return summarizeParsed(round, file, probe.size, roundIndex, profile);
    } catch (e) {
      const reason = `${profile.reason}; the legacy parser failed: ${e instanceof Error ? e.message : String(e)}`;
      const failed: FormatSupport = { ...profile, id: 'unsupported', support: 'unsupported', reason };
      return summarizeParsed(identityHeader(probe), file, probe.size, roundIndex, failed);
    }
  }
  return summarizeParsed(identityHeader(probe), file, probe.size, roundIndex, profile);
}

/** A header with only the identity (version / code) a probe found. */
function identityHeader(id: ReplayIdentity): ParsedHeader {
  const kv: [string, string][] = [['version', id.version]];
  if (id.code !== undefined) kv.push(['code', String(id.code)]);
  return headerFromKV(kv);
}

export function summarizeFromHeader(
  h: RecHeader,
  file: string,
  size: number,
  roundIndex: number,
): RoundHeaderSummary {
  return summarizeParsed(
    headerFromKV(h.kv),
    file,
    size,
    roundIndex,
    formatSupport(identityFromKV(h.kv, h.containerVersion)),
  );
}

/** Round summary from a parsed header (KV header, or a legacy RoundData's header and players). */
export function summarizeParsed(
  parsed: ParsedHeader,
  file: string,
  size: number,
  roundIndex: number,
  profile: FormatSupport,
): RoundHeaderSummary {
  const { header, players } = parsed;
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
  return { header, players, summary, profile };
}

const SUPPORT_RANK: Record<ReplayFormatSupport, number> = { full: 0, legacy: 1, unsupported: 2 };

/**
 * The profile of a match from its rounds' profiles. Normally every round has the same one (one build per
 * match). When they differ, the match takes the best supported round's profile, so the readable rounds can
 * still be opened, and the reason names the rounds that are less supported (1-based).
 */
export function matchProfile(profiles: readonly FormatSupport[]): FormatSupport {
  const best = profiles.reduce((a, b) => (SUPPORT_RANK[b.support] < SUPPORT_RANK[a.support] ? b : a));
  const odd = profiles.flatMap((p, i) => (SUPPORT_RANK[p.support] > SUPPORT_RANK[best.support] ? [i] : []));
  if (!odd.length) return best;
  const worst = profiles[odd[0]];
  const note = `round${odd.length > 1 ? 's' : ''} ${odd.map((i) => i + 1).join(', ')} ${worst.support}: ${worst.reason}`;
  return { ...best, reason: best.reason ? `${best.reason}; ${note}` : note };
}

/**
 * Rounds whose header has no `startingteamscore` (before Y9S4) start from the previous round's
 * `teamscore` (unit 142): fills `startingScores` and the winner where the match's score chain holds.
 */
export function chainScores(rounds: readonly RoundHeaderSummary[]): void {
  const chain = legacyChainStarts(rounds.map((r) => r.header));
  rounds.forEach((r, i) => {
    const before = chain[i];
    if (!before || r.header.raw.some(([k]) => k === 'startingteamscore0')) return;
    r.header.startingScores = before;
    r.summary.winnerTeam = winnerOf(r.header);
  });
}

/** Start time from a `Match-YYYY-MM-DD_HH-MM-SS-…` folder name (local time), for headers without one. */
export function startTimeFromMatchFolder(name: string): number | undefined {
  const m = /^Match-(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(name);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return new Date(y, mo - 1, d, h, mi, s).getTime();
}

/** List `.rec` files of a match folder in round order. */
export async function listRoundFiles(folder: string): Promise<string[]> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const names = (await fs.readdir(folder)).filter((f) => f.toLowerCase().endsWith('.rec')).sort();
  return names.map((n) => path.join(folder, n));
}

// `raw` is required by the contract, but hand-built headers (tests, fallbacks) may lack it
const hasKey = (h: RoundHeader, key: string) => h.raw?.some(([k]) => k === key) ?? false;

/**
 * Headers before Y9S4 have no `startingteamscore*` keys, so a KV-header summary reads the starting score as 0-0
 * and gets every round winner after the first wrong (unit 144: Y9S3 rounds 3+). Such a round starts where the
 * round before it (`roundNumber` - 1) ended; its winner follows from that score delta. When that round is not in
 * the list (a gap in the folder, an unreadable header), the winner is unknown rather than read from 0-0. Rounds
 * with the keys, rounds whose start the legacy reader already set from the round's events (non-zero), the first
 * round and identity-only headers are left as they are. Changes `header.startingScores` and
 * `summary.winnerTeam` in place; `undefined` entries (unreadable rounds) are skipped.
 */
export function chainStartingScores(
  rounds: readonly (Pick<RoundHeaderSummary, 'header' | 'summary'> | undefined)[],
): void {
  const finals = new Map<number, [number, number]>();
  for (const r of rounds)
    if (r && hasKey(r.header, 'teamscore0')) finals.set(r.header.roundNumber, r.header.finalScores);
  for (const r of rounds) {
    if (!r) continue;
    const { header, summary } = r;
    if (hasKey(header, 'startingteamscore0') || !hasKey(header, 'teamscore0')) continue;
    if (header.startingScores[0] !== 0 || header.startingScores[1] !== 0) continue;
    if (header.roundNumber <= 0) continue;
    const prev = finals.get(header.roundNumber - 1);
    if (prev) {
      header.startingScores = [prev[0], prev[1]];
      summary.winnerTeam = winnerOf(header);
    } else summary.winnerTeam = undefined;
  }
}

/**
 * Header summary of a match folder. `season` / `code` come from the first round; `format` / `formatReason`
 * from the least supported round (`matchProfile`). A match whose headers carry no start time (an
 * identity-only summary of an unknown layout) is dated from its folder name.
 */
export async function summarizeMatch(
  folder: string,
  source: MatchSummary['source'] = 'game',
): Promise<MatchSummary> {
  const path = await import('node:path');
  const files = await listRoundFiles(folder);
  if (!files.length) throw new Error(`no .rec files in ${folder}`);
  const rounds = await Promise.all(files.map((f, i) => summarizeRound(f, i)));
  // before Y9S4: the score chain of adjacent rounds (unit 142), then the round before by number (unit 144)
  chainScores(rounds);
  chainStartingScores(rounds);
  const first = rounds[0];
  const profile = matchProfile(rounds.map((r) => r.profile));
  const startTime = first.header.startTime || startTimeFromMatchFolder(path.basename(folder)) || 0;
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
    date: new Date(startTime).toISOString(),
    startTime,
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
    season: first.profile.season,
    code: first.header.code || first.profile.code,
    format: profile.support,
    formatReason: profile.reason,
  };
}
