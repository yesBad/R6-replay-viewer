/**
 * Scoreboards (FROZEN props; unit 23 owns):
 *   `<Scoreboard/>`       in-round Tab overlay: one table per team (operator, name, score, K, D, A, ping)
 *                         with a middle band of scores, ATK/DEF sides and the round history.
 *   `<MatchScoreboard/>`  match-detail stats table for the library (MatchStats), one section per team.
 */
import type { IconKey, MatchDetail, OperatorRef, PlayerStats, RoundData, TeamIndex } from '@r6/shared';
import { clsx } from 'clsx';
import { memo, useEffect, useMemo } from 'react';
import { useMatch, useNamesVersion } from '../../data';
import { markReady } from '../../test/r6test';
import { OperatorIcon } from '../../ui';
import { Glyph, type GlyphKey, HudIcon } from '../hud/glyphs';
import {
  displayScores,
  type LifeState,
  lifeState,
  roundIndex,
  roundLabel,
  type Side,
  teamLabel,
  teamName,
} from '../hud/model';
import { PANEL_BG, teamMix, teamVar } from '../hud/team';
import { useStoreModel } from '../hud/useStable';
import { usePlayback } from '../playback/store';
import { uiSceneAt } from '../player/uiScene';
import { type HistoryPip, type LiveLine, liveLines, liveLinesKey, roundHistory } from './roundStats';

export interface ScoreboardProps {
  round: RoundData;
  className?: string;
}

interface RowModel extends LiveLine {
  index: number;
  team: TeamIndex;
  name: string;
  operator: OperatorRef;
  state: LifeState;
  followed: boolean;
  recording: boolean;
}

const GRID = '52px minmax(0,1fr) 76px 52px 52px 52px 64px';

const COLS: { key: string; glyph: GlyphKey; label: string }[] = [
  { key: 'score', glyph: 'score', label: 'Score' },
  { key: 'k', glyph: 'kill', label: 'Kills' },
  { key: 'd', glyph: 'death', label: 'Deaths' },
  { key: 'a', glyph: 'assist', label: 'Assists' },
  { key: 'ping', glyph: 'ping', label: 'Ping' },
];

const Row = memo(function Row({ r }: { r: RowModel }) {
  const dead = r.state === 'dead';
  return (
    <div
      className="relative grid h-[46px] items-center"
      style={{
        gridTemplateColumns: GRID,
        background: `linear-gradient(90deg, ${teamMix(r.team, r.followed ? 45 : 28)} 0%, transparent 55%), rgba(12,15,22,0.94)`,
      }}
      data-testid="scoreboard-row"
      data-player={r.index}
      data-state={r.state}
      data-followed={r.followed ? 'true' : undefined}
    >
      {r.followed && <div className="absolute inset-y-0 left-0 w-[3px] bg-white" />}
      <div className="flex justify-center">
        <OperatorIcon operator={r.operator} size={38} team={r.team} dead={dead} />
      </div>
      <div className="flex min-w-0 items-center gap-2 pl-2">
        <span
          className={clsx(
            'truncate font-display text-[19px] font-semibold uppercase tracking-wide',
            dead ? 'text-muted' : 'text-white',
          )}
          data-testid="scoreboard-name"
        >
          {r.name}
        </span>
        {r.recording && (
          <span className="bg-white/15 px-1 font-mono text-[10px] uppercase text-muted" title="Recorded by">
            REC
          </span>
        )}
        {dead && <Glyph name="death" size={14} className="text-accent" />}
        {r.state === 'dbno' && <HudIcon name="dbno" size={16} className="text-accent" />}
      </div>
      <Cell v={r.score} dim />
      <Cell v={r.kills} testId="sb-kills" />
      <Cell v={r.deaths} testId="sb-deaths" />
      <Cell v={r.assists} testId="sb-assists" />
      <div className="flex justify-center text-white/25" title="Ping is not recorded in replays">
        <Glyph name="ping" size={14} />
      </div>
    </div>
  );
});

function Cell({ v, dim, testId }: { v: number | undefined; dim?: boolean; testId?: string }) {
  return (
    <div
      className={clsx(
        'text-center font-num text-[20px] font-semibold tabular',
        dim ? 'text-white/80' : 'text-white',
      )}
      data-testid={testId}
    >
      {v ?? '—'}
    </div>
  );
}

