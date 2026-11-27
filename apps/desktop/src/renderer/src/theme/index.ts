/**
 * Theme (FROZEN exports; unit 20 owns internals): design tokens mirrored from index.css for canvas /
 * three.js consumers, team colour CSS variables, and game-font loading from the asset manifest.
 */
import type { AssetManifest } from '@r6/shared';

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

/** Apply team colours to the CSS variables used by `text-team-a` / `bg-team-b` etc. */
export function applyTeamColors(colors: [string, string]): void {
  const s = document.documentElement.style;
  s.setProperty('--team-a', colors[0]);
  s.setProperty('--team-b', colors[1]);
}

let fontsLoaded = false;
/** Register the game's Scout fonts (extracted locally) as FontFaces. No-op when absent. */
export async function loadGameFonts(manifest: AssetManifest | null | undefined): Promise<number> {
  if (fontsLoaded || !manifest?.fonts.length) return 0;
  fontsLoaded = true;
  let n = 0;
  await Promise.all(
    manifest.fonts.map(async (f) => {
      try {
        const face = new FontFace(f.family, `url("${f.url}")`, { weight: String(f.weight), style: f.style });
        await face.load();
        document.fonts.add(face);
        n++;
      } catch (e) {
        console.warn('[fonts]', f.family, e);
      }
    }),
  );
  return n;
}
