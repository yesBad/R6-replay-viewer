/**
 * Is a map's World in a build's forge index, and what to tell the user when it is not (unit 108,
 * docs/units/108-world-not-found.md). Main checks the persistent index file before a map scene job reaches the
 * extract worker (no index load, no Oodle): a map the build does not have fails at once with words, and one whose
 * package forge is in the build but not fully in the index is walked again by the worker (`ensureWorldIndexed`).
 * The worker's errors become words too: a package whose walk left TOCs out is explained (Oodle DLL, rebuild).
 */
import { oodleTooOld, parseWorldMissing, worldPackageForges } from '@r6/forge';
import { mapByWorldId } from '@r6/game-data';
import { type IndexForge, type IndexHeader, lookupIndexUid } from './cache';

export type WorldPrecheck =
  /**
   * Build it: the World is in the index (`indexed`), there is no readable index or it cannot tell (`unknown`), or
   * the map's package forge is in the build and the worker walks it again (`package`, `ensureWorldIndexed`).
   */
  | { state: 'proceed'; why: 'indexed' | 'unknown' | 'package' }
  /** Not in the build: fail without building. */
  | { state: 'absent'; message: string };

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

/**
 * A map the build does not have. An older world id of a reworked map (Clubhouse before its rework, …) only exists
 * in that season's files: the map itself may well be installed, in its new layout.
 */
export function notInBuildMessage(worldId: string, buildLabel: string): string {
  const m = mapByWorldId(worldId);
  if (m && m.worldIds[0] !== worldId)
    return `This replay's older layout of ${m.name} (world ${worldId}) is not in the game files of ${buildLabel}`;
  return `${mapLabel(worldId)} is not in the game files of ${buildLabel}`;
}

/** Forges of `forges` that could hold the map (its package) and whose walk could not decode some TOCs. */
export function packageGaps(forges: readonly IndexForge[], worldId: string): IndexForge[] {
  const pkg = new Set(worldPackageForges(forges, worldId).map((n) => n.toLowerCase()));
  return forges.filter((f) => pkg.has(f.name.toLowerCase()) && (f.skipped ?? 0) > 0);
}

/** The map's package forges could not be fully read (`gaps`, from `packageGaps`): their resources are missing. */
export function incompleteMessage(worldId: string, gaps: readonly IndexForge[], oodle?: string): string {
  const tables = gaps.reduce((n, f) => n + (f.skipped ?? 0), 0);
  const tooOld = oodleTooOld(oodleVersionOf(oodle));
  const what = `${plural(tables, 'table')} in ${plural(gaps.length, 'game file')} could not be read${oodle ? ` with ${oodle}` : ''}`;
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
  // the service already reopened the game files and tried once more
  if (w.reason === 'unreadable')
    return `${map} could not be read from the game files of ${buildLabel}. If the game was just updated, open the round again; if not, let Steam or Ubisoft Connect verify the game files`;
  // only gaps in the map's own package explain a missing World (not a sound forge that failed to read)
  const gaps = header ? packageGaps(header.forges, w.worldId) : [];
  if (gaps.length) return incompleteMessage(w.worldId, gaps, header?.oodle);
  return notInBuildMessage(w.worldId, buildLabel);
}

/** Check a map's World against a build's persistent index before building its scene. */
export function precheckWorld(
  indexPath: string,
  worldId: string,
  o: { buildLabel: string },
): WorldPrecheck & { header?: IndexHeader } {
  if (!/^\d+$/.test(worldId)) return { state: 'proceed', why: 'unknown' };
  const { header, has } = lookupIndexUid(indexPath, BigInt(worldId));
  if (!header || has === undefined) return { state: 'proceed', why: 'unknown', header };
  if (has) return { state: 'proceed', why: 'indexed', header };
  if (worldPackageForges(header.forges, worldId).length) return { state: 'proceed', why: 'package', header };
  // an index that names no map package at all (core files only, a test index) cannot tell that a map is missing
  if (!header.forges.some((f) => f.packageWorldId)) return { state: 'proceed', why: 'unknown', header };
  return { state: 'absent', message: notInBuildMessage(worldId, o.buildLabel), header };
}
