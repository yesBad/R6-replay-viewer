/**
 * Caster cards along the bottom (blue left, orange right): operator icon, name, health bar, kills,
 * device / objective status. The followed player's card is expanded and highlighted. Clicking a card
 * follows that player.
 */
import { clsx } from 'clsx';
import { memo } from 'react';
import { OperatorIcon } from '../../ui';
import { playback } from '../playback/store';
import { Glyph, HudIcon } from './glyphs';
import type { CardModel } from './model';
import { PANEL_BG, teamMix, teamVar } from './team';

export function HealthBar({
  frac,
  state,
  className,
  height = 6,
  reduced,
}: {
  frac: number;
  state: CardModel['state'];
  className?: string;
  height?: number;
  reduced?: boolean;
}) {
  return (
    <div
      className={clsx('relative bg-white/15', className)}
      style={{ height }}
      data-testid="health-bar"
      data-state={state}
    >
      <div
        className={clsx(
          'h-full transition-[width] duration-200',
          state === 'dbno' ? 'bg-accent' : 'bg-white',
          state === 'dbno' && !reduced && 'animate-pulse',
        )}
        style={{ width: `${Math.round(frac * 100)}%` }}
      />
    </div>
  );
}

const Card = memo(function Card({ c, reduced }: { c: CardModel; reduced: boolean }) {
  const dead = c.state === 'dead';
  const size = c.followed ? 48 : 40;
  return (
    <button
      type="button"
      onClick={() => playback.follow(c.index)}
      className={clsx(
        'pointer-events-auto relative flex min-w-[64px] items-stretch overflow-hidden text-left transition-transform duration-150',
        c.followed && '-translate-y-1',
        dead && 'opacity-60',
      )}
      style={{
        width: c.followed ? 190 : 144,
        flexShrink: 1,
        background: c.followed ? 'rgba(21,29,48,0.92)' : PANEL_BG,
      }}
      title={`${c.name} · ${c.operator.name ?? ''}`}
      data-testid="caster-card"
      data-player={c.index}
      data-state={c.state}
      data-followed={c.followed ? 'true' : undefined}
    >
      <div className="absolute inset-x-0 top-0 h-[2px]" style={{ background: teamVar(c.team) }} />
      <div
        className="relative flex-none"
        style={{ width: size, height: size, background: teamMix(c.team, 25) }}
      >
        <OperatorIcon operator={c.operator} size={size} team={c.team} dead={dead} />
        {dead && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/40">
            <Glyph name="death" size={20} className="text-accent" />
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 px-2">
        <div className="flex items-center gap-1">
          <span
            className={clsx(
              'min-w-0 flex-1 truncate font-display font-semibold uppercase leading-none',
              c.followed ? 'text-[16px]' : 'text-[13px] tracking-normal',
              dead ? 'text-muted line-through decoration-1' : 'text-white',
            )}
          >
            {c.name}
          </span>
          {c.objective && (
            <HudIcon name="defuser" size={14} className={clsx('text-yellow', !reduced && 'animate-pulse')} />
          )}
          {c.viewing && (
            <HudIcon name={c.viewing === 'drone' ? 'drone' : 'camera'} size={14} className="text-yellow" />
          )}
          {c.kills > 0 && (
            <span
              className="flex items-center gap-0.5 font-num text-[13px] leading-none text-white/90"
              data-testid="card-kills"
            >
              <Glyph name="kill" size={11} />
              {c.kills}
            </span>
          )}
        </div>
        {c.followed && (
          <span className="truncate font-display text-[11px] uppercase leading-none tracking-[0.16em] text-muted">
            {c.operator.name}
          </span>
        )}
        <div className="flex items-center gap-1.5">
          <HealthBar frac={c.hp} state={c.state} className="flex-1" reduced={reduced} />
          {c.followed && (
            <span className="w-7 text-right font-num text-[13px] leading-none tabular text-white/90">
              {c.hpText}
            </span>
          )}
        </div>
      </div>
      {c.followed && <div className="absolute inset-x-0 bottom-0 h-[3px] bg-white" />}
    </button>
  );
});

export const CasterCards = memo(function CasterCards({
  cards,
  bottom,
  reduced,
}: {
  cards: CardModel[];
  bottom: number;
  reduced: boolean;
}) {
  return (
    <div
      className="pointer-events-none absolute inset-x-4 flex items-end justify-between gap-6"
      style={{ bottom }}
      data-testid="hud-castercards"
    >
      {([0, 1] as const).map((team) => (
        <div key={team} className="flex min-w-0 items-end gap-[3px]" data-testid={`hud-cards-${team}`}>
          {cards
            .filter((c) => c.team === team)
            .map((c) => (
              <Card key={c.index} c={c} reduced={reduced} />
            ))}
        </div>
      ))}
    </div>
  );
});
