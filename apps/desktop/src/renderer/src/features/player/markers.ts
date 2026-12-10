/**
 * Timeline markers for the control bar scrubber: kills, DBNOs, plant / defuse / detonation, the start of
 * the action phase and gadget deployments, with tooltip text. Event navigation (previous / next event,
 * marker clicks) lands MARKER_LEAD_S before the event. Pure (no React) so it is unit-testable.
 */
import type { RoundData, TeamIndex } from '@r6/shared';

export type MarkerKind = 'kill' | 'dbno' | 'plant' | 'defuse' | 'detonate' | 'phase' | 'gadget';

export interface TimelineMarker {
  /** Stable id within the round (React key). */
  id: number;
  t: number;
  kind: MarkerKind;
  /** Team colour of the acting player (killer, downer, planter, defuser, gadget owner). */
  team?: TeamIndex;
  headshot?: boolean;
  /** Major markers are drawn tall (kills, completed plant/defuse, detonation). */
  major: boolean;
  /** Tooltip title, e.g. "KILL" / "DEFUSER PLANTED". */
  title: string;
  /** Tooltip detail, e.g. "Alpha → Bravo · R4-C · headshot". */
  detail?: string;
}

/** Event jumps (marker click, previous / next event) land this many seconds before the event. */
export const MARKER_LEAD_S = 2;
/** "Previous event" within this many seconds after a jump target goes to the event before it. */
export const PREV_GRACE_S = 1;

/** Gadget deployments are many (17–31 per real round, mostly unnamed): a low lane, skipped by
 * previous / next event and by the hover snap when another marker is in reach. They take a click (unit 150)
 * only from their own lane below the track, so a click on the line next to one still seeks there. */
export function isNavigable(m: TimelineMarker): boolean {
  return m.kind !== 'gadget';
}

/** Markers per round, keyed by the player names they were built with (names can be hidden / shown). */
const cache = new WeakMap<RoundData, { names: string; markers: TimelineMarker[] }>();

const GADGET_NAME: Record<string, string> = {
  drone: 'Drone',
  black_eye: 'Black Eye',
  security_camera: 'Camera',
};
const DEVICE_KIND_NAME: Record<string, string> = {
  drone: 'Drone',
  blackEye: 'Black Eye',
  camera: 'Camera',
};

function gadgetLabel(round: RoundData, gadget: string | undefined, entityId: string | undefined): string {
  if (gadget)
    return GADGET_NAME[gadget] ?? gadget.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const dev = entityId === undefined ? undefined : round.devices.find((d) => d.entityId === entityId);
  return (dev && DEVICE_KIND_NAME[dev.kind]) ?? 'Gadget';
}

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
    } else if (e.kind === 'dbno') {
      const by = name(e.by);
      const victim = name(e.victim) ?? 'Unknown';
      out.push({
        t: e.t,
        kind: 'dbno',
        team: team(e.by) ?? team(e.victim),
        major: false,
        title: 'Down',
        detail: by ? `${by} → ${victim}` : `${victim} down`,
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
    } else if (e.kind === 'gadget' && e.action === 'deploy' && e.gadget !== 'defuser') {
      // the defuser's own deploy is the plant marker
      out.push({
        t: e.t,
        kind: 'gadget',
        team: team(e.player),
        major: false,
        title: `${gadgetLabel(round, e.gadget, e.entityId)} deployed`,
        detail: name(e.player),
      });
    }
  }
  const res = out.sort((a, b) => a.t - b.t).map((m, id) => ({ ...m, id }));
  cache.set(round, { names, markers: res });
  return res;
}

/** Index of the first marker with t ≥ x (markers sorted by t). */
function lowerBound(markers: readonly TimelineMarker[], x: number): number {
  let lo = 0;
  let hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (markers[mid].t < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Nearest marker within `maxDist` seconds of t (binary search; markers sorted by t). Event markers win
 * over gadget markers in reach; ties → the major one. `gadgets` false: event markers only (the pointer is
 * on the track, not in the gadget lane).
 */
export function nearestMarker(
  markers: readonly TimelineMarker[],
  t: number,
  maxDist: number,
  gadgets = true,
): TimelineMarker | undefined {
  let best: TimelineMarker | undefined;
  let bestD = maxDist;
  let bestNav = false;
  for (let i = lowerBound(markers, t - maxDist); i < markers.length; i++) {
    const m = markers[i];
    if (m.t > t + maxDist) break;
    const d = Math.abs(m.t - t);
    if (d > maxDist) continue;
    const nav = isNavigable(m);
    if (!nav && !gadgets) continue;
    if (best && bestNav && !nav) continue;
    const better = !best || (nav && !bestNav) || d < bestD || (d === bestD && !best.major && m.major);
    if (better) {
      best = m;
      bestD = d;
      bestNav = nav;
    }
  }
  return best;
}

/** Where an event jump lands for a marker: MARKER_LEAD_S before it, not before 0. */
export function markerJumpTime(m: TimelineMarker): number {
  return Math.max(0, m.t - MARKER_LEAD_S);
}

/**
 * Jump target of the previous (dir < 0) or next (dir > 0) navigable marker from t. Jump targets are
 * m.t − MARKER_LEAD_S (≥ 0), non-decreasing along the sorted markers.
 *   next      the first target after t. An event less than MARKER_LEAD_S ahead has its target behind t,
 *             so it counts as the current one and is passed (play on to see it).
 *   previous  the current event is the last one whose target is at or before t: more than
 *             PREV_GRACE_S into it, restart it; within that, the event before it (so pressing again
 *             right after a jump steps back one event, even when two events are close together).
 * Undefined when there is none.
 */
export function adjacentEventTime(
  markers: readonly TimelineMarker[],
  t: number,
  dir: number,
): number | undefined {
  const eps = 1e-3;
  if (dir > 0) {
    for (let i = lowerBound(markers, t + MARKER_LEAD_S + eps); i < markers.length; i++) {
      const m = markers[i];
      if (!isNavigable(m)) continue;
      const j = markerJumpTime(m);
      if (j > t + eps) return j;
    }
    return undefined;
  }
  // the current event: the last navigable marker with target ≤ t (m.t ≤ t + lead)
  let i = lowerBound(markers, t + MARKER_LEAD_S + eps) - 1;
  while (i >= 0 && !isNavigable(markers[i])) i--;
  if (i < 0) return undefined;
  const cur = markerJumpTime(markers[i]);
  if (t - cur > PREV_GRACE_S) return cur;
  for (i--; i >= 0; i--) {
    const m = markers[i];
    if (!isNavigable(m)) continue;
    const j = markerJumpTime(m);
    if (j < cur - eps) return j;
  }
  return undefined;
}

/** Elapsed-time format m:ss (floor), used for the timeline. */
export function formatElapsed(sec: number): string {
  if (!Number.isFinite(sec)) return '--:--';
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
