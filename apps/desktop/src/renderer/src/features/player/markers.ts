/**
 * Timeline markers for the control bar scrubber: kills, plant / defuse / detonation and the start of
 * the action phase, with tooltip text. Pure (no React) so it is unit-testable.
 */
import type { RoundData, TeamIndex } from '@r6/shared';

export type MarkerKind = 'kill' | 'plant' | 'defuse' | 'detonate' | 'phase';

export interface TimelineMarker {
  /** Stable id within the round (React key). */
  id: number;
  t: number;
  kind: MarkerKind;
  /** Team colour of the acting player (killer, planter, defuser). */
  team?: TeamIndex;
  headshot?: boolean;
  /** Major markers are drawn tall (kills, completed plant/defuse, detonation). */
  major: boolean;
  /** Tooltip title, e.g. "KILL" / "DEFUSER PLANTED". */
  title: string;
  /** Tooltip detail, e.g. "Alpha → Bravo · R4-C · headshot". */
  detail?: string;
}

/** Markers per round, keyed by the player names they were built with (names can be hidden / shown). */
const cache = new WeakMap<RoundData, { names: string; markers: TimelineMarker[] }>();

export function buildMarkers(round: RoundData): TimelineMarker[] {
  const names = round.players.map((p) => p.name).join('\n');
  const hit = cache.get(round);
  if (hit?.names === names) return hit.markers;
  const name = (i: number | undefined) => (i === undefined ? undefined : round.players[i]?.name);
  const team = (i: number | undefined) => (i === undefined ? undefined : round.players[i]?.teamIndex);
  const out: Omit<TimelineMarker, 'id'>[] = [];
  if (round.phases.actionStart !== undefined && round.phases.actionStart > 0) {
    out.push({ t: round.phases.actionStart, kind: 'phase', major: false, title: 'Action phase' });
  }
  for (const e of round.events) {
    if (e.kind === 'kill') {
      const killer = name(e.killer);
      const victim = name(e.victim) ?? 'Unknown';
      const parts = [killer ? `${killer} → ${victim}` : `${victim} died`];
      if (e.weaponName) parts.push(e.weaponName);
      if (e.headshot) parts.push('headshot');
      if (e.teamkill) parts.push('teamkill');
      out.push({
        t: e.t,
        kind: 'kill',
        team: team(e.killer) ?? team(e.victim),
        headshot: e.headshot,
        major: true,
        title: e.teamkill ? 'Team kill' : 'Kill',
        detail: parts.join(' · '),
      });
    } else if (e.kind === 'plant' && e.phase !== 'cancel') {
      const who = name(e.player);
      const where = e.site ? ` · ${e.site}` : '';
      out.push({
        t: e.t,
        kind: 'plant',
        team: team(e.player),
        major: e.phase === 'complete',
        title: e.phase === 'complete' ? 'Defuser planted' : 'Planting',
        detail: who ? `${who}${where}` : where.slice(3) || undefined,
      });
    } else if (e.kind === 'defuse' && e.phase !== 'cancel') {
      out.push({
        t: e.t,
        kind: 'defuse',
        team: team(e.player),
        major: e.phase === 'complete',
        title: e.phase === 'complete' ? 'Defuser disabled' : 'Defusing',
        detail: name(e.player),
      });
    } else if (e.kind === 'detonate') {
      out.push({ t: e.t, kind: 'detonate', major: true, title: 'Defuser detonated' });
    }
  }
  const res = out.sort((a, b) => a.t - b.t).map((m, id) => ({ ...m, id }));
  cache.set(round, { names, markers: res });
  return res;
}

/** Nearest marker within `maxDist` seconds of t (ties → the major one). */
export function nearestMarker(
  markers: TimelineMarker[],
  t: number,
  maxDist: number,
): TimelineMarker | undefined {
  let best: TimelineMarker | undefined;
  let bestD = maxDist;
  for (const m of markers) {
    const d = Math.abs(m.t - t);
    if (d < bestD || (d === bestD && best && !best.major && m.major)) {
      best = m;
      bestD = d;
    }
  }
  return best;
}

/** Elapsed-time format m:ss (floor), used for the timeline. */
export function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec)) return '--:--';
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
