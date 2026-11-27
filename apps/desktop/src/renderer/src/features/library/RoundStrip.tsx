/**
 * Round-by-round outcome strip (OWNER: unit 21): one tile per round with the winner's colour, the
 * perspective team's side (ATK/DEF), the win-reason icon (extracted HUD icon via `<Icon>`, SVG glyph
 * fallback) and the score after the round. Clicking (or Enter/Space on) a tile opens it in the player;
 * ←/→/Home/End move focus between tiles, ← on the first tile returns to the match list.
 */
import { clamp } from '@r6/shared';
import type { KeyboardEvent } from 'react';
import { GameIcon, ReasonGlyph, SideGlyph } from './glyphs';
import { teamColor } from './MatchList';
import { formatDuration, REASON_LABEL, type RoundOutcome } from './model';

export interface RoundStripProps {
  rounds: RoundOutcome[];
  teamNames: [string, string];
  onOpen(roundIndex: number): void;
  /** ← on the first tile. */
  onExit?(): void;
}

function tileLabel(r: RoundOutcome, teamNames: [string, string]): string {
  const parts = [`Round ${r.number}`];
  if (r.winnerTeam !== undefined) parts.push(`${teamNames[r.winnerTeam] || `Team ${r.winnerTeam + 1}`} won`);
  if (r.reason) parts.push(REASON_LABEL[r.reason]);
  if (r.side) parts.push(r.side === 'attack' ? 'attacking' : 'defending');
  parts.push(`${r.scoresAfter[0]}–${r.scoresAfter[1]}`);
  return parts.join(' · ');
}

export function RoundStrip({ rounds, teamNames, onOpen, onExit }: RoundStripProps) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tiles = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-testid="round-button"]')];
    const cur = tiles.indexOf(document.activeElement as HTMLButtonElement);
    if (cur < 0) return;
    let next: number | undefined;
    if (e.key === 'ArrowRight') next = cur + 1;
    else if (e.key === 'ArrowLeft') {
      if (cur === 0 && onExit) {
        e.preventDefault();
        onExit();
        return;
      }
      next = cur - 1;
    } else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tiles.length - 1;
    if (next === undefined) return;
    e.preventDefault();
    tiles[clamp(next, 0, tiles.length - 1)]?.focus();
  };

  if (!rounds.length) return <div className="py-2 text-sm text-slate">No rounds recorded.</div>;
  return (
    <div className="flex flex-wrap gap-1.5" onKeyDown={onKeyDown} data-testid="round-strip">
      {rounds.map((r) => {
        const color = r.winnerTeam === undefined ? '#70808f' : teamColor(r.winnerTeam);
        const label = tileLabel(r, teamNames);
        return (
          <button
            key={r.roundIndex}
            type="button"
            data-testid="round-button"
            data-round={r.roundIndex}
            data-winner={r.winnerTeam}
            data-won={r.won === undefined ? undefined : String(r.won)}
            title={label}
            aria-label={label}
            onClick={() => onOpen(r.roundIndex)}
            className="group relative flex h-[104px] w-[78px] flex-col items-center justify-between overflow-hidden border border-border pt-1.5 pb-2.5 outline-none transition-[background-color,transform] duration-150 ease-in hover:-translate-y-0.5"
            style={{ background: `color-mix(in srgb, ${color} 13%, rgb(21 29 48 / 0.85))` }}
          >
            <span className="flex w-full items-center justify-between px-2">
              <span className="font-num text-[15px] font-bold leading-none text-white tabular">
                {r.number}
              </span>
              {r.side && (
                <span
                  className="flex items-center gap-0.5 font-display text-[10px] font-semibold uppercase leading-none tracking-[0.08em] text-muted"
                  data-testid="round-side"
                >
                  <GameIcon
                    name={r.side === 'attack' ? 'attack' : 'defense'}
                    size={11}
                    fallback={<SideGlyph side={r.side} size={11} />}
                  />
                  {r.side === 'attack' ? 'ATK' : 'DEF'}
                </span>
              )}
            </span>
            <span style={{ color }} className="flex h-8 items-center" data-testid="round-reason">
              <GameIcon
                name={r.reasonIcon}
                size={30}
                fallback={<ReasonGlyph reason={r.reason} size={28} />}
              />
            </span>
            <span className="flex flex-col items-center gap-0.5">
              <span className="font-num text-[15px] font-bold leading-none tabular">
                <span style={{ color: teamColor(0) }}>{r.scoresAfter[0]}</span>
                <span className="px-0.5 text-slate">–</span>
                <span style={{ color: teamColor(1) }}>{r.scoresAfter[1]}</span>
              </span>
              <span className="font-num text-[11px] leading-none text-slate tabular">
                {formatDuration(r.durationSec)}
              </span>
            </span>
            <span className="absolute inset-x-0 bottom-0 h-1" style={{ background: color }} />
            <span className="pointer-events-none absolute inset-0 hidden border border-b-4 border-accent group-hover:block group-focus-visible:block" />
          </button>
        );
      })}
    </div>
  );
}
