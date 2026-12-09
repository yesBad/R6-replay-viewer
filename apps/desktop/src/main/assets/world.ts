/**
 * Is a map's World in a build's forge index, and what to tell the user when it is not (unit 108,
 * docs/units/108-world-not-found.md). Main checks the persistent index file before a map scene job reaches the
 * extract worker (no index load, no Oodle): a map the build does not have fails at once with words, an index
 * that left the map's package out is re-walked by the worker, and an index whose walk could not decode some
 * TOCs is retried with another Oodle DLL or explained.
 */
import { oodleTooOld, parseWorldMissing, worldPackageForges } from '@r6/forge';
import { mapByWorldId } from '@r6/game-data';
import { type IndexHeader, incompleteIndexForges, indexHasUid, readIndexHeader } from './cache';

export type WorldPrecheck =
  /**
   * Build it: the World is in the index (`indexed`), there is no readable index yet (`unknown`), its package forge
   * is in the build and the worker walks it again (`package`, `ensureWorldIndexed`), or the TOCs the index left
   * out were read with another DLL than the current one, which the index refresh walks again (`other-oodle`).
   */
  | { state: 'proceed'; why: 'indexed' | 'unknown' | 'package' | 'other-oodle' }
  /** Not in the build: fail without building. */
  | { state: 'absent'; message: string }
  /** Not in an index whose walk left TOCs out with the current DLL: explain (Oodle, restart). */
  | { state: 'incomplete'; message: string };

/** "Clubhouse", or "The map (world 123)" for an id the app does not know. */
export function mapLabel(worldId: string): string {
  return mapByWorldId(worldId)?.name ?? `The map (world ${worldId})`;
}

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** Oodle core version of a DLL file name (`oo2core_9_win64.dll` → 9). */
export function oodleVersionOf(file: string | undefined): number | undefined {
  const m = /oo2core_(\d+)_win64\.dll$/i.exec(file ?? '');
  return m ? Number(m[1]) : undefined;
}

export function notInBuildMessage(worldId: string, buildLabel: string): string {
  return `${mapLabel(worldId)} is not in the game files of ${buildLabel}`;
}

/** An index whose walk could not decode some TOCs (their resources are missing). */
export function incompleteMessage(worldId: string, h: Pick<IndexHeader, 'forges' | 'oodle'>): string {
  const { forges, tables } = incompleteIndexForges(h as IndexHeader);
  const tooOld = oodleTooOld(oodleVersionOf(h.oodle));
  const what = `${plural(tables, 'table')} in ${plural(forges.length, 'game file')} could not be read${h.oodle ? ` with ${h.oodle}` : ''}`;
  const fix = tooOld
    ? `${tooOld}; choose a newer Oodle DLL in Settings › Assets`
    : 'Rebuild the game file index in Settings › Assets; if this stays, choose another Oodle DLL there';
  return `${mapLabel(worldId)} is missing from the game file index: ${what}. ${fix}`;
}

/**
 * The map scene job's error in words, from the worker's `WorldNotFoundError` (any other error: undefined).
 * `header` is the build's index header, to tell a lossy index from a map the build does not have.
 */
export function worldFailureMessage(
  message: string | undefined,
  buildLabel: string,
  header?: Pick<IndexHeader, 'forges' | 'oodle'>,
): string | undefined {
  const w = parseWorldMissing(message);
  if (!w) return undefined;
  const map = mapLabel(w.worldId);
  if (w.reason === 'wrong-kind')
    return `${map} is stored in a format this version of the app cannot read: the game files (${buildLabel}) may be newer than the app. Update R6 Replay Viewer`;
  if (w.reason === 'unreadable')
    return `${map} could not be read from the game files of ${buildLabel}: they changed while the app was running. Open the round again`;
  if (header && incompleteIndexForges(header as IndexHeader).tables > 0)
    return incompleteMessage(w.worldId, header);
  return notInBuildMessage(w.worldId, buildLabel);
}

/**
 * Check a map's World against a build's persistent index before building its scene. `currentOodle` is the file
 * name of the DLL jobs will use: an index that left TOCs out with another DLL is worth walking again.
 */
export function precheckWorld(
  indexPath: string,
  worldId: string,
  o: { buildLabel: string; currentOodle?: string },
): WorldPrecheck & { header?: IndexHeader } {
  if (!/^\d+$/.test(worldId)) return { state: 'proceed', why: 'unknown' };
  const header = readIndexHeader(indexPath);
  if (!header) return { state: 'proceed', why: 'unknown' };
  const has = indexHasUid(indexPath, BigInt(worldId), header);
  if (has === undefined) return { state: 'proceed', why: 'unknown', header };
  if (has) return { state: 'proceed', why: 'indexed', header };
  if (worldPackageForges(header.forges, worldId).length) return { state: 'proceed', why: 'package', header };
  // an index that names no map package at all (core files only, a test index) cannot tell that a map is missing
  if (!header.forges.some((f) => f.packageWorldId)) return { state: 'proceed', why: 'unknown', header };
  if (incompleteIndexForges(header).tables > 0) {
    // another DLL may read what this one could not (the index refresh walks those forges again)
    if (o.currentOodle && header.oodle && o.currentOodle.toLowerCase() !== header.oodle.toLowerCase())
      return { state: 'proceed', why: 'other-oodle', header };
    return { state: 'incomplete', message: incompleteMessage(worldId, header), header };
  }
  return { state: 'absent', message: notInBuildMessage(worldId, o.buildLabel), header };
}
