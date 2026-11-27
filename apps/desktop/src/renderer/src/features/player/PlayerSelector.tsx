/**
 * Followed-player selector: operator icons per team (team colour strip, digit hotkey, dead = greyed with
 * a skull, DBNO = red strip), followed player outlined. Operators follow swap events via the snapshot.
 */
import type { PlayerSnapshot, RoundData, SceneSnapshot } from '@r6/shared';
import { clsx } from 'clsx';
import { OperatorIcon } from '../../ui';
import { slotKeyLabel, teamSlots } from '../playback/slots';
import { playback } from '../playback/store';
import { SkullGlyph } from './icons';
import { noFocus } from './noFocus';

const ICON = 34;

function PlayerButton({ round, p, followed }: { round: RoundData; p: PlayerSnapshot; followed: boolean }) {
  const key = slotKeyLabel(round, p.index);
  const dead = !p.alive;
  return (
    <button
      type="button"
      {...noFocus}
      onClick={() => playback.follow(p.index)}
      title={`${p.name} · ${p.operator.name ?? p.operator.key ?? '?'}${dead ? ' (dead)' : p.dbno ? ' (down)' : ''}${key ? ` [${key}]` : ''}`}
      className={clsx(
        'relative flex flex-col items-stretch outline-offset-1 transition-transform duration-150 ease-[var(--ease-ui)] hover:-translate-y-0.5',
        followed && 'outline outline-2 outline-white',
      )}
      data-testid={`follow-${p.index}`}
      data-followed={followed ? 'true' : undefined}
      data-dead={dead ? 'true' : undefined}
      data-operator={p.operator.key}
    >
      <OperatorIcon operator={p.operator} size={ICON} team={p.teamIndex} dead={dead} />
      <span
        className={clsx(
          'h-[3px] w-full',
          p.dbno ? 'bg-accent' : dead ? 'bg-slate/60' : p.teamIndex === 0 ? 'bg-team-a' : 'bg-team-b',
        )}
      />
      {key && (
        <span className="absolute left-0 top-0 bg-bg/80 px-[3px] font-num text-[10px] leading-[12px] text-white">
          {key}
        </span>
      )}
      {dead && (
        <span className="absolute inset-0 bottom-[3px] flex items-center justify-center text-white/90">
          <SkullGlyph size={16} />
        </span>
      )}
    </button>
  );
}

export interface PlayerSelectorProps {
  round: RoundData;
  snap: SceneSnapshot;
  followed: number;
}

export function PlayerSelector({ round, snap, followed }: PlayerSelectorProps) {
  const team = (t: 0 | 1) =>
    teamSlots(round, t)
      .map((i) => snap.players[i])
      .filter((p): p is PlayerSnapshot => !!p);
  return (
    <div className="flex items-center gap-3" data-testid="player-selector">
      <div className="flex gap-1">
        {team(0).map((p) => (
          <PlayerButton key={p.index} round={round} p={p} followed={p.index === followed} />
        ))}
      </div>
      <span className="h-8 w-px bg-border" />
      <div className="flex gap-1">
        {team(1).map((p) => (
          <PlayerButton key={p.index} round={round} p={p} followed={p.index === followed} />
        ))}
      </div>
    </div>
  );
}
