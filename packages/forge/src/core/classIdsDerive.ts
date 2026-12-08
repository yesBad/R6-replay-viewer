/**
 * Derive a class-id dialect (see `classIds.ts`) by comparing two builds: resources with the same uid in
 * both give header-kind pairs, and same-length payloads give positional pairs for in-payload class ids
 * (component markers) from a candidate list. Used by `cli classids`; the result is pasted into
 * `classIds.ts`. Reads both installs read-only.
 */
import type { Forge } from './forge';

export interface ClassIdPairStats {
  /** old id → (new id → count) */
  kinds: Map<number, Map<number, number>>;
  /** old candidate id → (new value at the same payload offset → count) */
  markers: Map<number, Map<number, number>>;
  pairs: number;
  sameLength: number;
}

export interface DeriveOptions {
  /** Forge file names (in the new build) to compare. */
  forges: string[];
  /** Old-dialect values to look for inside payloads (besides every old header kind). */
  candidates: Iterable<number>;
  /** Skip payloads larger than this for the positional scan (default 4 MiB). */
  maxPayload?: number;
  onForge?: (name: string, i: number, n: number) => void;
}

function bump(m: Map<number, Map<number, number>>, a: number, b: number): void {
  let x = m.get(a);
  if (!x) {
    x = new Map();
    m.set(a, x);
  }
  x.set(b, (x.get(b) ?? 0) + 1);
}

export function collectClassIdPairs(oldForge: Forge, newForge: Forge, opts: DeriveOptions): ClassIdPairStats {
  const kinds = new Map<number, Map<number, number>>();
  const markers = new Map<number, Map<number, number>>();
  const cand = new Set<number>(opts.candidates);
  const maxPayload = opts.maxPayload ?? 4 << 20;
  let pairs = 0;
  let sameLength = 0;
  const d = newForge.index.d;
  // pass 1: header kinds (also widen the marker candidates with every old kind seen)
  const work: { asset: number }[] = [];
  opts.forges.forEach((name, i) => {
    opts.onForge?.(name, i, opts.forges.length);
    const fi = newForge.index.forgeIndexOf(name);
    if (fi < 0) return;
    for (let a = 0; a < d.assetForge.length; a++) if (d.assetForge[a] === fi) work.push({ asset: a });
  });
  for (const { asset } of work) {
    let subs: ReturnType<Forge['reader']['readAsset']>['subs'];
    try {
      subs = newForge.reader.readAsset(asset).subs;
    } catch {
      continue;
    }
    for (const s of subs) {
      let o: ReturnType<Forge['read']>;
      try {
        o = oldForge.read(s.uid);
      } catch {
        o = undefined;
      }
      if (!o || o.uid !== s.uid) continue;
      pairs++;
      bump(kinds, o.kind >>> 0, s.kind >>> 0);
      cand.add(o.kind >>> 0);
      if (o.payload.length !== s.payload.length || o.payload.length > maxPayload) continue;
      sameLength++;
      const ov = new DataView(o.payload.buffer, o.payload.byteOffset, o.payload.length);
      const nv = new DataView(s.payload.buffer, s.payload.byteOffset, s.payload.length);
      for (let i = 0; i + 4 <= o.payload.length; i++) {
        const x = ov.getUint32(i, true);
        if (cand.has(x)) bump(markers, x, nv.getUint32(i, true));
      }
    }
  }
  return { kinds, markers, pairs, sameLength };
}

/**
 * old → new pairs that agree at least `minShare` of the time, with changed values only; drops pairs whose
 * new value collides with an old id or another pair. Header kinds pair by uid, so one sample is enough
 * (a World exists once per map); payload pairs need `minCount` samples.
 */
export function resolveClassIdMap(
  stats: ClassIdPairStats,
  opts: { minCount?: number; minShare?: number } = {},
): Map<number, number> {
  const minCount = opts.minCount ?? 2;
  const minShare = opts.minShare ?? 0.8;
  const best = new Map<number, { to: number; n: number }>();
  const pick = (m: Map<number, Map<number, number>>, min: number) => {
    for (const [a, hist] of m) {
      if (best.has(a)) continue;
      let total = 0;
      let top = 0;
      let topN = 0;
      for (const [b, n] of hist) {
        total += n;
        if (n > topN) {
          top = b;
          topN = n;
        }
      }
      if (topN >= min && topN / total >= minShare && top !== a) best.set(a, { to: top, n: topN });
    }
  };
  pick(stats.kinds, 1); // header kinds first: exact, never positional noise
  pick(stats.markers, minCount);
  const olds = new Set<number>([...stats.kinds.keys(), ...stats.markers.keys()]);
  // several old ids claiming one new id (a uid reused for another class): the best supported wins, ties drop
  const byNew = new Map<number, { from: number; n: number; tie: boolean }>();
  for (const [a, { to, n }] of best) {
    const c = byNew.get(to);
    if (!c || n > c.n) byNew.set(to, { from: a, n, tie: false });
    else if (n === c.n) c.tie = true;
  }
  const out = new Map<number, number>();
  for (const [b, c] of byNew) if (!c.tie && !olds.has(b)) out.set(b, c.from);
  return out; // new → old
}
