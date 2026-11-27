/** Team colour helpers (CSS variables set from settings.ui.teamColors by the app theme). */
import type { TeamIndex } from '@r6/shared';

export function teamVar(team: TeamIndex): string {
  return team === 0 ? 'var(--team-a, #2499ff)' : 'var(--team-b, #f58223)';
}

/** Team colour at `pct`% opacity over transparent. */
export function teamMix(team: TeamIndex, pct: number): string {
  return `color-mix(in srgb, ${teamVar(team)} ${pct}%, transparent)`;
}

/** Translucent dark panel used by every HUD element (Siege X overlay). */
export const PANEL_BG = 'rgba(12, 15, 22, 0.72)';
