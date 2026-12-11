/**
 * Opt-in "show with the current layout" for a replay on an older map layout (unit 140,
 * docs/units/140-older-maps.md). The installed game holds only a map's current World; a round recorded on an
 * older one (Y10S4 Coastline, …) has no map unless its season's files are downloaded. When the user picks it on
 * the loading screen, `loadMapScene` builds the same map's current World instead, under the round's own world
 * id (loading stages and the map system keep keying on the replay's World).
 *
 * Never chosen by default. The choice lasts for this session, per older World (the other rounds of the match
 * use it too); restarting the app forgets it.
 */
import { olderLayout } from '@r6/game-data';

const chosen = new Set<string>();
const listeners = new Set<() => void>();

/** The current World to show for `worldId` when the user chose it; undefined otherwise. */
export function currentLayoutFor(worldId: string | undefined): string | undefined {
  if (!worldId || !chosen.has(worldId)) return undefined;
  return olderLayout(worldId)?.currentWorldId;
}

/** Show `worldId` (an older layout) with its map's current layout. False when it is not an older layout. */
export function chooseCurrentLayout(worldId: string): boolean {
  if (!olderLayout(worldId)) return false;
  if (chosen.has(worldId)) return true;
  chosen.add(worldId);
  for (const l of listeners) l();
  return true;
}

/** Forget the choice (one World, or all). */
export function clearCurrentLayout(worldId?: string): void {
  const had = worldId ? chosen.delete(worldId) : chosen.size > 0;
  if (!worldId) chosen.clear();
  if (had) for (const l of listeners) l();
}

/** Called after a choice changes. */
export function onCurrentLayoutChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
