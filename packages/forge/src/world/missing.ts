/**
 * Why a map's World resource (uid == the replay's `worldid`) cannot be read from a game build
 * (docs/units/108-world-not-found.md). The first line of the message is plain words (job errors show it); the
 * technical detail (type id, forge) follows on a second line, for logs only. The message crosses the extract
 * worker's RPC as text, so `parseWorldMissing` recovers the reason on the other side.
 */

import { mapByWorldId } from '@r6/game-data';
import type { ForgeIndex } from '../core/forgeIndex';
import type { ForgeFileInfo } from '../core/walker';

/**
 * - `not-indexed`: the uid is not in the build's forge index (the map is not in these game files, or the index
 *   left its package out);
 * - `wrong-kind`: the uid is there but is not a World (a class-id dialect this app does not know: a newer game);
 * - `unreadable`: the index has it, but the resource could not be read (a forge changed under the index, …).
 */
export type WorldMissingReason = 'not-indexed' | 'wrong-kind' | 'unreadable';

const PREFIX = 'map world';

const FIRST_LINE: Record<WorldMissingReason, string> = {
  'not-indexed': 'is not in these game files',
  'wrong-kind': 'is stored in a format this version of the app cannot read',
  unreadable: 'could not be read from the game files',
};

export interface WorldMissingDetail {
  /** Header kind found under the uid (`wrong-kind`). */
  kind?: number;
  /** Forge the uid was read from. */
  forge?: string;
  /** Underlying error (`unreadable`). */
  cause?: string;
}

export class WorldNotFoundError extends Error {
  override readonly name = 'WorldNotFoundError';
  constructor(
    readonly worldId: string,
    readonly reason: WorldMissingReason,
    readonly detail: WorldMissingDetail = {},
  ) {
    const extra = [
      detail.kind !== undefined ? `type 0x${(detail.kind >>> 0).toString(16).toUpperCase()}` : '',
      detail.forge ? `in ${detail.forge}` : '',
      detail.cause ?? '',
    ]
      .filter(Boolean)
      .join(', ');
    super(`${PREFIX} ${worldId} ${FIRST_LINE[reason]}${extra ? `\n(${reason}: ${extra})` : ''}`);
  }
}

/** The reason and world id of a `WorldNotFoundError` message (also after it crossed a worker as text). */
export function parseWorldMissing(
  message: string | undefined,
): { worldId: string; reason: WorldMissingReason } | undefined {
  const first = (message ?? '').split('\n')[0];
  for (const reason of Object.keys(FIRST_LINE) as WorldMissingReason[]) {
    const m = new RegExp(`(?:^|: )${PREFIX} (\\d+) ${FIRST_LINE[reason]}$`).exec(first.trim());
    if (m) return { worldId: m[1], reason };
  }
  return undefined;
}

/**
 * Forges of a build that hold a map's package: the forge trailer names the world (`packageWorldId`), or the
 * file is named after the map's package (`datapc64_pvp04_clubhouse_mod.forge` for Clubhouse). Walking these
 * again is enough to index the World when an index left it out.
 */
export function worldPackageForges(
  forges: readonly Pick<ForgeFileInfo, 'name' | 'packageWorldId'>[],
  worldId: string,
): string[] {
  const pkg = mapByWorldId(worldId)?.package?.toLowerCase();
  const byName = pkg ? `datapc64_${pkg}.forge` : undefined;
  // the name only counts when the trailer names no world (an old id of a reworked map is not in the new package)
  return forges
    .filter(
      (f) =>
        f.packageWorldId === worldId ||
        (!f.packageWorldId && byName !== undefined && f.name.toLowerCase() === byName),
    )
    .map((f) => f.name);
}

/**
 * Make sure a map's World is in an open index before its scene is built. When the uid is missing but the map's
 * package forge is part of the build, that forge is walked again (`reopen(rewalk)`), so an index that left it
 * out heals instead of failing for good. When that walk finds more resources than the index had for the forge,
 * the earlier walk was lossy (TOCs that did not decode, e.g. with an Oodle DLL too old for Leviathan, recorded
 * by no index before unit 108), so every forge is walked again. Returns the forge to build with; when the build
 * does not have the map, nothing is re-walked and the map build reports `not-indexed`.
 */
export async function ensureWorldIndexed<F extends { index: ForgeIndex }>(
  forge: F,
  worldId: string,
  reopen: (rewalk: string[]) => Promise<F>,
  log: (msg: string) => void = () => {},
): Promise<F> {
  if (!/^\d+$/.test(worldId) || forge.index.has(BigInt(worldId))) return forge;
  const rewalk = worldPackageForges(forge.index.forges, worldId);
  if (!rewalk.length) return forge;
  log(`map world ${worldId} is not in the forge index: walking ${rewalk.join(', ')} again`);
  const before = entriesOf(forge.index, rewalk);
  const next = await reopen(rewalk);
  const after = entriesOf(next.index, rewalk);
  if (after <= before) return next;
  log(
    `the forge index had left out ${after - before} resources of ${rewalk.join(', ')}: walking every forge again`,
  );
  return reopen(next.index.forges.map((f) => f.name));
}

function entriesOf(index: ForgeIndex, names: readonly string[]): number {
  let n = 0;
  for (const name of names) {
    const fi = index.forgeIndexOf(name);
    if (fi >= 0) n += index.entriesOfForge(fi).length;
  }
  return n;
}
