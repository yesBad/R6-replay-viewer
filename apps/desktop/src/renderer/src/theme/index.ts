/**
 * Theme (FROZEN exports; unit 20 owns internals): design tokens mirrored from index.css for canvas /
 * three.js consumers, team colour CSS variables, and game-font loading from the asset manifest.
 *
 * Visual language: docs/research/ux-style.md §2 (Siege X site stylesheet + in-game menus).
 */
import type { AssetManifest, FontEntry } from '@r6/shared';

export const TOKENS = {
  bg: '#0c0f16',
  raised: '#151d30',
  info: '#0a3550',
  muted: '#b0bac6',
  slate: '#70808f',
  accent: '#ff3d2c',
  yellow: '#ffc113',
  teamA: '#2499ff',
  teamB: '#f58223',
} as const;

/** Extra (non-frozen) tokens: translucent surfaces and hairlines used by the UI kit. */
export const SURFACES = {
  border: 'rgba(176,186,198,0.18)',
  borderStrong: 'rgba(176,186,198,0.35)',
  overlay: 'rgba(12,15,22,0.6)',
  panel: 'rgba(12,15,22,0.72)',
  vignette: 'inset 0 0 150px 100px #151d30',
} as const;

/** UI transition timing from the Siege X site (`.15s ease-in`). */
export const MOTION = { duration: 0.15, ease: [0.4, 0, 1, 1] as const, screen: 0.22 } as const;

/**
 * Team colour swatches offered in the game's Match Replay colour options (ux-style.md §1: red, orange,
 * blue, purple, green, yellow, light blue, pink, white). Blue/orange/yellow are the verified Siege X hex
 * values; the others are hand-picked approximations in the same saturation band.
 */
export const TEAM_SWATCHES: readonly { id: string; name: string; color: string }[] = [
  { id: 'blue', name: 'Blue', color: '#2499FF' },
  { id: 'orange', name: 'Orange', color: '#F58223' },
  { id: 'red', name: 'Red', color: '#E8423A' },
  { id: 'purple', name: 'Purple', color: '#9D5CF6' },
  { id: 'green', name: 'Green', color: '#3CCB6E' },
  { id: 'yellow', name: 'Yellow', color: '#FFC113' },
  { id: 'lightBlue', name: 'Light blue', color: '#6FD6FF' },
  { id: 'pink', name: 'Pink', color: '#FF5FAE' },
  { id: 'white', name: 'White', color: '#F2F4F7' },
];

/** Apply team colours to the CSS variables used by `text-team-a` / `bg-team-b` etc. */
export function applyTeamColors(colors: [string, string]): void {
  const s = document.documentElement.style;
  s.setProperty('--team-a', colors[0]);
  s.setProperty('--team-b', colors[1]);
  s.setProperty('--team-a-ink', readableInk(colors[0]));
  s.setProperty('--team-b-ink', readableInk(colors[1]));
}

/** Parse `#rgb` / `#rrggbb` → [r, g, b] (0..255); undefined for anything else. */
export function parseHex(hex: string): [number, number, number] | undefined {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return undefined;
  const h =
    m[1].length === 3
      ? m[1]
          .split('')
          .map((c) => c + c)
          .join('')
      : m[1];
  return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}

/** WCAG relative luminance (0..1) of a hex colour; 0 when unparseable. */
export function luminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Text colour that reads on top of `hex` (the site uses dark text on its blue). */
export function readableInk(hex: string): string {
  return luminance(hex) > 0.22 ? TOKENS.bg : '#ffffff';
}

