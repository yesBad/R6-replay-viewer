/**
 * HUD glyphs. `HudIcon` shows the game's own icon from the extracted asset manifest (via `Icon` from
 * ../../ui) when it exists, else a simple original vector stand-in drawn in `currentColor` so it can take
 * team colours. Also the stance / lean / ADS pictograms of the first-person HUD.
 */
import type { IconKey } from '@r6/shared';
import { memo, type ReactNode } from 'react';
import { useAssetManifest } from '../../data';
import { Icon } from '../../ui';

export type GlyphKey = IconKey | 'timer' | 'objective' | 'target' | 'ads' | 'leanLeft' | 'leanRight';

const S = { fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'square' } as const;

const PATHS: Record<GlyphKey, ReactNode> = {
  kill: (
    <g {...S}>
      <circle cx="12" cy="12" r="6" />
      <path d="M12 2v5M12 17v5M2 12h5M17 12h5" />
    </g>
  ),
  target: (
    <g {...S}>
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3.5" />
      <circle cx="12" cy="12" r="0.6" fill="currentColor" />
    </g>
  ),
  headshot: (
    <g>
      <circle cx="12" cy="9" r="5.5" fill="currentColor" />
      <path d="M5 21c0-4 3-6.5 7-6.5s7 2.5 7 6.5z" fill="currentColor" />
      <circle cx="12" cy="9" r="1.8" fill="#0c0f16" />
    </g>
  ),
  dbno: (
    <g {...S}>
      <path d="M12 3v11M7 9.5l5 5 5-5" />
      <path d="M4 20h16" />
    </g>
  ),
  death: (
    <g {...S} strokeWidth={3}>
      <path d="M5 5l14 14M19 5L5 19" />
    </g>
  ),
  suicide: (
    <g {...S}>
      <circle cx="12" cy="12" r="8" />
      <path d="M8.5 8.5l7 7M15.5 8.5l-7 7" />
    </g>
  ),
  teamkill: (
    <g {...S}>
      <path d="M12 3l9.5 17h-19z" />
      <path d="M12 9.5v5M12 16.8v.4" />
    </g>
  ),
  defuser: (
    <g {...S}>
      <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" />
      <circle cx="12" cy="12" r="3" />
    </g>
  ),
  defuserPlanted: (
    <g>
      <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" fill="currentColor" />
      <circle cx="12" cy="12" r="3.2" fill="#0c0f16" />
    </g>
  ),
  attack: (
    <g>
      <path d="M12 2l6 9h-3.5v11h-5V11H6z" fill="currentColor" />
    </g>
  ),
  defense: (
    <g>
      <path d="M12 2l8.5 3v6.5c0 5-3.6 8.8-8.5 10.5-4.9-1.7-8.5-5.5-8.5-10.5V5z" fill="currentColor" />
    </g>
  ),
  drone: (
    <g {...S}>
      <path d="M7 10h10v5H7z" />
      <circle cx="5" cy="15.5" r="3" />
      <circle cx="19" cy="15.5" r="3" />
      <path d="M12 10V6" />
    </g>
  ),
  camera: (
    <g {...S}>
      <path d="M3 7h13v7H3zM16 9l5-2v7l-5-2" />
      <path d="M8 14v4H5" />
    </g>
  ),
  gadget: (
    <g {...S}>
      <path d="M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z" />
      <path d="M12 8v8M8 12h8" />
    </g>
  ),
  reinforce: (
    <g {...S}>
      <path d="M4 4h16v16H4z" />
      <path d="M4 10h16M4 15h16" />
    </g>
  ),
  score: (
    <g>
      <path
        d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"
        fill="currentColor"
      />
    </g>
  ),
  assist: (
    <g {...S} strokeWidth={2.5}>
      <path d="M12 5v14M5 12h14" />
    </g>
  ),
  ping: (
    <g fill="currentColor">
      <path d="M3 17h3v4H3zM8.5 13h3v8h-3zM14 9h3v12h-3zM19.5 5h3v16h-3z" />
    </g>
  ),
  timer: (
    <g {...S}>
      <circle cx="12" cy="13.5" r="7.5" />
      <path d="M12 13.5V9M9.5 2.5h5M12 2.5V6" />
    </g>
  ),
  objective: (
    <g>
      <path d="M12 2l10 10-10 10L2 12z" fill="currentColor" />
      <path d="M7.5 12.2l3 3 6-6.2" fill="none" stroke="#0c0f16" strokeWidth={2.2} />
    </g>
  ),
  ads: (
    <g {...S}>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 4v4M12 16v4M4 12h4M16 12h4" />
      <circle cx="12" cy="12" r="1" fill="currentColor" />
    </g>
  ),
  leanLeft: <path d="M15 5l-7 7 7 7" {...S} strokeWidth={3} />,
  leanRight: <path d="M9 5l7 7-7 7" {...S} strokeWidth={3} />,
  'roundWin.elimination': null,
  'roundWin.time': null,
  'roundWin.objective': null,
  'roundLoss.elimination': null,
  'roundLoss.time': null,
  'roundLoss.objective': null,
};
// Round-history icons reuse the base shapes.
for (const outcome of ['roundWin', 'roundLoss'] as const) {
  PATHS[`${outcome}.elimination`] = PATHS.target;
  PATHS[`${outcome}.time`] = PATHS.timer;
  PATHS[`${outcome}.objective`] = PATHS.objective;
}

export function Glyph({ name, size = 18, className }: { name: GlyphKey; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      data-glyph={name}
      style={{ flex: 'none' }}
    >
      {PATHS[name]}
    </svg>
  );
}

/** Game icon from the asset manifest when extracted, else the vector glyph. */
export const HudIcon = memo(function HudIcon({
  name,
  size = 18,
  className,
}: {
  name: IconKey;
  size?: number;
  className?: string;
}) {
  const { data: manifest } = useAssetManifest();
  if (manifest?.icons[name]) return <Icon name={name} size={size} className={className} />;
  return <Glyph name={name} size={size} className={className} />;
});

/** Stance pictogram: 0 stand, 1 crouch, 2 prone. */
export function StanceGlyph({ stance, size = 22 }: { stance: 0 | 1 | 2; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" data-glyph={`stance-${stance}`}>
      <g fill="currentColor" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round">
        {stance === 0 && (
          <>
            <circle cx="12" cy="3.5" r="2.4" stroke="none" />
            <path d="M12 7.5v8M12 15.5l-3 6.5M12 15.5l3 6.5M8 10.5l4-1.5 4 1.5" fill="none" />
          </>
        )}
        {stance === 1 && (
          <>
            <circle cx="11" cy="7.5" r="2.4" stroke="none" />
            <path d="M12 11l1.5 5.5h-5l-1.5 5.5M13.5 16.5l3 5.5M8.5 13.5l5-1" fill="none" />
          </>
        )}
        {stance === 2 && (
          <>
            <circle cx="4" cy="15" r="2.4" stroke="none" />
            <path d="M7.5 17h9l5 1.5M9 15l4 1" fill="none" />
          </>
        )}
      </g>
    </svg>
  );
}
