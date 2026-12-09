/**
 * Persistent index of every resource in every forge: uid → (forge, asset page, sub-file index, size).
 * Stored as sorted typed arrays (binary search), keyed per forge by size + mtime so rebuilds only
 * re-walk changed forges. File format "R6FI" v2 (v1 had 16-bit sub numbers; still readable) (little-endian, 8-byte aligned sections).
 */
import fs from 'node:fs';
import path from 'node:path';
import { threadId } from 'node:worker_threads';
import { PAGE } from './container';
import type { Oodle } from './oodle';
import { type ForgeFileInfo, readForgeInfo, walkForge } from './walker';

export const INDEX_VERSION = 2;
/**
 * Version of the per-forge header/trailer info (`readForgeInfo`). An index whose infos are older is
 * refreshed by `openForge`: trailers are re-read, unchanged forges are not re-walked.
 * 2: package descriptors of builds that re-hashed its type ids (Y11S4).
 */
export const FORGE_INFO_VERSION = 2;

export interface ForgeLocation {
  entry: number;
  forge: number;
  forgeName: string;
  /** File offset of the asset (TOC container). */
  offset: number;
  /** Sub-file index within the asset. */
  sub: number;
  size: number;
  asset: number;
}

export interface ForgeIndexData {
  gameDir: string;
  builtAt: string;
  forges: ForgeFileInfo[];
  /** `FORGE_INFO_VERSION` the forge infos were read with (1 = before the field existed). */
  infoVersion?: number;
  /**
   * File name of the Oodle DLL the index was built with. Recorded only when some forge has `skipped` TOCs, so a
   * later run can tell whether another DLL might read them (an index without skips stays byte-for-byte as before).
   */
  oodle?: string;
  assetForge: Uint16Array;
  assetPage: Uint32Array;
  entryUid: BigUint64Array;
  entryAsset: Uint32Array;
  /** Sub-file index within the asset (32-bit: some assets hold >65,535 sub-files). */
  entrySub: Uint32Array;
  entrySize: Uint32Array;
}

export class ForgeIndex {
  constructor(readonly d: ForgeIndexData) {}

  get gameDir(): string {
    return this.d.gameDir;
  }
  get forges(): ForgeFileInfo[] {
    return this.d.forges;
  }
  get entryCount(): number {
    return this.d.entryUid.length;
  }
  get assetCount(): number {
    return this.d.assetPage.length;
  }

  /** First entry index with this uid, or -1. */
  find(uid: bigint): number {
    const a = this.d.entryUid;
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (a[mid] < uid) lo = mid + 1;
      else hi = mid;
    }
    return lo < a.length && a[lo] === uid ? lo : -1;
  }

  has(uid: bigint): boolean {
    return this.find(uid) >= 0;
  }

  location(entry: number): ForgeLocation {
    const asset = this.d.entryAsset[entry];
    const forge = this.d.assetForge[asset];
    return {
      entry,
      forge,
      forgeName: this.d.forges[forge].name,
      offset: this.d.assetPage[asset] * PAGE,
      sub: this.d.entrySub[entry],
      size: this.d.entrySize[entry],
      asset,
    };
  }

  /** All locations of a uid (duplicates across forges), newest forge first. */
  locations(uid: bigint): ForgeLocation[] {
    const out: ForgeLocation[] = [];
    for (let i = this.find(uid); i >= 0 && i < this.d.entryUid.length && this.d.entryUid[i] === uid; i++)
      out.push(this.location(i));
    return out.sort((a, b) => this.d.forges[b.forge].mtimeMs - this.d.forges[a.forge].mtimeMs);
  }

  /** Preferred location (newest forge; optional predicate on forge name). */
  locate(uid: bigint, prefer?: (forgeName: string) => boolean): ForgeLocation | undefined {
    const all = this.locations(uid);
    return (prefer && all.find((l) => prefer(l.forgeName))) || all[0];
  }

  forgeIndexOf(name: string): number {
    const n = name.toLowerCase();
    return this.d.forges.findIndex((f) => f.name.toLowerCase() === n);
  }

  /** Entry indices of one forge (scan; ~10 ms for the full index). */
  entriesOfForge(forge: number): number[] {
    const out: number[] = [];
    const { entryAsset, assetForge } = this.d;
    for (let i = 0; i < entryAsset.length; i++) if (assetForge[entryAsset[i]] === forge) out.push(i);
    return out;
  }

  uidAt(entry: number): bigint {
    return this.d.entryUid[entry];
  }
}

