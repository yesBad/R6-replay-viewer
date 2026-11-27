/**
 * Scoreboards (FROZEN props; unit 23 owns): `<Scoreboard/>` = in-round Tab overlay from the snapshot;
 * `<MatchScoreboard/>` = match-detail stats table (library slot).
 */
import type { MatchDetail, PlayerSnapshot, RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import { OperatorIcon } from '../../ui';
import { getSceneAt } from '../playback/scene';
import { usePlayback } from '../playback/store';

export interface ScoreboardProps {
  round: RoundData;
  className?: string;
}

function killsBy(round: RoundData, t: number): Map<number, number> {
  const m = new Map<number, number>();
  for (const e of round.events) {
    if (e.t > t) break;
    if (e.kind === 'kill' && e.killer !== undefined && !e.teamkill)
      m.set(e.killer, (m.get(e.killer) ?? 0) + 1);
  }
  return m;
}

export function Scoreboard({ round, className }: ScoreboardProps) {
  const time = usePlayback((s) => s.time);
  const snap = getSceneAt(round, time);
  const kills = killsBy(round, time);
  const row = (p: PlayerSnapshot) => (
    <tr key={p.index} className={clsx('border-b border-border', !p.alive && 'opacity-50')}>
      <td className="py-1 pr-2">
        <OperatorIcon operator={p.operator} size={32} team={p.teamIndex} dead={!p.alive} />
      </td>
      <td className="pr-6 font-display text-lg uppercase">{p.name}</td>
      <td className="pr-6 text-right font-num text-lg">{kills.get(p.index) ?? 0}</td>
      <td className="text-right font-num text-lg">{p.alive ? '' : '✕'}</td>
    </tr>
  );
  return (
    <div
      className={clsx('absolute inset-0 flex items-center justify-center bg-overlay', className)}
      data-testid="scoreboard"
      data-ready="true"
    >
      <div className="flex gap-8">
        {[0, 1].map((team) => (
          <table
            key={team}
            className="min-w-[380px] border-t-4 bg-bg/90"
            style={{ borderColor: team === 0 ? 'var(--team-a)' : 'var(--team-b)' }}
          >
            <thead>
              <tr className="text-left font-display text-sm uppercase text-muted">
                <th />
                <th className="py-2">{round.header.teamNames[team] || `Team ${team + 1}`}</th>
                <th className="text-right">K</th>
                <th />
              </tr>
            </thead>
            <tbody>{snap.players.filter((p) => p.teamIndex === team).map(row)}</tbody>
          </table>
        ))}
      </div>
    </div>
  );
}

export interface MatchScoreboardProps {
  match: MatchDetail;
  className?: string;
}

export function MatchScoreboard({ match, className }: MatchScoreboardProps) {
  const stats = match.stats?.players ?? [];
  return (
    <table className={clsx('w-full text-left', className)} data-testid="match-scoreboard">
      <thead>
        <tr className="font-display text-sm uppercase text-muted">
          <th className="py-1">Player</th>
          <th className="text-right">K</th>
          <th className="text-right">D</th>
          <th className="text-right">A</th>
          <th className="text-right">HS%</th>
        </tr>
      </thead>
      <tbody>
        {stats.map((s) => {
          const p = match.players.find((x) => x.playerId === s.playerId);
          return (
            <tr key={s.playerId} className="border-b border-border">
              <td
                className={clsx(
                  'py-1 font-display uppercase',
                  p?.teamIndex === 0 ? 'text-team-a' : 'text-team-b',
                )}
              >
                {p?.name ?? s.name}
              </td>
              <td className="text-right font-num">{s.kills}</td>
              <td className="text-right font-num">{s.deaths}</td>
              <td className="text-right font-num">{s.assists}</td>
              <td className="text-right font-num">{Math.round(s.hsRate * 100)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
