/**
 * Minimal resource access used by the material resolver, so the pure resolution logic can run on a
 * `Forge` or on synthetic in-memory records (tests).
 */
import type { Forge } from '../core/forge';
import type { Resource } from '../core/reader';

export interface SourceResource {
  kind: number;
  payload: Uint8Array;
}

/** A kind, a list of acceptable kinds, or a predicate. */
export type KindFilter = number | readonly number[] | ((kind: number) => boolean);

export function kindMatches(filter: KindFilter | undefined, kind: number | undefined): boolean {
  if (filter === undefined) return true;
  if (kind === undefined) return false;
  if (typeof filter === 'number') return kind === filter;
  if (typeof filter === 'function') return filter(kind);
  return filter.includes(kind);
}

export interface ResourceSource {
  /**
   * Read `uid`; with `kind`, only return a location whose sub-file kind matches (uids collide across
   * forges, so the newest location is not always the wanted resource). Never throws.
   */
  read(uid: bigint, kind?: KindFilter): SourceResource | undefined;
  /** Cheap existence check (index lookup, no decompression). */
  has(uid: bigint): boolean;
  /** Kind of `uid`'s preferred location (may read the asset). Never throws. */
  kindOf(uid: bigint): number | undefined;
  /** Short location label for reports (forge name). */
  where?(uid: bigint): string | undefined;
  /** Read diagnostics (see `forgeSource`). */
  diagnostics?: SourceDiagnostics;
}

export interface SourceDiagnostics {
  /**
   * Reads that returned a sub-file with another uid. Known core bug: the index stores sub-file numbers
   * as u16, so assets with > 65,535 sub-files (datapc64.forge) resolve to the wrong sibling.
   */
  subUidMismatch: number;
  /** …of which the right sub-file was found among the asset's siblings by uid. */
  recovered: number;
}

export function forgeSource(forge: Forge): ResourceSource {
  const safe = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const diagnostics: SourceDiagnostics = { subUidMismatch: 0, recovered: 0 };
  /** Guard against the u16 sub-index bug: verify the uid, else pick the sibling with that uid. */
  const checked = (uid: bigint, r: Resource | undefined): SourceResource | undefined => {
    if (!r || r.uid === uid) return r;
    diagnostics.subUidMismatch++;
    const s = r.siblings.find((x) => x.uid === uid);
    if (!s) return undefined;
    diagnostics.recovered++;
    return { kind: s.kind, payload: s.payload };
  };
  return {
    diagnostics,
    has: (uid) => forge.index.has(uid),
    // ForgeReader.kindOf caches kinds from the sub-file headers of every asset it reads, so after the
    // first (possibly mis-indexed) read the cache holds the correct kind: ask twice.
    kindOf: (uid) =>
      safe(() => {
        forge.kindOf(uid);
        return forge.kindOf(uid);
      }),
    where: (uid) => forge.index.locate(uid)?.forgeName,
    read: (uid, kind) => {
      const r = checked(
        uid,
        safe(() => forge.read(uid)),
      );
      if (r && kindMatches(kind, r.kind)) return r;
      if (kind === undefined) return r;
      const locs = forge.index.locations(uid);
      if (locs.length < 2) return undefined;
      for (const loc of locs) {
        const x = checked(
          uid,
          safe(() => forge.reader.read(uid, loc)),
        );
        if (x && kindMatches(kind, x.kind)) return x;
      }
      return undefined;
    },
  };
}

/** In-memory source (tests / synthetic data). */
export function memorySource(items: Map<bigint, SourceResource>): ResourceSource {
  return {
    has: (uid) => items.has(uid),
    kindOf: (uid) => items.get(uid)?.kind,
    where: (uid) => (items.has(uid) ? 'memory' : undefined),
    read: (uid, kind) => {
      const r = items.get(uid);
      return r && kindMatches(kind, r.kind) ? r : undefined;
    },
  };
}