const TeamTable = memo(function TeamTable({
  team,
  name,
  side,
  rows,
}: {
  team: TeamIndex;
  name: string;
  side: Side | undefined;
  rows: RowModel[];
}) {
  return (
    <div className="flex flex-col gap-[2px]" data-testid={`scoreboard-team-${team}`}>
      <div
        className="grid h-[30px] items-center font-display text-[12px] font-semibold uppercase tracking-[0.18em] text-muted"
        style={{ gridTemplateColumns: GRID, background: PANEL_BG }}
      >
        <div className="flex h-full justify-center">
          <div className="h-full w-full" style={{ background: teamVar(team) }} />
        </div>
        <div
          className="flex items-center gap-2 pl-2 text-[15px] tracking-[0.12em]"
          style={{ color: teamVar(team) }}
        >
          {name}
          {side && (
            <span className="flex items-center gap-1 text-[11px] text-muted">
              <HudIcon name={side} size={12} />
              {side === 'attack' ? 'Attack' : 'Defense'}
            </span>
          )}
        </div>
        {COLS.map((c) => (
          <div key={c.key} className="flex justify-center" title={c.label}>
            <Glyph name={c.glyph} size={15} />
          </div>
        ))}
      </div>
      {rows.map((r) => (
        <Row key={r.index} r={r} />
      ))}
    </div>
  );
});

/** Round history pips use the game's round-outcome icons, drawn white on the winner's colour. */
const PIP_ICON: Record<HistoryPip['reason'], IconKey | undefined> = {
  elimination: 'roundWin.elimination',
  time: 'roundWin.time',
  objective: 'roundWin.objective',
  other: undefined,
};

