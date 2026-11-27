/**
 * Fallback HUD pictograms (original, geometric; 24×24, `currentColor`). Used by `<Icon/>` until the
 * game's own icons are extracted into the asset manifest. Paths with holes use `fillRule="evenodd"`.
 */
import type { IconKey } from '@r6/shared';
import type { ReactElement } from 'react';

const ring = (cx: number, cy: number, r: number, w: number) =>
  `M${cx} ${cy - r}a${r} ${r} 0 1 0 0 ${2 * r}a${r} ${r} 0 1 0 0 ${-2 * r}Z` +
  `M${cx} ${cy - r + w}a${r - w} ${r - w} 0 1 1 0 ${2 * (r - w)}a${r - w} ${r - w} 0 1 1 0 ${-2 * (r - w)}Z`;

const TARGET = `${ring(12, 12, 9, 2)}M10.5 10.5h3v3h-3Z`;
const HOURGLASS = 'M6 2h12v2.2L13.6 12l4.4 7.8V22H6v-2.2L10.4 12 6 4.2Z M9 4.5l3 5.2 3-5.2Z';
const DIAMOND_TICK = 'M12 1.5 22.5 12 12 22.5 1.5 12Z M7.6 12.1l1.5-1.5 2 2 4.1-4.1 1.5 1.5-5.6 5.6Z';
const X = 'M5 3.5l7 7 7-7L20.5 5l-7 7 7 7-1.5 1.5-7-7-7 7L3.5 19l7-7-7-7Z';

const PATHS: Record<IconKey, string> = {
  headshot: `${ring(12, 12, 8, 1.8)}M11 1h2v6h-2Z M11 17h2v6h-2Z M1 11h6v2H1Z M17 11h6v2h-6Z M10.6 10.6h2.8v2.8h-2.8Z`,
  kill: X,
  dbno: 'M11 2.5h2v11.3l3.6-3.6 1.4 1.4-6 6-6-6 1.4-1.4 3.6 3.6Z M5 19h14v2.5H5Z',
  death:
    'M12 2.5c-4.7 0-8 3.2-8 7.5 0 2.6 1.2 4.6 3 5.8v4.7h10v-4.7c1.8-1.2 3-3.2 3-5.8 0-4.3-3.3-7.5-8-7.5Z M8 9h3.2v3.2H8Z M12.8 9H16v3.2h-3.2Z M10.6 17h1v2.5h-1Z M12.4 17h1v2.5h-1Z',
  defuser:
    'M5 8h14v13H5Z M7.5 10.5h9v4h-9Z M13.5 2.5h2V8h-2Z M8 16.5h2v2H8Z M11 16.5h2v2h-2Z M14 16.5h2v2h-2Z',
  defuserPlanted:
    'M5 9h14v12H5Z M7.5 11.5h9v3.5h-9Z M11 3h2v6h-2Z M6.3 3.7l1.4-1.4 2.1 2.1-1.4 1.4Z M17.7 3.7l-1.4-1.4-2.1 2.1 1.4 1.4Z',
  attack: 'M12 1.5 20.5 12H15v10.5H9V12H3.5Z',
  defense:
    'M12 1.5 20.5 4.8v6.4c0 5.3-3.6 9.6-8.5 11.3-4.9-1.7-8.5-6-8.5-11.3V4.8Z M12 5.2v13.6c2.9-1.4 5-4.3 5-7.8V7.2Z',
  'roundWin.elimination': TARGET,
  'roundWin.time': HOURGLASS,
  'roundWin.objective': DIAMOND_TICK,
  'roundLoss.elimination': TARGET,
  'roundLoss.time': HOURGLASS,
  'roundLoss.objective': DIAMOND_TICK,
  drone: `M3 7h18v6.5H3Z M14 9h4v2.5h-4Z ${ring(7, 17.5, 3.2, 1.4)} ${ring(17, 17.5, 3.2, 1.4)}`,
  camera: 'M2 6h14l3.5 3.5V14H2Z M19.5 10 22.5 8.5v6.2l-3-1.5Z M7.5 14h3v3.5h5V20H7.5Z M4.5 8.5h3v2.5h-3Z',
  gadget: 'M12 1.8 20.8 6.9v10.2L12 22.2l-8.8-5.1V6.9Z M12 6.5 7.3 9.2v5.6l4.7 2.7 4.7-2.7V9.2Z',
  reinforce: 'M3 3h18v18H3Z M6 5.5v13h2.2v-13Z M10.9 5.5v13h2.2v-13Z M15.8 5.5v13H18v-13Z',
  score: 'M12 1.8l3.1 6.5 7.1.9-5.2 4.9 1.3 7.1L12 17.8l-6.3 3.4 1.3-7.1-5.2-4.9 7.1-.9Z',
  assist: 'M9.8 3h4.4v6.8H21v4.4h-6.8V21H9.8v-6.8H3V9.8h6.8Z',
  ping: 'M2.5 17h3.5v4.5H2.5Z M8 13h3.5v8.5H8Z M13.5 8.5H17v13h-3.5Z M19 4h3.5v17.5H19Z',
  teamkill: `${ring(12, 12, 10, 1.8)}M7.6 6.2 12 10.6l4.4-4.4 1.4 1.4-4.4 4.4 4.4 4.4-1.4 1.4-4.4-4.4-4.4 4.4-1.4-1.4 4.4-4.4-4.4-4.4Z`,
  suicide: `${ring(12, 12, 10, 2)}M5.6 7 7 5.6 18.4 17 17 18.4Z`,
};

export function Glyph({ name, size, title }: { name: IconKey; size: number; title?: string }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
      role="img"
      aria-label={title ?? name}
      data-icon={name}
    >
      <path d={PATHS[name] ?? X} />
    </svg>
  );
}

export const GLYPH_KEYS = Object.keys(PATHS) as IconKey[];
