/**
 * Decal definition (forge kind 0x65F6B5B2, 70-byte payload; measured on the Y11S3 build, 97 definitions).
 * The replay decal channel (6F97875F) names one per entry: entry `k` = high dword, `type` = low dword of
 * the definition uid. Offsets are relative to the sub-file payload (which starts with the kind u32):
 *
 *   p0   u32 kind 0x65F6B5B2
 *   p4   u64 Material uid (0x505A2021; shader class 5 "decal" for all but one)
 *   p12  u32 flags (0; 4 on the one timed decal)
 *   p16  f32 base size in metres (0.06 bullet holes, 0.09 / 0.1 two special holes, 0.3, 1.0 blood,
 *            1.5 blood pool, 2.0 blood trail)
 *   p20  f32 0.15 blood, 0.001 trail, else 0 (unverified; size jitter?)
 *   p24  f32 projection depth in metres (0.1 bullet holes, 1.0 the others)
 *   p28  u32 atlas rows   p32 u32 atlas columns (2×2 for most holes and blood, 1×4, 1×8, 1×1): the 1×4 /
 *            1×8 atlases are 256×64, 512×256 and 1024×128 textures, so p32 counts cells along the width
 *   p36  u8  timed flag, then f32 p37 / p41 / p45 (0.25 / 1.25 / 0.5 s on the one timed decal: fade in,
 *            hold, fade out — interpretation, not verified against the game)
 *   p49  u8  1 = greyscale textures tinted by the shader (exactly the blood, blood-trail and blood-pool
 *            definitions)
 *   p50…p69 zero, except p69 = 1 on the timed decal
 */
import { view } from '../core/bytes';

export const KIND_DECAL_DEF = 0x65f6b5b2;
export const DECAL_DEF_MIN_PAYLOAD = 50;

export interface DecalDefRecord {
  uid: bigint;
  material: bigint;
  flags: number;
  size: number;
  jitter: number;
  depth: number;
  cols: number;
  rows: number;
  tinted: boolean;
  fade?: { in: number; hold: number; out: number };
}

const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);
const grid = (v: number) => (Number.isInteger(v) && v >= 1 && v <= 16 ? v : 1);

/** Parse a decal definition payload; undefined when it is not one. */
export function parseDecalDef(uid: bigint, p: Uint8Array): DecalDefRecord | undefined {
  if (p.length < DECAL_DEF_MIN_PAYLOAD) return undefined;
  const d = view(p);
  if (d.getUint32(0, true) !== KIND_DECAL_DEF) return undefined;
  const size = finite(d.getFloat32(16, true), 0);
  const rec: DecalDefRecord = {
    uid,
    material: d.getBigUint64(4, true),
    flags: d.getUint32(12, true),
    size: size > 0 && size < 50 ? size : 0,
    jitter: finite(d.getFloat32(20, true), 0),
    depth: Math.max(0, finite(d.getFloat32(24, true), 0)),
    rows: grid(d.getUint32(28, true)),
    cols: grid(d.getUint32(32, true)),
    tinted: p[49] === 1,
  };
  if (p[36] === 1) {
    const t = [37, 41, 45].map((o) => d.getFloat32(o, true));
    if (t.every((x) => Number.isFinite(x) && x >= 0 && x < 600))
      rec.fade = { in: t[0], hold: t[1], out: t[2] };
  }
  return rec;
}

/** Definition uid from a replay entry's `k` (high dword) and `type` (low dword). */
export function decalDefUidOf(k: number, type: number): bigint {
  return (BigInt(k >>> 0) << 32n) | BigInt(type >>> 0);
}