const Band = memo(function Band({
  scores,
  sides,
  label,
  pips,
}: {
  scores: [number, number];
  sides: [Side | undefined, Side | undefined];
  label: string;
  pips: HistoryPip[];
}) {
  return (
    <div
      className="my-2 flex h-[54px] items-stretch gap-[2px]"
      style={{ background: 'rgba(12,15,22,0.6)' }}
      data-testid="scoreboard-band"
    >
      {([0, 1] as const).map((team) => (
        <div
          key={team}
          className={clsx('flex w-[96px] items-center justify-center gap-2', team === 1 && 'order-3')}
          style={{ background: teamVar(team) }}
          data-testid={`scoreboard-score-${team}`}
        >
          {sides[team] && <HudIcon name={sides[team] as Side} size={16} className="text-white/90" />}
          <span className="font-num text-[38px] font-bold leading-none text-white">{scores[team]}</span>
        </div>
      ))}
      <div className="order-2 flex min-w-0 flex-1 items-center justify-center gap-4 px-4">
        <span className="font-display text-[14px] font-semibold uppercase tracking-[0.24em] text-muted">
          {label}
        </span>
        <div className="flex gap-[3px]" data-testid="scoreboard-history">
          {pips.map((p) => (
            <div
              key={p.roundIndex}
              className={clsx(
                'flex h-[26px] w-[26px] items-center justify-center text-white',
                p.current && 'outline outline-2 outline-white',
              )}
              style={{ background: p.winner === undefined ? 'rgba(176,186,198,0.25)' : teamVar(p.winner) }}
              title={`Round ${p.roundIndex + 1}`}
              data-testid="history-pip"
              data-winner={p.winner}
              data-reason={p.reason}
            >
              {PIP_ICON[p.reason] && <HudIcon name={PIP_ICON[p.reason] as IconKey} size={18} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

/** K/D/A lines per round, recomputed only when another stat event passes (or the round is decided). */
const linesCache = new WeakMap<RoundData, { key: string; lines: LiveLine[] }>();
function linesAt(round: RoundData, t: number): LiveLine[] {
  const key = liveLinesKey(round, t);
  const hit = linesCache.get(round);
  if (hit?.key === key) return hit.lines;
  const lines = liveLines(round, t);
  linesCache.set(round, { key, lines });
  return lines;
}

interface BoardModel {
  rows: [RowModel[], RowModel[]];
  scores: [number, number];
  ended: boolean;
}

/** Everything the in-round board shows at t (plain data: `useStoreModel` keeps it identical while equal). */
export function boardModel(round: RoundData, t: number, followed: number): BoardModel {
  // unit 115: the HUD's and the control bar's snapshot of this tick
  const snap = uiSceneAt(round, t);
  const lines = linesAt(round, t);
  const rows: [RowModel[], RowModel[]] = [[], []];
  for (const p of snap.players)
    rows[p.teamIndex === 1 ? 1 : 0].push({
      ...lines[p.index],
      index: p.index,
      team: p.teamIndex,
      name: p.name,
      operator: p.operator,
      state: lifeState(p),
      followed: p.index === followed,
      recording: !!round.players[p.index]?.isRecordingPlayer,
    });
  const end = roundIndex(round).roundEnd;
  return { rows, scores: displayScores(round, snap), ended: !!end && t >= end.t };
}

export function Scoreboard({ round, className }: ScoreboardProps) {
  const { data: match } = useMatch(round.matchId);
  const names = useNamesVersion();
  // unit 150: renders only when a row, the scores or the decided state change, not on every 10 Hz publish
  const m = useStoreModel(usePlayback, (s) => boardModel(round, s.time, s.followed), [round, names]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: history only changes when the round is decided
  const pips = useMemo(
    () => roundHistory(round, usePlayback.getState().time, match),
    [round, m.ended, match],
  );
  const sides = roundIndex(round).sides;
  useEffect(() => {
    markReady('scoreboard');
    return () => markReady('scoreboard', false);
  }, []);
  return (
    <div
      className={clsx('pointer-events-none absolute inset-0 flex items-center justify-center', className)}
      style={{ background: 'rgba(12,15,22,0.72)' }}
      data-testid="scoreboard"
      data-ready="true"
    >
      <div className="flex w-[min(980px,calc(100%-48px))] flex-col">
        <TeamTable team={0} name={teamName(round, 0)} side={sides[0]} rows={m.rows[0]} />
        <Band scores={m.scores} sides={sides} label={roundLabel(round)} pips={pips} />
        <TeamTable team={1} name={teamName(round, 1)} side={sides[1]} rows={m.rows[1]} />
      </div>
    </div>
  );
}

// ───────────────────────────── match scoreboard (library) ─────────────────────────────

export interface MatchScoreboardProps {
  match: MatchDetail;
  className?: string;
}

/** Winning team from the match result (relative to the recording player), undefined when unknown/draw. */
export function matchWinner(match: MatchDetail): TeamIndex | 'draw' | undefined {
  if (match.result === 'unknown') return undefined;
  if (match.result === 'draw') return 'draw';
  const rec = match.recordingPlayer?.teamIndex;
  if (rec !== undefined) return match.result === 'win' ? rec : rec === 0 ? 1 : 0;
  const [a, b] = match.finalScore;
  return a === b ? 'draw' : a > b ? 0 : 1;
}

/** Operators a player played, with icon refs from the round summaries when they line up. */
function operatorsOf(match: MatchDetail, s: PlayerStats): OperatorRef[] {
  const p = match.players.find((x) => x.playerId === s.playerId);
  const want = new Set(s.operators.map((o) => o.toLowerCase()));
  const out = new Map<string, OperatorRef>();
  if (p)
    for (const r of match.rounds) {
      const op = r.operators[p.index];
      const id = (op?.key ?? op?.name ?? '').toLowerCase();
      if (!op || !id) continue;
      if (want.size && !want.has(op.name?.toLowerCase() ?? '') && !want.has(op.key?.toLowerCase() ?? ''))
        continue;
      if (!out.has(id)) out.set(id, op);
    }
  if (!out.size) for (const o of s.operators) out.set(o.toLowerCase(), { name: o });
  return [...out.values()];
}

const MATCH_COLS = ['K', 'D', 'A', 'K/D', 'HS%', 'Entry', 'KOST', 'Obj'] as const;

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

export function MatchScoreboard({ match, className }: MatchScoreboardProps) {
  const stats = match.stats?.players ?? [];
  const winner = matchWinner(match);
  const recId = match.recordingPlayer?.playerId;
  const hasScore = stats.some((s) => s.score !== undefined);
  const cols = hasScore ? (['Score', ...MATCH_COLS] as const) : MATCH_COLS;
  if (!stats.length)
    return (
      <div
        className={clsx('py-4 font-display text-sm uppercase tracking-widest text-muted', className)}
        data-testid="match-scoreboard"
        data-empty="true"
      >
        No player stats for this match
      </div>
    );
  return (
    <div
      className={clsx('flex flex-col gap-3', className)}
      data-testid="match-scoreboard"
      data-result={match.result}
    >
      {match.result === 'unknown' && (
        <div
          className="font-display text-xs uppercase tracking-[0.2em] text-muted"
          data-testid="match-result-unknown"
        >
          Result unknown — match incomplete or abandoned
        </div>
      )}
      {([0, 1] as const).map((team) => {
        const rows = stats
          .filter((s) => s.teamIndex === team)
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.kills - a.kills || a.deaths - b.deaths);
        const tag =
          winner === 'draw'
            ? 'Draw'
            : winner === undefined
              ? undefined
              : winner === team
                ? 'Victory'
                : 'Defeat';
        return (
          <table
            key={team}
            className="w-full table-fixed border-collapse text-left"
            data-testid={`match-team-${team}`}
          >
            <thead>
              <tr
                className="font-display text-[12px] font-semibold uppercase tracking-[0.16em] text-muted"
                style={{ background: PANEL_BG }}
              >
                <th className="relative py-1.5 pl-3 font-semibold">
                  <span className="absolute inset-y-0 left-0 w-1" style={{ background: teamVar(team) }} />
                  <span className="text-[15px] tracking-[0.12em]" style={{ color: teamVar(team) }}>
                    {teamLabel(match.teamNames, team)}
                  </span>
                  <span className="ml-2 font-num text-[17px] text-white">{match.finalScore[team]}</span>
                  {tag && (
                    <span
                      className={clsx(
                        'ml-2 px-1.5 text-[11px]',
                        tag === 'Victory' ? 'text-bg' : 'text-white',
                      )}
                      style={{ background: tag === 'Victory' ? teamVar(team) : 'rgba(176,186,198,0.2)' }}
                      data-testid={`match-tag-${team}`}
                    >
                      {tag}
                    </span>
                  )}
                </th>
                {cols.map((c) => (
                  <th key={c} className="w-[58px] text-right font-semibold last:pr-3">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr
                  key={s.playerId}
                  className={clsx('border-b border-border', s.playerId === recId && 'bg-white/5')}
                  data-testid="match-stat-row"
                >
                  <td className="py-1 pl-3">
                    <div className="flex min-w-0 items-center gap-2">
                      <div className="flex flex-none gap-0.5">
                        {operatorsOf(match, s)
                          .slice(0, 3)
                          .map((op) => (
                            <OperatorIcon key={op.key ?? op.name} operator={op} size={26} team={team} />
                          ))}
                      </div>
                      <span
                        className="truncate font-display text-[16px] font-semibold uppercase tracking-wide"
                        style={{ color: teamVar(team) }}
                      >
                        {s.name}
                      </span>
                      {s.playerId === recId && (
                        <span className="bg-white/15 px-1 font-mono text-[10px] uppercase text-muted">
                          REC
                        </span>
                      )}
                    </div>
                  </td>
                  {hasScore && <Num v={s.score ?? '—'} />}
                  <Num v={s.kills} />
                  <Num v={s.deaths} />
                  <Num v={s.assists} />
                  <Num v={(s.deaths ? s.kills / s.deaths : s.kills).toFixed(2)} />
                  <Num v={pct(s.hsRate)} />
                  <Num v={`${s.openingKills}-${s.openingDeaths}`} />
                  <Num v={pct(s.kost)} />
                  <Num v={s.plants + s.defuses} last />
                </tr>
              ))}
            </tbody>
          </table>
        );
      })}
    </div>
  );
}

function Num({ v, last }: { v: number | string; last?: boolean }) {
  return <td className={clsx('text-right font-num text-[16px] tabular', last && 'pr-3')}>{v}</td>;
}