export interface BuildIndexOptions {
  oodle?: Oodle;
  previous?: ForgeIndex;
  filter?: (forgeName: string) => boolean;
  /** Forge names to walk again even when unchanged (e.g. the package of a World the index should hold). */
  rewalk?: readonly string[];
  onProgress?: (p: { forge: string; done: number; total: number; bytes: number; totalBytes: number }) => void;
  signal?: AbortSignal;
}

export function listForges(gameDir: string): string[] {
  return fs
    .readdirSync(gameDir)
    .filter((f) => f.toLowerCase().endsWith('.forge'))
    .sort();
}

interface ForgePart {
  info: ForgeFileInfo;
  pages: number[];
  uids: bigint[];
  subs: number[];
  sizes: number[];
  assetOf: number[];
}

function partFromPrevious(prev: ForgeIndex, fi: number, info: ForgeFileInfo): ForgePart {
  const part: ForgePart = { info, pages: [], uids: [], subs: [], sizes: [], assetOf: [] };
  const assetMap = new Map<number, number>();
  for (const e of prev.entriesOfForge(fi)) {
    const a = prev.d.entryAsset[e];
    let local = assetMap.get(a);
    if (local === undefined) {
      local = part.pages.length;
      assetMap.set(a, local);
      part.pages.push(prev.d.assetPage[a]);
    }
    part.uids.push(prev.d.entryUid[e]);
    part.subs.push(prev.d.entrySub[e]);
    part.sizes.push(prev.d.entrySize[e]);
    part.assetOf.push(local);
  }
  return part;
}

/** Build (or incrementally refresh) the index of every forge in `gameDir`. */
export function buildIndex(gameDir: string, opts: BuildIndexOptions = {}): ForgeIndex {
  const names = listForges(gameDir).filter((n) => !opts.filter || opts.filter(n));
  const infos = names.map((n) => readForgeInfo(path.join(gameDir, n)));
  const rewalk = new Set((opts.rewalk ?? []).map((n) => n.toLowerCase()));
  const oodleName = opts.oodle ? path.basename(opts.oodle.path) || undefined : undefined;
  const totalBytes = infos.reduce((s, f) => s + f.size, 0);
  let doneBytes = 0;
  const parts: ForgePart[] = [];
  infos.forEach((info, i) => {
    const prevIdx = opts.previous?.forgeIndexOf(info.name) ?? -1;
    const prevInfo = prevIdx >= 0 ? opts.previous?.forges[prevIdx] : undefined;
    // an unchanged forge is reused, unless it is asked for again, or its last walk left assets out (`skipped`)
    // and another Oodle DLL may read them now (the same DLL would fail the same way: its gaps are kept)
    if (
      opts.previous &&
      prevInfo &&
      prevInfo.size === info.size &&
      prevInfo.mtimeMs === info.mtimeMs &&
      !(prevInfo.skipped && retrySkipped(opts.previous.d.oodle, oodleName)) &&
      !rewalk.has(info.name.toLowerCase())
    ) {
      if (prevInfo.skipped) {
        info.skipped = prevInfo.skipped;
        info.skipError = prevInfo.skipError;
      }
      parts.push(partFromPrevious(opts.previous, prevIdx, info));
    } else {
      const part: ForgePart = { info, pages: [], uids: [], subs: [], sizes: [], assetOf: [] };
      walkForge(info.path, {
        oodle: opts.oodle,
        signal: opts.signal,
        onSkip: (s) => {
          info.skipped = (info.skipped ?? 0) + 1;
          info.skipError ??= `${s.error} (asset at ${s.offset})`;
        },
        onAsset: (a) => {
          const local = part.pages.length;
          part.pages.push(a.offset / PAGE);
          a.toc.forEach((e, k) => {
            part.uids.push(e.uid);
            part.subs.push(k);
            part.sizes.push(e.size);
            part.assetOf.push(local);
          });
        },
        onProgress: (pos) =>
          opts.onProgress?.({
            forge: info.name,
            done: i,
            total: infos.length,
            bytes: doneBytes + pos,
            totalBytes,
          }),
      });
      parts.push(part);
    }
    doneBytes += info.size;
    opts.onProgress?.({ forge: info.name, done: i + 1, total: infos.length, bytes: doneBytes, totalBytes });
  });

  const nAssets = parts.reduce((s, p) => s + p.pages.length, 0);
  const nEntries = parts.reduce((s, p) => s + p.uids.length, 0);
  const assetForge = new Uint16Array(nAssets);
  const assetPage = new Uint32Array(nAssets);
  const uid = new BigUint64Array(nEntries);
  const asset = new Uint32Array(nEntries);
  const sub = new Uint32Array(nEntries);
  const size = new Uint32Array(nEntries);
  let ao = 0;
  let eo = 0;
  parts.forEach((p, fi) => {
    for (let a = 0; a < p.pages.length; a++) {
      assetForge[ao + a] = fi;
      assetPage[ao + a] = p.pages[a];
    }
    for (let e = 0; e < p.uids.length; e++) {
      uid[eo + e] = p.uids[e];
      asset[eo + e] = ao + p.assetOf[e];
      sub[eo + e] = p.subs[e];
      size[eo + e] = p.sizes[e];
    }
    ao += p.pages.length;
    eo += p.uids.length;
  });
  // sort entries by uid (hi/lo comparator over an index permutation)
  const hi = new Uint32Array(nEntries);
  const lo = new Uint32Array(nEntries);
  for (let i = 0; i < nEntries; i++) {
    hi[i] = Number(uid[i] >> 32n);
    lo[i] = Number(uid[i] & 0xffffffffn);
  }
  const perm = new Uint32Array(nEntries);
  for (let i = 0; i < nEntries; i++) perm[i] = i;
  perm.sort((a, b) => hi[a] - hi[b] || lo[a] - lo[b] || a - b);
  const forges = parts.map((p) => p.info);
  const d: ForgeIndexData = {
    gameDir,
    builtAt: new Date().toISOString(),
    forges,
    infoVersion: FORGE_INFO_VERSION,
    oodle: forges.some((f) => f.skipped) ? oodleName : undefined,
    assetForge,
    assetPage,
    entryUid: new BigUint64Array(nEntries),
    entryAsset: new Uint32Array(nEntries),
    entrySub: new Uint32Array(nEntries),
    entrySize: new Uint32Array(nEntries),
  };
  for (let i = 0; i < nEntries; i++) {
    const j = perm[i];
    d.entryUid[i] = uid[j];
    d.entryAsset[i] = asset[j];
    d.entrySub[i] = sub[j];
    d.entrySize[i] = size[j];
  }
  return new ForgeIndex(d);
}