/** Same colour (case-insensitive hex compare). */
export function sameColor(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

// ─────────────── hub videos (game install, read-only via r6asset://game/videos/…) ───────────────

/**
 * Hub clips verified in the Y11S3 install (`<game>/videos/ui`, kept across seasons), newest first. Only
 * names known to exist are probed blindly: every 404 from a `<source>` logs a console error.
 */
export const KNOWN_HUB_VIDEOS: readonly string[] = [
  'videos/ui/y11s3_hub_core_playgo.webm',
  'videos/ui/y11s2_hub_core_playgo.webm',
  'videos/ui/y11s1_hub_core_playgo.webm',
  'videos/ui/y10s4_hub_core_playgo.webm',
  'videos/ui/y10s3_hub_core_playgo.webm',
  'videos/ui/y10s2_hub_core_playgo.webm',
];

const SAFE_VIDEO = /^videos\/[\w/.-]+\.webm$/i;

/** Sort key for `y<YY>s<N>_…` names: higher = newer; core hub clips before event/bundle variants. */
function seasonRank(rel: string): number {
  const m = /\/y(\d+)s(\d+)_([^/]+)\.webm$/i.exec(rel);
  if (!m) return -1;
  return Number(m[1]) * 100 + Number(m[2]) * 10 + (/^hub_core/i.test(m[3]) ? 1 : 0);
}

/**
 * Hub background candidates (paths relative to the game dir), best first; the first that loads wins.
 * - `listed`: the install's actual `videos/ui/*.webm` (InstallInfo.hubVideos, when the install service
 *   provides it) → newest season first, so a new season's clip is picked up automatically.
 * - otherwise `preferred` (the last clip that played) then the known names.
 */
export function hubVideoCandidates(preferred?: string, listed?: readonly string[]): string[] {
  const hubs = (listed ?? [])
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => SAFE_VIDEO.test(p) && /^videos\/ui\/[^/]*_hub_[^/]*\.webm$/i.test(p))
    .sort((a, b) => seasonRank(b) - seasonRank(a));
  if (hubs.length) return [...new Set(hubs)];
  const pref = preferred && SAFE_VIDEO.test(preferred) ? [preferred] : [];
  return [...new Set([...pref, ...KNOWN_HUB_VIDEOS])];
}

/** The game's boot logo clip, used as the optional launch intro (`settings.ui.showIntroVideo`). */
export const INTRO_VIDEO = 'videos/bootflow/y10s4_bootflow_logo.webm';

// ─────────────── game fonts ───────────────

const loadedFonts = new Set<string>();

/**
 * Family aliases a game font registers under. The CSS stacks name `Scout`, `ScoutCond`, `ScoutMonoNum`
 * and `ScoutCondMonoNum`; the extractor names fonts from their `name` table, which may contain spaces
 * or a style suffix (e.g. "Scout Cond", "ScoutCond-Bold") — register both spellings.
 */
export function fontFamilyAliases(family: string): string[] {
  const clean = family.trim();
  const compact = clean.replace(/[\s_-]+/g, '').replace(/(Regular|Bold|Italic|Medium|Light|Black)+$/i, '');
  return [...new Set([clean, compact].filter(Boolean))];
}

function fontKey(f: FontEntry, family: string): string {
  return `${family}|${f.weight}|${f.style}|${f.url}`;
}

/** One fetch per font file, shared by all of its family aliases. */
const fontBytes = new Map<string, Promise<ArrayBuffer>>();

function fetchFont(url: string): Promise<ArrayBuffer> {
  let p = fontBytes.get(url);
  if (!p) {
    p = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return r.arrayBuffer();
    });
    p.catch(() => fontBytes.delete(url));
    fontBytes.set(url, p);
  }
  return p;
}

/**
 * Register the game's Scout fonts (extracted locally into the asset cache by unit 07: ScoutCond
 * regular / bold / italic, Scout, ScoutMonoNum, ScoutCondMonoNum…) as FontFaces with the manifest's
 * weight (bold = 700) and style. Each file is fetched once and registered under every alias. The bundled
 * fontsource families (Barlow Condensed / Archivo / IBM Plex Mono) stay as the fallback in the CSS
 * stacks. Safe to call again with a newer manifest: only faces not yet registered are added. Returns the
 * number of faces added.
 */
export async function loadGameFonts(manifest: AssetManifest | null | undefined): Promise<number> {
  if (!manifest?.fonts?.length || typeof FontFace === 'undefined' || typeof document === 'undefined')
    return 0;
  let n = 0;
  await Promise.all(
    manifest.fonts.map(async (f) => {
      const families = fontFamilyAliases(f.family).filter((family) => !loadedFonts.has(fontKey(f, family)));
      if (!families.length) return;
      for (const family of families) loadedFonts.add(fontKey(f, family));
      try {
        const bytes = await fetchFont(f.url);
        for (const family of families) {
          const face = new FontFace(family, bytes, {
            weight: String(f.weight),
            style: f.style,
            display: 'swap',
          });
          await face.load();
          document.fonts.add(face);
          n++;
        }
      } catch (e) {
        for (const family of families) loadedFonts.delete(fontKey(f, family));
        console.warn('[fonts]', f.family, e);
      }
    }),
  );
  if (n) document.documentElement.dataset.gameFonts = 'true';
  return n;
}

/** Test helper: forget registered fonts. */
export function resetGameFontsForTest(): void {
  loadedFonts.clear();
  fontBytes.clear();
}
