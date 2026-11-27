/**
 * Helpers to walk every sub-file of a forge (via the index + reader LRU) and to find uid references
 * inside a payload. Shared by the UI extraction (fonts, operator art). OWNER: unit 07.
 */
import type { SubFile } from '../core/container';
import type { Forge } from '../core/forge';
import type { Resource } from '../core/reader';

/** Names of indexed forges matching `test` (index order). */
export function forgesMatching(forge: Forge, test: (name: string) => boolean): string[] {
  return forge.index.forges.map((f) => f.name).filter(test);
}

/**
 * Call `cb` for every sub-file of the named forge, asset by asset (file order). Returns the number of
 * sub-files visited; 0 when the forge is not indexed. Stops early when `cb` returns `false`.
 */
export function forEachSubFile(
  forge: Forge,
  forgeName: string,
  cb: (sub: SubFile) => boolean | undefined,
  signal?: AbortSignal,
): number {
  const fi = forge.index.forgeIndexOf(forgeName);
  if (fi < 0) return 0;
  const assets = [...new Set(forge.index.entriesOfForge(fi).map((e) => forge.index.d.entryAsset[e]))].sort(
    (a, b) => forge.index.d.assetPage[a] - forge.index.d.assetPage[b],
  );
  let n = 0;
  for (const a of assets) {
    signal?.throwIfAborted();
    let subs: SubFile[];
    try {
      subs = forge.reader.readAsset(a).subs;
    } catch {
      continue; // unreadable asset (truncated / missing Oodle): skip
    }
    for (const s of subs) {
      n++;
      if (cb(s) === false) return n;
    }
  }
  return n;
}

/** Uids accepted by a byte scan are < 2^48 (observed uids are < 2^40): high u32 < 0x10000. */
const MAX_UID_HI = 0x10000;

/**
 * Every u64 (little-endian, any byte offset) in `bytes` that `accept` likes, in first-seen order and
 * deduplicated. Unlike `ForgeReader.scanRefs` this keeps uids below 2^32 (many UI objects use them).
 */
export function scanU64(
  bytes: Uint8Array,
  accept: (v: bigint) => boolean,
  opts: { from?: number; to?: number; exclude?: bigint } = {},
): { uid: bigint; at: number }[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen = new Set<bigint>();
  const out: { uid: bigint; at: number }[] = [];
  const end = Math.min(opts.to ?? bytes.length, bytes.length);
  for (let o = opts.from ?? 0; o + 8 <= end; o++) {
    if (dv.getUint32(o + 4, true) >= MAX_UID_HI) continue; // cheap reject before building a bigint
    const v = dv.getBigUint64(o, true);
    if (v === 0n || v === opts.exclude || seen.has(v)) continue;
    if (!accept(v)) continue;
    seen.add(v);
    out.push({ uid: v, at: o });
  }
  return out;
}

/** Sub-file size of a uid from the index (no read), or undefined when unknown. */
export function indexedSize(forge: Forge, uid: bigint): number | undefined {
  const e = forge.index.find(uid);
  return e >= 0 ? forge.index.d.entrySize[e] : undefined;
}

const subsByUid = new WeakMap<SubFile[], Map<bigint, SubFile>>();

function findSub(subs: SubFile[], uid: bigint): SubFile | undefined {
  let m = subsByUid.get(subs);
  if (!m) {
    m = new Map();
    for (const s of subs) if (!m.has(s.uid)) m.set(s.uid, s);
    subsByUid.set(subs, m);
  }
  return m.get(uid);
}

/**
 * `forge.read(uid)` that guarantees the returned sub-file really is `uid`. The index stores sub-file
 * numbers as u16, so in assets with > 65 535 sub-files (two in `datapc64.forge`: 74 690 and 178 729,
 * 122 347 entries) `read` can return a different sub-file; we then look the uid up among the siblings
 * (and in the other locations of the uid).
 */
export function readExact(forge: Forge, uid: bigint): Resource | undefined {
  let r: Resource | undefined;
  try {
    r = forge.read(uid);
  } catch {
    r = undefined;
  }
  if (r && r.uid === uid) return r;
  const tried = new Set<number>();
  if (r) {
    tried.add(r.location.asset);
    const s = findSub(r.siblings, uid);
    if (s) return { ...s, location: r.location, assetData: r.assetData, siblings: r.siblings };
  }
  for (const loc of forge.index.locations(uid)) {
    if (tried.has(loc.asset)) continue;
    tried.add(loc.asset);
    try {
      const a = forge.reader.readAsset(loc.asset);
      const s = findSub(a.subs, uid);
      if (s) return { ...s, location: loc, assetData: a.data, siblings: a.subs };
    } catch {
      // unreadable asset: try the next location
    }
  }
  return undefined;
}

/** Kind of a uid via `readExact` (see there for why not `forge.kindOf`). */
export function kindExact(forge: Forge, uid: bigint): number | undefined {
  if (!forge.has(uid)) return undefined;
  return readExact(forge, uid)?.kind;
}