// ── persistence ──
const MAGIC = 0x49463652; // "R6FI"

function align8(n: number): number {
  return (n + 7) & ~7;
}

export function serializeIndex(idx: ForgeIndex): Uint8Array {
  const d = idx.d;
  const meta = new TextEncoder().encode(
    JSON.stringify({
      gameDir: d.gameDir,
      builtAt: d.builtAt,
      infoVersion: d.infoVersion,
      // only an index with skipped TOCs records its DLL (JSON drops the undefined key otherwise)
      oodle: d.oodle,
      forges: d.forges.map(({ path: _p, ...f }) => f),
    }),
  );
  const nA = d.assetPage.length;
  const nE = d.entryUid.length;
  const sections = [
    new Uint8Array(d.entryUid.buffer, d.entryUid.byteOffset, nE * 8),
    new Uint8Array(d.assetPage.buffer, d.assetPage.byteOffset, nA * 4),
    new Uint8Array(d.entryAsset.buffer, d.entryAsset.byteOffset, nE * 4),
    new Uint8Array(d.entrySize.buffer, d.entrySize.byteOffset, nE * 4),
    new Uint8Array(d.assetForge.buffer, d.assetForge.byteOffset, nA * 2),
    new Uint8Array(d.entrySub.buffer, d.entrySub.byteOffset, nE * 4),
  ];
  let total = align8(24 + meta.length);
  for (const s of sections) total += align8(s.length);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, INDEX_VERSION, true);
  dv.setUint32(8, nA, true);
  dv.setUint32(12, nE, true);
  dv.setUint32(16, meta.length, true);
  out.set(meta, 24);
  let o = align8(24 + meta.length);
  for (const s of sections) {
    out.set(s, o);
    o += align8(s.length);
  }
  return out;
}

