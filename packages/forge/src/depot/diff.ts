/**
 * Listing diff (unit 75 uses it so a second build copies or hard-links the files that are byte-identical to
 * another local build instead of downloading them). Directories are ignored; paths compare case-insensitively.
 */
import { type DepotFile, type DepotListing, depotPathKey, isDepotDirectory } from './listing';

export interface DepotListingDiff {
  /** In both, same SHA-1 and size (the entries of `b`). */
  same: DepotFile[];
  /** In both with a different SHA-1 or size. */
  changed: { from: DepotFile; to: DepotFile }[];
  /** Only in `b`. */
  added: DepotFile[];
  /** Only in `a`. */
  removed: DepotFile[];
  /** Bytes of `b` that `same` covers (reusable from `a`). */
  sameBytes: number;
  /** Bytes of `b` that must be downloaded (`changed` + `added`). */
  newBytes: number;
}

type Files = DepotListing | readonly DepotFile[];
const filesOf = (l: Files): readonly DepotFile[] => (Array.isArray(l) ? l : (l as DepotListing).files);

/** Compare listing `a` (e.g. a build on disk) with `b` (the build to get). Results follow `b`'s / `a`'s order. */
export function diffListings(a: Files, b: Files): DepotListingDiff {
  const byKey = new Map<string, DepotFile>();
  for (const f of filesOf(a)) if (!isDepotDirectory(f)) byKey.set(depotPathKey(f.path), f);
  const out: DepotListingDiff = { same: [], changed: [], added: [], removed: [], sameBytes: 0, newBytes: 0 };
  const seen = new Set<string>();
  for (const f of filesOf(b)) {
    if (isDepotDirectory(f)) continue;
    const k = depotPathKey(f.path);
    seen.add(k);
    const old = byKey.get(k);
    if (!old) {
      out.added.push(f);
      out.newBytes += f.size;
    } else if (old.sha === f.sha && old.size === f.size) {
      out.same.push(f);
      out.sameBytes += f.size;
    } else {
      out.changed.push({ from: old, to: f });
      out.newBytes += f.size;
    }
  }
  for (const [k, f] of byKey) if (!seen.has(k)) out.removed.push(f);
  return out;
}
