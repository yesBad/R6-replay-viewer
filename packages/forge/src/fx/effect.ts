/**
 * Particle-system resources (unit 44): forge kind `94329D73`, a serialized object graph (objects start
 * `NN 00 F8 FB 00 00 00 00 <u32 class hash>`) holding emitters, curves and parameters. Two things are
 * read here (layout: docs/research/fx.md):
 *
 *  - texture references: u64 uids of TextureMapSpecs (kind 87CE3D94: role u32 @4, map u64 @11). Many
 *    effect-side uids are below 2^32 (high dword 0), which `ForgeReader.scanRefs` skips by design (too
 *    many false positives in generic payloads) — the reason unit 42's search found no particle textures.
 *    Here every u64 is checked against the index and the spec kind, so small uids are found too.
 *  - colour-over-life tables: `04 04 <u16 n> <u32 n·4>` followed by n × [A, R, G, B] f32 (n = 2…150),
 *    sampled uniformly over the particle's life.
 */
import { KIND_TEXTURE_SPEC, parseTextureSpec } from '../material/layout';

export const KIND_EFFECT = 0x94329d73;

export interface FxSubFile {
  kind: number;
  payload: Uint8Array;
}

/** What the effect readers need (a forge, or synthetic records in tests). */
export interface FxRefSource {
  /** Cheap existence check (index lookup). */
  has(uid: bigint): boolean;
  /** Read `uid` (only a location of sub-file kind `kind` when given). Never throws. */
  read(uid: bigint, kind?: number): FxSubFile | undefined;
}

export interface EffectTextureRef {
  /** Byte offset of the spec uid in the effect payload. */
  at: number;
  spec: bigint;
  role: number;
  map: bigint;
}

/** TextureMapSpec references of an effect payload, in payload order (uids < 2^32 included). */
export function effectTextureRefs(src: FxRefSource, payload: Uint8Array, self?: bigint): EffectTextureRef[] {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const out: EffectTextureRef[] = [];
  const seen = new Set<bigint>();
  for (let o = 0; o + 8 <= payload.length; o++) {
    const hi = dv.getUint32(o + 4, true);
    if (hi > 0x00ffffff) continue;
    const lo = dv.getUint32(o, true);
    if (hi === 0 && lo < 1 << 24) continue; // small integers, counts, flags
    const uid = (BigInt(hi) << 32n) | BigInt(lo);
    if (uid === self || seen.has(uid) || !src.has(uid)) continue;
    const r = src.read(uid, KIND_TEXTURE_SPEC);
    if (!r || r.kind !== KIND_TEXTURE_SPEC) continue;
    const spec = parseTextureSpec(r.payload);
    if (!spec) continue;
    seen.add(uid);
    out.push({ at: o, spec: uid, role: spec.role, map: spec.map });
  }
  return out;
}

export interface EffectLut {
  at: number;
  n: number;
  /** Every entry, [A, R, G, B]. */
  entries: [number, number, number, number][];
}

/** Colour-over-life tables of an effect payload (header `04 04 <u16 n> <u32 4n>`, n in 2..1024). */
export function effectLuts(payload: Uint8Array): EffectLut[] {
  const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const out: EffectLut[] = [];
  for (let o = 0; o + 8 <= payload.length; o++) {
    if (payload[o] !== 0x04 || payload[o + 1] !== 0x04) continue;
    const n = dv.getUint16(o + 2, true);
    if (n < 2 || n > 1024 || dv.getUint32(o + 4, true) !== n * 4) continue;
    if (o + 8 + n * 16 > payload.length) continue;
    const entries: [number, number, number, number][] = [];
    let ok = true;
    for (let i = 0; i < n && ok; i++) {
      const e: [number, number, number, number] = [0, 0, 0, 0];
      for (let k = 0; k < 4; k++) {
        const v = dv.getFloat32(o + 8 + i * 16 + k * 4, true);
        if (!Number.isFinite(v) || v < -0.01 || v > 64) ok = false;
        e[k] = v;
      }
      entries.push(e);
    }
    if (!ok) continue;
    out.push({ at: o, n, entries });
    o += 8 + n * 16 - 1;
  }
  return out;
}

/** `count` evenly spaced entries of a table (first and last included), rounded to 3 decimals. */
export function sampleLut(l: EffectLut, count = 8): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  const m = Math.min(count, l.n);
  for (let i = 0; i < m; i++) {
    const e = l.entries[Math.round((i * (l.n - 1)) / Math.max(1, m - 1))];
    out.push(e.map((v) => Math.round(v * 1000) / 1000) as [number, number, number, number]);
  }
  return out;
}