export function deserializeIndex(buf: Uint8Array, gameDirOverride?: string): ForgeIndex {
  // copy into an 8-aligned buffer if needed
  const b = buf.byteOffset % 8 === 0 ? buf : buf.slice();
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('not a forge index');
  const ver = dv.getUint32(4, true);
  if (ver !== INDEX_VERSION && ver !== 1) throw new Error(`forge index version ${ver} != ${INDEX_VERSION}`);
  const nA = dv.getUint32(8, true);
  const nE = dv.getUint32(12, true);
  const metaLen = dv.getUint32(16, true);
  const meta = JSON.parse(new TextDecoder().decode(b.subarray(24, 24 + metaLen))) as {
    gameDir: string;
    builtAt: string;
    infoVersion?: number;
    oodle?: string;
    forges: Omit<ForgeFileInfo, 'path'>[];
  };
  const gameDir = gameDirOverride ?? meta.gameDir;
  let o = b.byteOffset + align8(24 + metaLen);
  const take = <T>(
    ctor: new (buf: ArrayBufferLike, off: number, len: number) => T,
    n: number,
    bpe: number,
  ): T => {
    const v = new ctor(b.buffer, o, n);
    o += align8(n * bpe);
    return v;
  };
  const entryUid = take(BigUint64Array, nE, 8);
  const assetPage = take(Uint32Array, nA, 4);
  const entryAsset = take(Uint32Array, nE, 4);
  const entrySize = take(Uint32Array, nE, 4);
  const assetForge = take(Uint16Array, nA, 2);
  // v1 stored 16-bit sub numbers (wrapped for huge assets; the reader verifies uids).
  const entrySub = ver === 1 ? Uint32Array.from(take(Uint16Array, nE, 2)) : take(Uint32Array, nE, 4);
  return new ForgeIndex({
    gameDir,
    builtAt: meta.builtAt,
    infoVersion: meta.infoVersion ?? 1,
    oodle: meta.oodle,
    forges: meta.forges.map((f) => ({ ...f, path: path.join(gameDir, f.name) })),
    assetForge,
    assetPage,
    entryUid,
    entryAsset,
    entrySub,
    entrySize,
  });
}

export function saveIndex(idx: ForgeIndex, file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // per thread: the extract and sound workers are threads of one process and may both save the index
  const tmp = `${file}.tmp.${process.pid}.${threadId}`;
  fs.writeFileSync(tmp, serializeIndex(idx));
  fs.renameSync(tmp, file);
}

export function loadIndex(file: string, gameDirOverride?: string): ForgeIndex | undefined {
  try {
    const b = fs.readFileSync(file);
    return deserializeIndex(new Uint8Array(b.buffer, b.byteOffset, b.byteLength), gameDirOverride);
  } catch {
    return undefined;
  }
}

/**
 * Whether forges whose walk left TOCs out with DLL `walked` (the index's `oodle`) are worth walking again with
 * DLL `current` (file names): only with another DLL. The same DLL fails the same way, and walking such a forge on
 * every open would cost minutes each time; a map's World is still retried by `ensureWorldIndexed`.
 */
export function retrySkipped(walked: string | undefined, current: string | undefined): boolean {
  return !!current && current.toLowerCase() !== (walked ?? '').toLowerCase();
}

/**
 * Names of forges that are new, removed or changed (size/mtime) relative to the index, plus forges whose last
 * walk left assets out (`skipped`) when `oodle` (the DLL file name used now) is not the one that walked them.
 */
export function staleForges(idx: ForgeIndex, gameDir = idx.gameDir, oodle?: string): string[] {
  const retry = retrySkipped(idx.d.oodle, oodle);
  const cur = listForges(gameDir);
  const stale: string[] = [];
  const known = new Map(idx.forges.map((f) => [f.name.toLowerCase(), f]));
  for (const n of cur) {
    const f = known.get(n.toLowerCase());
    const st = fs.statSync(path.join(gameDir, n));
    if (!f || f.size !== st.size || f.mtimeMs !== st.mtimeMs || (f.skipped && retry)) stale.push(n);
    known.delete(n.toLowerCase());
  }
  for (const f of known.values()) stale.push(f.name);
  return stale;
}

/** Forges of an index whose walk left assets out (TOCs that could not be decoded). */
export function incompleteForges(idx: ForgeIndex): ForgeFileInfo[] {
  return idx.forges.filter((f) => (f.skipped ?? 0) > 0);
}
