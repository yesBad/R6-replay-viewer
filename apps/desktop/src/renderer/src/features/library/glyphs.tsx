/**
 * Library glyphs (OWNER: unit 21). Inline-SVG stand-ins used until the game's own UI art is extracted:
 * map art (a deterministic blueprint floor plan per map), round-win reasons and attack/defence sides.
 * Every glyph draws with `currentColor` so callers tint it with team / accent colours.
 * `GameIcon` prefers the extracted HUD icon (`<Icon>` from the UI kit) when the manifest has it.
 */
import { crc32, type IconKey, mulberry32 } from '@r6/shared';
import { clsx } from 'clsx';
import type { ReactNode } from 'react';
import { useAssetManifest } from '../../data';
import { Icon } from '../../ui';
import type { WinReason } from './model';

/** Extracted game icon when available, otherwise `fallback`. */
export function GameIcon({
  name,
  size = 20,
  fallback,
  className,
}: {
  name: IconKey | undefined;
  size?: number;
  fallback: ReactNode;
  className?: string;
}) {
  const { data: manifest } = useAssetManifest();
  if (name && manifest?.icons[name]) return <Icon name={name} size={size} className={className} />;
  return <>{fallback}</>;
}

interface GlyphProps {
  size?: number;
  className?: string;
}

function Svg({ size = 20, className, children, label }: GlyphProps & { children: ReactNode; label: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={clsx('shrink-0', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="square"
      role="img"
      aria-label={label}
    >
      {children}
    </svg>
  );
}

/** Round history icons: elimination = target, time = timer, objective = diamond with a tick. */
export function ReasonGlyph({ reason, ...p }: GlyphProps & { reason: WinReason | undefined }) {
  switch (reason) {
    case 'elimination':
      return (
        <Svg {...p} label="elimination">
          <circle cx="12" cy="12" r="7" />
          <path d="M12 2v6M12 16v6M2 12h6M16 12h6" />
        </Svg>
      );
    case 'time':
      return (
        <Svg {...p} label="time">
          <circle cx="12" cy="13.5" r="7.5" />
          <path d="M12 13.5V9M9 2.5h6M12 2.5V6" />
        </Svg>
      );
    case 'defuse':
    case 'detonate':
      return (
        <Svg {...p} label="objective">
          <path d="M12 2.5 21.5 12 12 21.5 2.5 12Z" />
          <path d="m8 12 3 3 5-6" />
        </Svg>
      );
    case 'surrender':
      return (
        <Svg {...p} label="surrender">
          <path d="M6 22V3M6 4h12l-3 4.5 3 4.5H6" />
        </Svg>
      );
    default:
      return (
        <Svg {...p} label="round over">
          <path d="M5 5h14v14H5Z" />
        </Svg>
      );
  }
}

/** Attack = breaching charge chevrons, defence = shield. */
export function SideGlyph({ side, ...p }: GlyphProps & { side: 'attack' | 'defense' }) {
  return side === 'attack' ? (
    <Svg {...p} label="attack">
      <path d="m4 18 8-8 8 8M4 11l8-8 8 8" />
    </Svg>
  ) : (
    <Svg {...p} label="defense">
      <path d="M12 2.5 20 5.5v6c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10v-6Z" />
    </Svg>
  );
}

// ─────────────── map glyph ───────────────

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Binary-space-partition a building footprint into rooms (deterministic per seed). */
export function floorPlan(seed: string): { outline: Rect; rooms: Rect[]; sites: Rect[] } {
  const r = mulberry32(crc32(seed || 'map'));
  const w = 92 + Math.round(r() * 28);
  const h = 48 + Math.round(r() * 16);
  const outline = { x: Math.round((160 - w) / 2), y: Math.round((90 - h) / 2), w, h };
  const rooms: Rect[] = [];
  const split = (rect: Rect, depth: number) => {
    const vertical = rect.w / rect.h > 1.2 ? true : rect.h / rect.w > 1.2 ? false : r() < 0.5;
    const span = vertical ? rect.w : rect.h;
    if (depth >= 4 || span < 22 || (depth >= 2 && r() < 0.25)) {
      rooms.push(rect);
      return;
    }
    const cut = Math.round(span * (0.35 + r() * 0.3));
    if (vertical) {
      split({ x: rect.x, y: rect.y, w: cut, h: rect.h }, depth + 1);
      split({ x: rect.x + cut, y: rect.y, w: rect.w - cut, h: rect.h }, depth + 1);
    } else {
      split({ x: rect.x, y: rect.y, w: rect.w, h: cut }, depth + 1);
      split({ x: rect.x, y: rect.y + cut, w: rect.w, h: rect.h - cut }, depth + 1);
    }
  };
  split(outline, 0);
  const ranked = [...rooms].sort((a, b) => b.w * b.h - a.w * a.h);
  const sites = ranked.slice(0, 2).map((s) => ({ x: s.x + s.w / 2 - 3, y: s.y + s.h / 2 - 3, w: 6, h: 6 }));
  return { outline, rooms, sites };
}

/**
 * Map-art fallback: a blueprint-style floor plan unique to the map (no game art needed). Fills its box
 * (`preserveAspectRatio="xMidYMid slice"`).
 */
export function MapGlyph({ seed, className }: { seed: string; className?: string }) {
  const { outline, rooms, sites } = floorPlan(seed);
  const gid = `mg-${(crc32(seed) >>> 0).toString(36)}`;
  return (
    <svg
      viewBox="0 0 160 90"
      preserveAspectRatio="xMidYMid slice"
      className={clsx('h-full w-full', className)}
      role="img"
      aria-label="map plan"
      data-testid="map-glyph"
    >
      <defs>
        <linearGradient id={`${gid}-bg`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#1b2740" />
          <stop offset="1" stopColor="#0c0f16" />
        </linearGradient>
        <pattern id={`${gid}-grid`} width="8" height="8" patternUnits="userSpaceOnUse">
          <path d="M8 0H0V8" fill="none" stroke="#b0bac6" strokeOpacity="0.07" strokeWidth="0.5" />
        </pattern>
      </defs>
      <rect width="160" height="90" fill={`url(#${gid}-bg)`} />
      <rect width="160" height="90" fill={`url(#${gid}-grid)`} />
      <g fill="none" stroke="#b0bac6" strokeOpacity="0.38" strokeWidth="0.75">
        {rooms.map((q) => (
          <rect key={`${q.x}-${q.y}`} x={q.x} y={q.y} width={q.w} height={q.h} />
        ))}
      </g>
      <rect
        x={outline.x}
        y={outline.y}
        width={outline.w}
        height={outline.h}
        fill="none"
        stroke="#b0bac6"
        strokeOpacity="0.7"
        strokeWidth="1.5"
      />
      {sites.map((s, i) => (
        <rect
          key={`${s.x}-${s.y}`}
          x={s.x}
          y={s.y}
          width={s.w}
          height={s.h}
          fill={i === 0 ? '#ff3d2c' : '#ffc113'}
          fillOpacity="0.85"
          transform={`rotate(45 ${s.x + s.w / 2} ${s.y + s.h / 2})`}
        />
      ))}
    </svg>
  );
}
