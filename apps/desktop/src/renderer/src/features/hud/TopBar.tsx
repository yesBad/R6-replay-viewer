/**
 * Top-centre spectator bar: blue portraits | ATK/DEF + score | round clock (→ defuser countdown) |
 * score + ATK/DEF | orange portraits, with the round number and phase underneath and the round winner
 * banner once the round is decided.
 */
import { clsx } from 'clsx';
import { memo } from 'react';
import { formatClock, OperatorIcon } from '../../ui';
import { Glyph, HudIcon } from './glyphs';
import type { ClockModel, Side, SlotModel, TopBarModel } from './model';
import { PANEL_BG, teamMix, teamVar } from './team';

const SLOT = 46;

const PortraitSlot = memo(function PortraitSlot({ s, reduced }: { s: SlotModel; reduced: boolean }) {
  return (
    <div
      className="relative overflow-hidden"
      style={{ width: SLOT, height: SLOT + 4, background: PANEL_BG }}
      title={`${s.name} · ${s.operator.name ?? ''}`}
      data-testid="hud-slot"
      data-player={s.index}
      data-state={s.state}
      data-followed={s.followed ? 'true' : undefined}
    >
      <div className="absolute inset-x-0 top-0" style={{ height: SLOT, background: teamMix(s.team, 22) }}>
        <OperatorIcon operator={s.operator} size={SLOT} team={s.team} dead={s.state === 'dead'} />
      </div>
      {s.state === 'dead' && (
        <div
          className="absolute inset-x-0 top-0 flex items-center justify-center bg-black/45"
          style={{ height: SLOT }}
        >
          <Glyph name="death" size={22} className="text-accent drop-shadow" />
        </div>
      )}
      {s.state === 'dbno' && (
        <div
          className={clsx(
            'absolute inset-x-0 top-0 flex items-end justify-end p-0.5 ring-2 ring-inset ring-accent',
            !reduced && 'animate-pulse',
          )}
          style={{ height: SLOT, background: 'rgba(255,61,44,0.28)' }}
        >
          <HudIcon name="dbno" size={16} className="text-white" />
        </div>
      )}
      <div
        className="absolute inset-x-0 bottom-0 h-1"
        style={{ background: s.state === 'dead' ? 'rgba(176,186,198,0.35)' : teamVar(s.team) }}
      />
      {s.followed && <div className="absolute inset-x-0 top-0 h-[3px] bg-white" />}
    </div>
  );
});

function SideChip({ side, team }: { side: Side | undefined; team: 0 | 1 }) {
  if (!side) return <div className="w-[60px]" />;
  return (
    <div
      className="flex w-[60px] items-center justify-center gap-1 font-display text-[11px] font-semibold uppercase tracking-[0.18em]"
      style={{ color: teamVar(team) }}
      data-testid={`hud-side-${team}`}
      data-side={side}
    >
      <HudIcon name={side} size={12} />
      {side === 'attack' ? 'ATK' : 'DEF'}
    </div>
  );
}

function ClockBox({ clock, reduced }: { clock: ClockModel; reduced: boolean }) {
  const bomb = clock.mode === 'defuser' || clock.mode === 'defusing';
  const done = clock.mode === 'defused' || clock.mode === 'detonated';
  return (
    <div
      className={clsx('flex w-[120px] items-center justify-center gap-1.5', bomb && 'bg-accent')}
      style={bomb ? undefined : { background: PANEL_BG }}
      data-testid="hud-clock"
      data-mode={clock.mode}
    >
      {(bomb || done || clock.mode === 'planting') && (
        <HudIcon
          name={bomb ? 'defuserPlanted' : 'defuser'}
          size={20}
          className={clsx(
            bomb ? 'text-white' : clock.mode === 'planting' ? 'text-yellow' : 'text-muted',
            bomb && clock.urgent && !reduced && 'animate-pulse',
          )}
        />
      )}
      <span
        className={clsx(
          'font-num text-[34px] font-bold leading-none tabular',
          clock.urgent && !bomb && 'text-accent',
          clock.mode === 'prep' && 'text-muted',
          done && 'text-muted',
        )}
        data-testid="hud-clock-text"
      >
        {formatClock(clock.seconds)}
      </span>
    </div>
  );
}

function ScoreBox({ team, score }: { team: 0 | 1; score: number }) {
  return (
    <div
      className="flex w-[60px] items-center justify-center font-num text-[36px] font-bold leading-none text-white"
      style={{ background: teamVar(team), textShadow: '0 1px 2px rgba(0,0,0,0.35)' }}
      data-testid={`hud-score-${team}`}
    >
      {score}
    </div>
  );
}

export const TopBar = memo(function TopBar({ m, reduced }: { m: TopBarModel; reduced: boolean }) {
  const label = m.clock.label;
  const bombLabel = m.clock.mode === 'defuser' || m.clock.mode === 'defusing';
  return (
    <div
      className="pointer-events-none absolute left-1/2 top-3 flex -translate-x-1/2 flex-col items-center"
      data-testid="hud-topbar"
    >
      <div className="flex items-start gap-[3px]">
        <div className="flex gap-[2px]" data-testid="hud-team-0">
          {m.teams[0].map((s) => (
            <PortraitSlot key={s.index} s={s} reduced={reduced} />
          ))}
        </div>
        <div className="mx-[3px] flex flex-col">
          <div className="flex h-[50px] gap-[2px]">
            <ScoreBox team={0} score={m.scores[0]} />
            <ClockBox clock={m.clock} reduced={reduced} />
            <ScoreBox team={1} score={m.scores[1]} />
          </div>
          <div className="mt-[2px] flex h-[18px] gap-[2px]" style={{ background: PANEL_BG }}>
            <SideChip side={m.sides[0]} team={0} />
            <div
              className="flex w-[120px] items-center justify-center font-display text-[11px] font-semibold uppercase tracking-[0.22em] text-muted"
              data-testid="hud-round"
            >
              {m.round}
            </div>
            <SideChip side={m.sides[1]} team={1} />
          </div>
        </div>
        <div className="flex gap-[2px]" data-testid="hud-team-1">
          {m.teams[1].map((s) => (
            <PortraitSlot key={s.index} s={s} reduced={reduced} />
          ))}
        </div>
      </div>
      {label && !m.winner && (
        <div
          className={clsx(
            'mt-1 px-3 py-0.5 font-display text-[13px] font-semibold uppercase tracking-[0.2em]',
            bombLabel ? 'text-accent' : m.clock.mode === 'planting' ? 'text-yellow' : 'text-muted',
          )}
          style={{ background: PANEL_BG }}
          data-testid="hud-phase"
        >
          {label}
        </div>
      )}
      {m.winner && (
        <div className="mt-2 flex items-stretch" data-testid="hud-winner">
          <div
            className="flex items-center px-4 font-display text-[22px] font-bold uppercase tracking-wider text-white"
            style={{ background: teamVar(m.winner.team) }}
          >
            {m.winner.name} wins
          </div>
          {m.winner.reason && (
            <div
              className="flex items-center px-3 font-display text-[14px] font-semibold uppercase tracking-[0.16em] text-muted"
              style={{ background: PANEL_BG }}
            >
              {m.winner.reason}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
