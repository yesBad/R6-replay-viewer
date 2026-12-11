/**
 * Kill feed (top right): killer (team colour) · weapon · headshot · victim (team colour) on translucent
 * dark rows, newest at the bottom; rows slide in and fade out over their last second. Team kills get an
 * accent bar and a TK tag; rows involving the followed player are outlined.
 *
 * Unit 150: the weapon is the game's own white silhouette when the round's build has it (./weaponIcons.ts:
 * the replay's weapon hash is the icon's uid), like the in-game feed; its name is the image's alt text and
 * tooltip. The name is shown as text while the icon loads, when it fails, and for replays without weapon
 * hashes (the legacy reader's seasons).
 */
import { clsx } from 'clsx';
import { memo, useState } from 'react';
import { HudIcon } from './glyphs';
import type { FeedPlayer, KillRowModel } from './model';
import { PANEL_BG, teamVar } from './team';
import { useWeaponIcon } from './weaponIcons';

/** Icon height in the 30 px row (the game's icons are 136×48). */
const ICON_H = 24;

function slideIn(el: HTMLElement | null) {
  if (el && typeof el.animate === 'function')
    el.animate(
      [
        { transform: 'translateX(24px)', opacity: 0 },
        { transform: 'none', opacity: 1 },
      ],
      { duration: 180, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
    );
}

function Name({ p }: { p: FeedPlayer }) {
  return (
    <span className="max-w-[190px] truncate" style={{ color: teamVar(p.team) }}>
      {p.name}
    </span>
  );
}

function WeaponText({ name }: { name: string }) {
  return (
    <span className="text-[13px] tracking-[0.12em] text-white/90" data-testid="killfeed-weapon">
      {name}
    </span>
  );
}

const KillRow = memo(function KillRow({
  k,
  reduced,
  build,
}: {
  k: KillRowModel;
  reduced: boolean;
  build: string | undefined;
}) {
  const icon = useWeaponIcon(build, k.weaponHash);
  const [broken, setBroken] = useState<string | null>(null);
  const showIcon = !!icon && broken !== icon.url;
  return (
    <div
      ref={reduced ? undefined : slideIn}
      className={clsx(
        'flex h-[30px] items-center gap-2 px-3 font-display text-[17px] font-semibold uppercase leading-none tracking-wide transition-opacity duration-150',
        k.teamkill && 'border-l-[3px] border-accent',
        k.mine && 'outline outline-1 -outline-offset-1 outline-white/60',
      )}
      style={{ opacity: k.opacity, background: k.mine ? 'rgba(21,29,48,0.85)' : PANEL_BG }}
      data-testid="killfeed-row"
      data-killer={k.killer?.index}
      data-victim={k.victim.index}
      data-headshot={k.headshot ? 'true' : undefined}
      data-teamkill={k.teamkill ? 'true' : undefined}
    >
      {k.killer && <Name p={k.killer} />}
      {k.teamkill && (
        <span className="bg-accent px-1 py-0.5 text-[11px] tracking-[0.15em] text-white">TK</span>
      )}
      {k.suicide ? (
        <HudIcon name="suicide" size={18} className="text-white" />
      ) : icon && showIcon ? (
        <img
          src={icon.url}
          alt={k.weapon ?? 'Weapon'}
          title={k.weapon}
          height={ICON_H}
          width={Math.round((ICON_H * icon.w) / Math.max(1, icon.h))}
          draggable={false}
          className="shrink-0 object-contain"
          onError={() => setBroken(icon.url)}
          data-testid="killfeed-weapon-icon"
          data-weapon={k.weapon}
        />
      ) : k.weapon ? (
        <WeaponText name={k.weapon} />
      ) : (
        <HudIcon name="kill" size={18} className="text-white" />
      )}
      {k.headshot && <HudIcon name="headshot" size={18} className="text-white" />}
      <Name p={k.victim} />
    </div>
  );
});

export const KillFeed = memo(function KillFeed({
  rows,
  reduced,
  build,
}: {
  rows: KillRowModel[];
  reduced: boolean;
  /** The round's game build (`roundBuildKey`): the icons come from it. */
  build?: string;
}) {
  return (
    <div
      className="pointer-events-none absolute right-4 top-4 flex flex-col items-end gap-[3px]"
      data-testid="hud-killfeed"
    >
      {rows.map((k) => (
        <KillRow key={k.id} k={k} reduced={reduced} build={build} />
      ))}
    </div>
  );
});
