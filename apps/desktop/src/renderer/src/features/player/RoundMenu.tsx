/**
 * Round switcher (U): the match's rounds (via useMatch) with winner colour, score after the round,
 * attacking side and duration; click → `navigate('player', { round: { matchId, roundIndex } })`.
 * Also holds the auto-advance toggle (continue with the next round when one ends).
 */
import type { MatchDetail, RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import { updateSettings } from '../../data';
import { playback, usePlayback } from '../playback/store';
import { formatElapsed } from './markers';
import { noFocus } from './noFocus';
import { matchRounds, switchRound } from './rounds';

export interface RoundMenuProps {
  round: RoundData;
  match: MatchDetail | null | undefined;
  loading?: boolean;
}

const teamBg = (t: number | undefined) => (t === 0 ? 'bg-team-a' : t === 1 ? 'bg-team-b' : 'bg-slate');

export function RoundMenu({ round, match, loading }: RoundMenuProps) {
  const autoAdvance = usePlayback((s) => s.autoAdvance);
  const rounds = matchRounds(match);
  const toggleAuto = () => {
    const v = !autoAdvance;
    playback.setAutoAdvance(v);
    updateSettings({ playback: { autoAdvance: v } }).catch(() => undefined);
  };
  return (
    <>
      <div
        className="absolute inset-0 z-20"
        data-testid="round-menu-backdrop"
        onPointerDown={() => playback.setRoundMenu(false)}
      />
      <div
        className="absolute bottom-28 right-6 z-30 flex max-h-[60vh] w-[380px] flex-col border border-border border-b-4 border-b-accent bg-bg/95 shadow-2xl"
        data-testid="round-menu"
        data-ready="true"
        data-rounds={rounds.length}
      >
        <header className="flex items-center justify-between border-b border-border px-4 py-2.5">
          <h2 className="font-display text-xl uppercase tracking-wider">Rounds</h2>
          <span className="font-mono text-xs text-muted">{match?.mapName ?? ''}</span>
        </header>
        <div className="flex-1 overflow-y-auto py-1">
          {rounds.length === 0 && (
            <div
              className="px-4 py-3 font-display text-sm uppercase text-muted"
              data-testid="round-menu-empty"
            >
              {loading ? 'Loading rounds…' : 'Round list unavailable'}
            </div>
          )}
          {rounds.map((r) => {
            const current = r.roundIndex === round.roundIndex && match?.matchId === round.matchId;
            return (
              <button
                key={r.roundIndex}
                type="button"
                {...noFocus}
                onClick={() => {
                  playback.setRoundMenu(false);
                  if (!current && match) switchRound({ matchId: match.matchId, roundIndex: r.roundIndex });
                }}
                className={clsx(
                  'relative flex w-full items-center gap-3 px-4 py-2 text-left transition-colors duration-150',
                  current ? 'bg-info' : 'hover:bg-raised',
                )}
                data-testid="round-option"
                data-round-index={r.roundIndex}
                data-current={current ? 'true' : undefined}
              >
                {current && <span className="absolute inset-y-0 left-0 w-1 bg-accent" />}
                <span className="w-20 font-display text-lg uppercase leading-none">
                  Round {r.roundNumber + 1}
                </span>
                <span
                  className={clsx('h-4 w-4 shrink-0', teamBg(r.winnerTeam))}
                  title={r.winnerTeam === undefined ? 'Winner unknown' : `Won by team ${r.winnerTeam + 1}`}
                />
                <span className="font-num text-lg tabular leading-none">
                  <span className="text-team-a">{r.scoresAfter[0]}</span>
                  <span className="text-muted"> – </span>
                  <span className="text-team-b">{r.scoresAfter[1]}</span>
                </span>
                {r.attackerTeam !== undefined && (
                  <span className="flex items-center gap-1 font-display text-xs uppercase text-muted">
                    <span className={clsx('h-2 w-2', teamBg(r.attackerTeam))} />
                    Atk
                  </span>
                )}
                <span className="ml-auto font-mono text-xs text-muted">{formatElapsed(r.durationSec)}</span>
              </button>
            );
          })}
        </div>
        <footer className="flex items-center justify-between border-t border-border px-4 py-2">
          <button
            type="button"
            {...noFocus}
            onClick={toggleAuto}
            className="flex items-center gap-2 font-display text-sm uppercase tracking-wider text-muted hover:text-white"
            data-testid="auto-advance"
            data-on={autoAdvance ? 'true' : undefined}
          >
            <span
              className={clsx(
                'flex h-4 w-4 items-center justify-center border',
                autoAdvance ? 'border-accent bg-accent' : 'border-muted',
              )}
            >
              {autoAdvance && <span className="h-1.5 w-1.5 bg-white" />}
            </span>
            Auto-advance
          </button>
          <span className="font-mono text-xs text-muted">U / Esc to close</span>
        </footer>
      </div>
    </>
  );
}
