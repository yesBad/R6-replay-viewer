/**
 * Unit 124: the sections of an animation library that came out empty, as fallback entries. Each missing section
 * means a procedural stand-in: no melee clips → the procedural swing, no locomotion → the procedural rig, no FP
 * clips → the procedural viewmodel (its recoil and reload), and so on. Checked once per library load.
 */
import type { AnimLibrary } from '@r6/shared';
import { recordFallback } from '../diagnostics/fallbacks';

export interface AnimGap {
  item: string;
  fallback: string;
  reason?: string;
}

/** Pure: the empty sections of `lib` with the builder's warning for each (unit-tested). */
export function animLibraryGaps(lib: AnimLibrary): AnimGap[] {
  const warn = (prefix: string) =>
    lib.warnings?.find((w) => w.toLowerCase().startsWith(prefix)) ?? `no ${prefix} section in the library`;
  const out: AnimGap[] = [];
  if (!lib.melee?.length) out.push({ item: 'melee', fallback: 'procedural swing', reason: warn('melee') });
  if (!lib.locomotion?.length)
    out.push({ item: 'locomotion', fallback: 'procedural rig', reason: warn('locomotion') });
  if (!lib.actions?.length)
    out.push({ item: 'DBNO and revive', fallback: 'procedural DBNO pose', reason: warn('actions') });
  if (!lib.deaths?.length) out.push({ item: 'deaths', fallback: 'procedural fall', reason: warn('deaths') });
  if (!lib.fp?.clips || !Object.keys(lib.fp.clips).length)
    out.push({
      item: 'first-person clips',
      fallback: 'procedural viewmodel (recoil, reload)',
      reason: warn('fp'),
    });
  else if (!lib.fp.melee?.length)
    out.push({ item: 'first-person melee', fallback: 'procedural knife', reason: warn('fp') });
  // read errors and partial sections the builder noted, not tied to an empty section above
  for (const w of lib.warnings ?? [])
    if (w.toLowerCase().startsWith('reads:'))
      out.push({ item: 'library reads', fallback: 'clips skipped', reason: w });
  return out;
}

/** Record the gaps of a game library (a mock library is left alone). */
export function recordAnimLibraryGaps(lib: AnimLibrary): void {
  if (lib.mock) return;
  try {
    for (const g of animLibraryGaps(lib)) recordFallback('animation', g.item, g.fallback, g.reason);
  } catch (e) {
    console.warn('[diagnostics] animation gaps', e); // never fails a library load
  }
}
