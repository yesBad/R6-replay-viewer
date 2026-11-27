/**
 * Original placeholder glyphs (SVG strings, browser-safe) shown until the game's own operator icons and
 * map art are extracted. OWNER: unit 06. Style follows docs/research/ux-style.md: hard edges, dark
 * panels, Siege X accent. Nothing here is derived from game or third-party artwork.
 */
import type { OperatorRef } from '@r6/shared';
import { mapByKey, mapByWorldId } from './maps';
import { findOperator, isSideUnknown, operatorByKey, operatorKeyFromName } from './operators';

const C = {
  bg: '#0C0F16',
  raised: '#151D30',
  muted: '#B0BAC6',
  slate: '#70808F',
  accent: '#FF3D2C',
  attacker: '#F58223',
  defender: '#2499FF',
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** FNV-1a 32-bit hash of a string (stable seed for per-key variation). */
export function hashKey(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function rng(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

/** Up to two initials: "SOLID SNAKE" → "SS", "THERMITE" → "TH". */
export function initials(name: string): string {
  const words = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .split(/[^A-Z0-9Ø]+/)
    .filter(Boolean);
  if (!words.length) return '?';
  if (words.length > 1) return words[0][0] + words[1][0];
  return words[0].slice(0, 2);
}

export interface GlyphOptions {
  /** Pixel size of the square (operator) / width (map). Default 64 / 320. */
  size?: number;
  /** Override the side/accent colour (e.g. the team colour). */
  color?: string;
  /** Grey the glyph out (dead player). */
  dim?: boolean;
}

/**
 * Operator placeholder: a square badge with the operator's initials, a side marker (attacker: chevron,
 * defender: shield notch) and a thin bar whose hue is stable per operator.
 */
export function operatorGlyphSvg(op: OperatorRef | string, opts: GlyphOptions = {}): string {
  // lookup only: rendering a glyph must never register operators (unlike resolveOperator)
  const ref: OperatorRef = typeof op === 'string' ? (operatorByKey(op) ? { key: op } : { name: op }) : op;
  const info = findOperator(ref);
  const key = info?.key ?? ref.key ?? (ref.name ? operatorKeyFromName(ref.name) : 'unknown');
  const name = ref.name ?? info?.name ?? key;
  const side = ref.side ?? (info && !isSideUnknown(info.key) ? info.side : undefined);
  const size = opts.size ?? 64;
  const sideColor =
    opts.color ?? (side === 'attacker' ? C.attacker : side === 'defender' ? C.defender : C.slate);
  const hue = hashKey(key) % 360;
  const text = esc(initials(name));
  const marker =
    side === 'attacker'
      ? `<path d="M44 10 L54 4 L54 12 L44 18 Z" fill="${sideColor}"/>`
      : side === 'defender'
        ? `<path d="M46 5 H56 V12 L51 17 L46 12 Z" fill="${sideColor}"/>`
        : '';
  const dim = opts.dim ? ' opacity="0.45" filter="grayscale(1)"' : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${esc(name)}">` +
    `<g${dim}>` +
    `<rect x="1" y="1" width="62" height="62" fill="${C.raised}" stroke="${sideColor}" stroke-width="2"/>` +
    `<rect x="2" y="56" width="60" height="6" fill="hsl(${hue} 70% 55%)"/>` +
    `<path d="M2 2 H22 L2 22 Z" fill="${C.bg}" opacity="0.6"/>` +
    marker +
    `<text x="32" y="43" text-anchor="middle" font-family="'Barlow Condensed','Roboto Condensed',Arial Narrow,sans-serif" font-weight="700" font-size="28" letter-spacing="1" fill="#F2F4F7">${text}</text>` +
    `</g></svg>`
  );
}

/**
 * Map placeholder (16:9): a stylised blueprint — deterministic room grid seeded by the map key — with
 * the map name and an accent bar.
 */
export function mapGlyphSvg(map: string, opts: GlyphOptions = {}): string {
  const info = mapByKey(map) ?? mapByWorldId(map);
  const key = info?.key ?? map;
  const name = (info?.name ?? (map ? `Map ${map}` : 'Unknown map')).toUpperCase();
  const w = opts.size ?? 320;
  const h = Math.round((w * 9) / 16);
  const r = rng(hashKey(key));
  const rooms: string[] = [];
  // building footprint
  const bx = 150 + r() * 30;
  const by = 18 + r() * 10;
  const bw = 120 + r() * 30;
  const bh = 110 + r() * 20;
  rooms.push(
    `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" fill="none" stroke="${C.muted}" stroke-opacity="0.55" stroke-width="1.5"/>`,
  );
  // recursive split into rooms
  const split = (x: number, y: number, rw: number, rh: number, depth: number) => {
    if (depth === 0 || rw < 26 || rh < 22) {
      rooms.push(
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${rw.toFixed(1)}" height="${rh.toFixed(1)}" fill="${C.muted}" fill-opacity="${(0.03 + r() * 0.06).toFixed(3)}" stroke="${C.muted}" stroke-opacity="0.28" stroke-width="0.8"/>`,
      );
      return;
    }
    const t = 0.35 + r() * 0.3;
    if (rw > rh) {
      split(x, y, rw * t, rh, depth - 1);
      split(x + rw * t, y, rw * (1 - t), rh, depth - 1);
    } else {
      split(x, y, rw, rh * t, depth - 1);
      split(x, y + rh * t, rw, rh * (1 - t), depth - 1);
    }
  };
  split(bx, by, bw, bh, 4);
  // two objective markers
  for (let i = 0; i < 2; i++) {
    const ox = bx + 15 + r() * (bw - 30);
    const oy = by + 15 + r() * (bh - 30);
    rooms.push(
      `<path d="M${ox.toFixed(1)} ${(oy - 5).toFixed(1)} l5 5 l-5 5 l-5 -5 Z" fill="#FFC113" fill-opacity="0.8"/>`,
    );
  }
  const accent = opts.color ?? C.accent;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 320 180" role="img" aria-label="${esc(name)}">` +
    `<rect width="320" height="180" fill="${C.bg}"/>` +
    `<g stroke="${C.slate}" stroke-opacity="0.12" stroke-width="0.5">` +
    Array.from({ length: 15 }, (_, i) => `<path d="M${i * 22 + 8} 0 V180"/>`).join('') +
    Array.from({ length: 8 }, (_, i) => `<path d="M0 ${i * 22 + 8} H320"/>`).join('') +
    `</g>` +
    rooms.join('') +
    `<rect x="0" y="134" width="320" height="46" fill="${C.raised}" fill-opacity="0.85"/>` +
    `<rect x="0" y="134" width="5" height="46" fill="${accent}"/>` +
    `<text x="16" y="166" font-family="'Barlow Condensed','Roboto Condensed',Arial Narrow,sans-serif" font-weight="700" font-size="26" letter-spacing="1" fill="#F2F4F7">${esc(name)}</text>` +
    `</svg>`
  );
}

/** `data:` URL for an SVG string (usable as `<img src>` or a CSS background). */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
