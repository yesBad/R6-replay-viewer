/**
 * uid → sub-file lookups for the character chain.
 *
 * Works around a core reader limitation: `ForgeIndex` stores the sub-file index as u16, but some
 * assets hold more (the main asset of `datapc64.forge` has ~179 k sub-files), so `forge.read(uid)`
 * can return the wrong sub-file there. We verify the uid and fall back to a per-asset uid map.
 */
import type { SubFile } from '../core/container';
import type { Forge } from '../core/forge';

export interface Sub {
  uid: bigint;
  kind: number;
  payload: Uint8Array;
  forgeName: string;
}

const assetMaps = new WeakMap<SubFile[], Map<bigint, SubFile>>();

function subOf(subs: SubFile[], hint: number, uid: bigint): SubFile | undefined {
  const s = subs[hint];
  if (s && s.uid === uid) return s;
  let m = assetMaps.get(subs);
  if (!m) {
    m = new Map();
    for (const x of subs) if (!m.has(x.uid)) m.set(x.uid, x);
    assetMaps.set(subs, m);
  }
  return m.get(uid);
}

/** A read of an asset that threw (decompression, I/O); unit 123 reports them instead of skipping silently. */
export type ReadErrorFn = (error: unknown, forgeName: string, asset: number) => void;

/**
 * Read the sub-file `uid` (newest forge first, optionally preferring forges matching `prefer`). An asset that
 * fails to read is skipped (the next location is tried) and reported to `onError`.
 */
export function readSub(
  forge: Forge,
  uid: bigint,
  prefer?: (forgeName: string) => boolean,
  onError?: ReadErrorFn,
): Sub | undefined {
  if (uid === 0n) return undefined;
  const locs = forge.index.locations(uid);
  if (!locs.length) return undefined;
  const ordered = prefer ? [...locs.filter((l) => prefer(l.forgeName)), ...locs] : locs;
  const tried = new Set<number>();
  for (const loc of ordered) {
    if (tried.has(loc.asset)) continue;
    tried.add(loc.asset);
    let subs: SubFile[];
    try {
      subs = forge.reader.readAsset(loc.asset).subs;
    } catch (e) {
      onError?.(e, loc.forgeName, loc.asset);
      continue;
    }
    const s = subOf(subs, loc.sub, uid);
    if (s) return { uid, kind: s.kind, payload: s.payload, forgeName: loc.forgeName };
  }
  return undefined;
}

const kindCache = new WeakMap<Forge, Map<bigint, number | null>>();

/** Resource kind of `uid` (verified), cached per forge. */
export function kindOf(forge: Forge, uid: bigint): number | undefined {
  let m = kindCache.get(forge);
  if (!m) {
    m = new Map();
    kindCache.set(forge, m);
  }
  const hit = m.get(uid);
  if (hit !== undefined) return hit ?? undefined;
  const k = forge.index.has(uid) ? readSub(forge, uid)?.kind : undefined;
  m.set(uid, k ?? null);
  return k;
}

/**
 * Iterate every sub-file of one forge file (each asset decompressed once). Used to index operator
 * records in `datapc64.forge` (~0.3 s). False when the forge is not in the index; an asset that fails to
 * read is skipped and reported to `onError`.
 */
export function forEachSubOfForge(
  forge: Forge,
  forgeName: string,
  fn: (s: SubFile) => void,
  onError?: ReadErrorFn,
): boolean {
  const fi = forge.index.forgeIndexOf(forgeName);
  if (fi < 0) return false;
  const { assetForge } = forge.index.d;
  for (let a = 0; a < assetForge.length; a++) {
    if (assetForge[a] !== fi) continue;
    let subs: SubFile[];
    try {
      subs = forge.reader.readAsset(a).subs;
    } catch (e) {
      onError?.(e, forgeName, a);
      continue;
    }
    for (const s of subs) fn(s);
  }
  return true;
}
