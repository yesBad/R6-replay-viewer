/**
 * `<HudLayer/>` (FROZEN props; unit 23 owns internals). SCAFFOLD: top bar (scores, clock / defuser,
 * per-team operator strips), kill feed, first-person card (name, operator, ammo, health), minimap slot.
 * Reads the scene snapshot at UI rate (usePlayback.time).
 */
import type { SceneSnapshot } from '@r6/shared';
import { clsx } from 'clsx';
import { useEffect, useMemo } from 'react';
import { useSettings } from '../../data';
import { markReady } from '../../test/r6test';
import { formatClock, Icon, OperatorIcon } from '../../ui';
import { getSceneAt } from '../playback/scene';
import { usePlayback } from '../playback/store';
import { Minimap } from '../tactical/Minimap';

export interface HudLayerProps {
  className?: string;
}

function TopBar({ snap }: { snap: SceneSnapshot }) {
  const teams = [0, 1].map((t) => snap.players.filter((p) => p.teamIndex === t));
  const defuser = snap.defuser.state === 'planted' || snap.defuser.state === 'defusing';
  return (
    <div
      className="pointer-events-none absolute left-1/2 top-3 flex -translate-x-1/2 items-stretch gap-1"
      data-testid="hud-topbar"
    >
      <div className="flex gap-0.5">
        {teams[0].map((p) => (
          <OperatorIcon key={p.index} operator={p.operator} size={40} team={0} dead={!p.alive} />
        ))}
      </div>
      <div className="flex w-12 items-center justify-center bg-team-a font-num text-3xl font-bold">
        {snap.scores[0]}
      </div>
      <div
        className={clsx(
          'flex w-24 flex-col items-center justify-center bg-overlay font-num text-2xl',
          defuser && 'text-accent',
        )}
        data-testid="hud-clock"
      >
        {defuser && <Icon name="defuserPlanted" size={14} />}
        {formatClock(snap.clock)}
      </div>
      <div className="flex w-12 items-center justify-center bg-team-b font-num text-3xl font-bold">
        {snap.scores[1]}
      </div>
      <div className="flex gap-0.5">
        {teams[1].map((p) => (
          <OperatorIcon key={p.index} operator={p.operator} size={40} team={1} dead={!p.alive} />
        ))}
      </div>
    </div>
  );
}

function KillFeed({ snap }: { snap: SceneSnapshot }) {
  return (
    <div
      className="pointer-events-none absolute right-4 top-20 flex flex-col items-end gap-1"
      data-testid="hud-killfeed"
    >
      {snap.recentKills.map((k) => {
        const killer = k.killer !== undefined ? snap.players[k.killer] : undefined;
        const victim = snap.players[k.victim];
        return (
          <div
            key={`${k.t}-${k.victim}`}
            className="flex items-center gap-2 bg-overlay px-3 py-1 font-display text-lg uppercase"
          >
            {killer && (
              <span className={killer.teamIndex === 0 ? 'text-team-a' : 'text-team-b'}>{killer.name}</span>
            )}
            <Icon name={k.headshot ? 'headshot' : k.teamkill ? 'teamkill' : 'kill'} />
            {victim && (
              <span className={victim.teamIndex === 0 ? 'text-team-a' : 'text-team-b'}>{victim.name}</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PlayerCard({ snap, followed }: { snap: SceneSnapshot; followed: number }) {
  const p = snap.players[followed];
  if (!p) return null;
  return (
    <div
      className="pointer-events-none absolute bottom-24 left-6 flex items-end gap-3"
      data-testid="hud-player"
    >
      <OperatorIcon operator={p.operator} size={64} team={p.teamIndex} dead={!p.alive} />
      <div className="flex flex-col">
        <span className="font-display text-2xl uppercase leading-none">{p.name}</span>
        <span className="font-display text-sm uppercase text-muted">{p.operator.name}</span>
        <div className="mt-1 h-1.5 w-48 bg-border">
          <div
            className={clsx('h-full', p.dbno ? 'bg-accent' : 'bg-white')}
            style={{ width: `${Math.max(0, Math.min(100, (p.hp ?? (p.alive ? 1 : 0)) * 100))}%` }}
          />
        </div>
      </div>
      {p.weapon && (
        <div className="ml-6 flex flex-col items-end">
          <span className="font-num text-3xl leading-none" data-testid="hud-ammo">
            {p.weapon.magazine ?? '–'}
            <span className="text-lg text-muted"> / {p.weapon.reserve ?? '–'}</span>
          </span>
          <span className="font-display text-sm uppercase text-muted">{p.weapon.name}</span>
        </div>
      )}
      {p.viewing && (
        <span className="ml-4 bg-overlay px-2 font-display uppercase text-yellow">Viewing device</span>
      )}
    </div>
  );
}

export function HudLayer({ className }: HudLayerProps) {
  const round = usePlayback((s) => s.round);
  const time = usePlayback((s) => s.time);
  const followed = usePlayback((s) => s.followed);
  const visible = usePlayback((s) => s.hudVisible);
  const mode = usePlayback((s) => s.cameraMode);
  const { settings } = useSettings();
  const el = settings.hud.elements;
  const snap = useMemo(() => (round ? getSceneAt(round, time) : null), [round, time]);
  useEffect(() => {
    markReady('hud', !!snap);
  }, [snap]);
  if (!snap || !visible)
    return <div className="hidden" data-testid="hud" data-ready={snap ? 'true' : undefined} />;
  return (
    <div
      className={clsx('pointer-events-none absolute inset-0', className)}
      data-testid="hud"
      data-ready="true"
    >
      {el.topBar && <TopBar snap={snap} />}
      {el.killFeed && <KillFeed snap={snap} />}
      {el.fpvHud && <PlayerCard snap={snap} followed={followed} />}
      {el.crosshair && (mode === 'fpv' || mode === 'follow3p') && (
        <div className="absolute left-1/2 top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 bg-white/80" />
      )}
      {el.minimap && mode !== 'overhead' && <Minimap className="absolute left-4 top-4" />}
    </div>
  );
}
