/**
 * Mock replay library: a few matches with per-round summaries, used by the main-process mocks
 * (R6_MOCK=1) and renderer tests. Round files are `mock://<matchId>/R0x.rec`; `getRound` in mock mode
 * returns createMockRound({ matchId, roundIndex }).
 */
import type { TeamIndex } from '../contracts/common';
import type { MatchDetail, MatchSummary, RoundSummary } from '../contracts/library';
import { computeMatchStats } from '../stats';
import { MOCK_MAP_KEY, MOCK_MAP_NAME, MOCK_WORLD_ID } from './layout';
import { createMockRound, MOCK_ROUND_DURATION } from './round';

interface MockMatchDef {
  id: string;
  worldId: string;
  mapKey: string;
  mapName: string;
  winners: TeamIndex[];
  date: number;
}

const DEFS: MockMatchDef[] = [
  {
    id: 'Match-2026-01-01_12-00-00-0000',
    worldId: MOCK_WORLD_ID,
    mapKey: MOCK_MAP_KEY,
    mapName: MOCK_MAP_NAME,
    winners: [0, 1, 0, 1, 1, 0, 0],
    date: Date.UTC(2026, 0, 1, 12, 0, 0),
  },
  {
    id: 'Match-2026-01-02_18-30-00-0000',
    worldId: '407193663917',
    mapKey: 'clubhouse',
    mapName: 'Clubhouse',
    winners: [1, 1, 0, 1, 0, 1],
    date: Date.UTC(2026, 0, 2, 18, 30, 0),
  },
  {
    id: 'Match-2026-01-03_21-10-00-0000',
    worldId: '409325881472',
    mapKey: 'villa',
    mapName: 'Villa',
    winners: [0, 0, 1, 0, 0],
    date: Date.UTC(2026, 0, 3, 21, 10, 0),
  },
];

function summaryOf(def: MockMatchDef): MatchSummary {
  const base = createMockRound({ matchId: def.id, roundIndex: 0 });
  const rounds: RoundSummary[] = [];
  const score: [number, number] = [0, 0];
  def.winners.forEach((w, i) => {
    score[w]++;
    const start = def.date + i * (MOCK_ROUND_DURATION + 60) * 1000;
    const attackerTeam = (i % 6 < 3 ? 0 : 1) as TeamIndex;
    rounds.push({
      roundIndex: i,
      roundNumber: i,
      file: `mock://${def.id}/R${String(i + 1).padStart(2, '0')}.rec`,
      size: 8_000_000 + i * 123_456,
      startTime: start,
      endTime: start + MOCK_ROUND_DURATION * 1000,
      durationSec: MOCK_ROUND_DURATION,
      scoresAfter: [score[0], score[1]],
      winnerTeam: w,
      attackerTeam,
      operators: base.players.map((p) => p.operator),
    });
  });
  const last = rounds[rounds.length - 1];
  const rec = base.players[0];
  const finalScore: [number, number] = [score[0], score[1]];
  return {
    matchId: def.id,
    folder: `mock://${def.id}`,
    date: new Date(def.date).toISOString(),
    startTime: def.date,
    worldId: def.worldId,
    mapKey: def.mapKey,
    mapName: def.mapName,
    gameModeId: '327933806',
    gameMode: 'Bomb',
    matchType: 2,
    playlist: 'Ranked',
    version: base.header.version,
    teamNames: ['Team A', 'Team B'],
    finalScore,
    recordingPlayer: { playerId: rec.playerId, name: rec.name, teamIndex: rec.teamIndex },
    result: finalScore[0] > finalScore[1] ? 'win' : finalScore[0] < finalScore[1] ? 'loss' : 'draw',
    durationSec: (last.endTime - def.date) / 1000,
    players: base.players,
    rounds,
    archived: false,
    totalBytes: rounds.reduce((s, r) => s + r.size, 0),
    source: 'mock',
  };
}

export function createMockLibrary(): MatchSummary[] {
  return DEFS.map(summaryOf).sort((a, b) => b.startTime - a.startTime);
}

export function createMockMatchDetail(matchId: string): MatchDetail | undefined {
  const s = createMockLibrary().find((m) => m.matchId === matchId);
  if (!s) return undefined;
  const rounds = s.rounds.map((r) => createMockRound({ matchId, roundIndex: r.roundIndex }));
  return { ...s, stats: computeMatchStats(rounds) };
}
