/**
 * Field parsers for pawn payloads in the entity channel `E3C4A520` (rec-format.md §2). OWNER: unit 03.
 *
 * A pawn payload is `u32 class, u16 mask, components…`. We decode, per update:
 *  - transform: feet position (mask & 0x180 == 0x180) and body quaternion (mask & 0x280 == 0x280);
 *  - foot IK targets: `[u8 0][u32 CRC32("LeftFoot"|"RightFoot")][f32 x,y,z][f32 1][quat][f32 1]`
 *    (40 bytes from the hash; root-local; the first LeftFoot/RightFoot pair after the transform);
 *  - hand IK targets: `[u8 0x07|0x0b][u32 CRC32("LeftHand"|"RightHand")][u16 id][u64 target entity]`;
 *  - the camera/control block, the LAST component (only a mask-0x04 player-link trailer may follow:
 *    `10 00`, `07` + 10 B or `0f` + 14 B):
 *      [u32 0xA5B2F3A5, u32 1, f32 val, (u8 n, n × 15 B)?]   optional header (may be the whole block)
 *      u32 flags
 *      0x2 quat(view) · 0x8 f32 zoom · 0x10 f32 · 0x20 u64 entity · 0x40 f32 · 0x80 f32 · 0x100 u8 ·
 *      0x200 24 B · 0x400 9 B · 0x40000 u32 n, n × 8 B · 0x80000 u32 0xA644FE30, f32 speed ·
 *      0x4000 u8 stance · 0x8000 u8 lean · u8 terminator (0; or 1 + one extra byte)
 *    The block is located at the last magic header, else by scanning candidate flag offsets backwards
 *    from the end and forward-parsing each one; a candidate must consume the payload exactly
 *    (validated quaternion norm, zoom range, speed marker, small stance/lean). See
 *    docs/units/03-pawn-view.md for the corpus parse rate.
 *  The flag bits above are the Y11S3 layout (`CAM`); `CAM_Y10S4` is the Y10S4 one (second quaternion at
 *  0x4, device-view state at 0x40, the Y11S3 fields from 0x40 up one bit higher, a `20 n` list trailer).
 *  The round's version profile picks the layout (`camLayout` in ./index.ts).
 */

export const BONE = {
  LeftFoot: 0x58988870,
  RightFoot: 0x9b14362c,
  LeftHand: 0xb675f36c,
  RightHand: 0x75f94d30,
} as const;

export const CAM_MAGIC = 0xa5b2f3a5;
export const SPEED_MARKER = 0xa644fe30;
/**
 * Unidentified component (`u32 0x98C11363`, mostly zeros) that some pawns carry just before the camera
 * block: 62 bytes in Y11S3, 61 in Y10S4/Y11S1 (`CamLayout.preCamLength`). When it ENDS a mask-0x08
 * update, that update has no camera block at all.
 */
export const PRE_CAM_COMPONENT = 0x98c11363;
const PRE_CAM_LENGTH = 62;

/** True when the update ends with the pre-camera component, i.e. carries no camera block. */
export function cameraAbsent(b: Uint8Array, dv: DataView, layout: CamLayout = CAM): boolean {
  const n = layout.preCamLength ?? PRE_CAM_LENGTH;
  return b.length >= n && dv.getUint32(b.length - n, true) === PRE_CAM_COMPONENT;
}

/**
 * Camera-block layout: the flag bit of each field (fields are written in this order). The optional fields
 * exist in some versions only; a layout without them never reads them.
 */
export interface CamLayout {
  readonly view: number;
  readonly zoom: number;
  readonly f10: number;
  readonly ent20: number;
  readonly f40: number;
  readonly f80: number;
  readonly b100: number;
  readonly b200: number;
  readonly b400: number;
  readonly stance: number;
  readonly lean: number;
  readonly list: number;
  readonly speed: number;
  /** Y10S4: a second quaternion (16 B) right after the view quaternion (it tracks the view closely). */
  readonly view2?: number;
  /**
   * Y10S4: device-view state, 19 B `{u8, u8 (01 recording player / ff), u8 index, u64 viewed entity,
   * f32 yaw, f32 pitch}` after `ent20` (the possession channel's viewed-device fields, inside the pawn).
   */
  readonly device?: number;
  /**
   * Y10S4: a list component may follow the block: `u8 flag, u16 n, n × entry` (entries hold native
   * pointers; `n = 0` is the usual `20 00 00`).
   */
  readonly trailerList?: { readonly flag: number; readonly entry: number };
  /**
   * Length of the pre-camera component (`PRE_CAM_COMPONENT`) when it is not the Y11S3 62 bytes: Y10S4 and
   * Y11S1 write it one byte shorter (61 B; the camera block, or the end of an update without one, follows).
   */
  readonly preCamLength?: number;
}

export const CAM = {
  view: 0x2,
  zoom: 0x8,
  f10: 0x10,
  /** u64 entity (seen right after spawn: the drone the player was viewing). */
  ent20: 0x20,
  f40: 0x40,
  f80: 0x80,
  b100: 0x100,
  b200: 0x200,
  b400: 0x400,
  stance: 0x4000,
  lean: 0x8000,
  list: 0x40000,
  speed: 0x80000,
} as const;

/**
 * Y10S4 camera block (docs/research/rec-y10s4.md §2): a second quaternion at 0x4 and the device-view struct
 * at 0x40 are new; every Y11S3 field from 0x40 up sits one bit higher. 99.9 % of the flagged updates of
 * the 63 Y10S4 rounds parse exactly.
 */
export const CAM_Y10S4: CamLayout = Object.freeze({
  view: 0x2,
  view2: 0x4,
  zoom: 0x8,
  f10: 0x10,
  ent20: 0x20,
  device: 0x40,
  f40: 0x80,
  f80: 0x100,
  b100: 0x200,
  b200: 0x400,
  b400: 0x800,
  stance: 0x8000,
  lean: 0x10000,
  list: 0x80000,
  speed: 0x100000,
  trailerList: Object.freeze({ flag: 0x20, entry: 65 }),
  preCamLength: 61,
});

function camKnown(c: CamLayout): number {
  return (
    c.view |
    (c.view2 ?? 0) |
    c.zoom |
    c.f10 |
    c.ent20 |
    (c.device ?? 0) |
    c.f40 |
    c.f80 |
    c.b100 |
    c.b200 |
    c.b400 |
    c.stance |
    c.lean |
    c.list |
    c.speed
  );
}

const CAM_KNOWN = camKnown(CAM);
const camKnownCache = new WeakMap<CamLayout, number>();
function knownOf(c: CamLayout): number {
  if (c === CAM) return CAM_KNOWN;
  let k = camKnownCache.get(c);
  if (k === undefined) {
    k = camKnown(c);
    camKnownCache.set(c, k);
  }
  return k;
}

/** Device-view struct size (Y10S4 `device` field). */
const DEVICE_STATE = 19;

export interface CameraBlock {
  /** Offset of the flags u32 in the payload. */
  at: number;
  flags: number;
  /** View quaternion [x,y,z,w] (normalised). */
  q?: [number, number, number, number];
  zoom?: number;
  stance?: number;
  lean?: number;
  speed?: number;
  /** Found via the A5F3B2A5 header (true) or the backward scan only (false). */
  magic: boolean;
}

export interface Transform {
  pos?: [number, number, number];
  q?: [number, number, number, number];
  /** Payload offset just past the transform. */
  end: number;
}

function plausiblePos(x: number, y: number, z: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    Math.abs(x) < 2000 &&
    Math.abs(y) < 2000 &&
    Math.abs(z) < 500
  );
}

function readQuat(dv: DataView, o: number): [number, number, number, number] | undefined {
  const x = dv.getFloat32(o, true);
  const y = dv.getFloat32(o + 4, true);
  const z = dv.getFloat32(o + 8, true);
  const w = dv.getFloat32(o + 12, true);
  const n = Math.hypot(x, y, z, w);
  if (!(Math.abs(n - 1) < 0.01)) return undefined;
  return [x / n, y / n, z / n, w / n];
}

export function dataView(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

/** Feet position + body quaternion (same rule as core/rawTransforms). */
export function readTransform(b: Uint8Array, dv: DataView, mask: number): Transform {
  let off = 6;
  const out: Transform = { end: off };
  if ((mask & 0x180) === 0x180 && b.length >= off + 16) {
    const x = dv.getFloat32(off, true);
    const y = dv.getFloat32(off + 4, true);
    const z = dv.getFloat32(off + 8, true);
    if (plausiblePos(x, y, z)) out.pos = [x, y, z];
    off += 16;
  }
  if ((mask & 0x280) === 0x280 && b.length >= off + 16) {
    out.q = readQuat(dv, off);
    off += 16;
  }
  out.end = off;
  return out;
}

interface FwdResult {
  end: number;
  blk: CameraBlock;
}

/** Forward-parse a camera flags block whose flags u32 is at `s`. Returns null when it is not valid. */
function parseCamAt(b: Uint8Array, dv: DataView, s: number, cam: CamLayout): FwdResult | null {
  if (s < 0 || s + 5 > b.length) return null;
  const fl = dv.getUint32(s, true);
  if (fl & ~knownOf(cam)) return null;
  let o = s + 4;
  const len = b.length;
  const blk: CameraBlock = { at: s, flags: fl, magic: false };
  if (fl & cam.view) {
    if (o + 16 > len) return null;
    const q = readQuat(dv, o);
    if (!q) return null;
    blk.q = q;
    o += 16;
  }
  if (cam.view2 && fl & cam.view2) {
    if (o + 16 > len || !readQuat(dv, o)) return null;
    o += 16;
  }
  if (fl & cam.zoom) {
    if (o + 4 > len) return null;
    const z = dv.getFloat32(o, true);
    if (!(z > 0 && z <= 1.5)) return null;
    blk.zoom = z;
    o += 4;
  }
  if (fl & cam.f10) {
    if (o + 4 > len || !Number.isFinite(dv.getFloat32(o, true))) return null;
    o += 4;
  }
  if (fl & cam.ent20) {
    if (o + 8 > len || dv.getUint32(o + 4, true) !== 0) return null;
    o += 8;
  }
  if (cam.device && fl & cam.device) {
    if (o + DEVICE_STATE > len) return null;
    o += DEVICE_STATE;
  }
  for (const bit of [cam.f40, cam.f80]) {
    if (!(fl & bit)) continue;
    if (o + 4 > len || !Number.isFinite(dv.getFloat32(o, true))) return null;
    o += 4;
  }
  if (fl & cam.b100) o += 1;
  if (fl & cam.b200) o += 24;
  if (fl & cam.b400) o += 9;
  if (fl & cam.list) {
    if (o + 4 > len) return null;
    const n = dv.getUint32(o, true);
    o += 4;
    if (n > 256 || o + n * 8 > len) return null;
    o += n * 8;
  }
  if (fl & cam.speed) {
    if (o + 8 > len || dv.getUint32(o, true) !== SPEED_MARKER) return null;
    const v = dv.getFloat32(o + 4, true);
    if (!(v >= 0 && v < 30)) return null;
    blk.speed = v;
    o += 8;
  }
  if (fl & cam.stance) {
    if (o + 1 > len || b[o] > 2) return null;
    blk.stance = b[o++];
  }
  if (fl & cam.lean) {
    if (o + 1 > len || b[o] > 2) return null;
    blk.lean = b[o++];
  }
  if (o + 1 > len) return null;
  const term = b[o];
  const end = o + 1;
  // terminator 0 (optionally followed by the mask-0x04 player-link trailer) or 1 + one extra byte
  if (term === 0 && end + trailerLength(b, end, cam) === len) return { end, blk };
  if (term === 1 && end === len - 1) return { end, blk };
  return null;
}

/**
 * Length of the small player-link component that follows the camera block in some mask-0x04 updates
 * (`u8 flags` + fields; 0x0f/0x07 forms end with the owning header player id). 0 when absent/unknown.
 * A layout with `trailerList` (Y10S4) also accepts its `u8 flag, u16 n, n × entry` list component.
 */
export function trailerLength(b: Uint8Array, at: number, layout: CamLayout = CAM): number {
  const rest = b.length - at;
  if (rest <= 0) return 0;
  const f = b[at];
  if (f === 0x10 && rest === 2) return 2;
  if (f === 0x07 && rest === 11) return 11;
  if (f === 0x0f && rest === 15) return 15;
  const tl = layout.trailerList;
  if (tl && f === tl.flag && rest >= 3 && rest === 3 + (b[at + 1] | (b[at + 2] << 8)) * tl.entry) return rest;
  return 0;
}

/**
 * Owning player id carried by a pawn's player-link trailer (initial/spawn updates), as a decimal
 * string, or undefined. The caller checks it against the header player ids.
 */
export function trailingPlayerId(b: Uint8Array, dv: DataView): string | undefined {
  if (b.length < 24) return undefined;
  const hi = dv.getUint32(b.length - 4, true);
  const lo = dv.getUint32(b.length - 8, true);
  if (hi === 0 && lo === 0) return undefined;
  return dv.getBigUint64(b.length - 8, true).toString(10);
}

/**
 * View quaternion of a full-state (spawn) camera block: `A5F3B2A5, 1, f32, u8 0, u32 flags(0xffff…),
 * u16, quat`. Undefined when the layout does not match.
 */
export function spawnViewQuat(
  b: Uint8Array,
  dv: DataView,
  from: number,
): [number, number, number, number] | undefined {
  for (let i = from; i + 39 <= b.length; i++) {
    if (b[i] !== 0xa5 || dv.getUint32(i, true) !== CAM_MAGIC || dv.getUint32(i + 4, true) !== 1) continue;
    if (b[i + 12] !== 0) continue;
    const fl = dv.getUint32(i + 13, true);
    if ((fl & 0xffff) !== 0xffff) continue;
    return readQuat(dv, i + 19);
  }
  return undefined;
}

/**
 * Locate and parse the camera block (only call for pawn updates with mask & 0x08). Scans backwards so
 * the block closest to the end wins; empty (flags 0) candidates are only accepted at the magic anchor.
 */
export function parseCameraBlock(
  b: Uint8Array,
  dv: DataView,
  minOffset = 6,
  maxScan = 1600,
  layout: CamLayout = CAM,
): CameraBlock | null {
  const len = b.length;
  if (len < minOffset + 5) return null;
  // 1) magic anchor (last occurrence) when it parses
  let magicAt = -1;
  for (let i = len - 12; i >= minOffset; i--) {
    if (b[i] === 0xa5 && dv.getUint32(i, true) === CAM_MAGIC && dv.getUint32(i + 4, true) === 1) {
      magicAt = i;
      break;
    }
  }
  if (magicAt >= 0) {
    // header only (no flags u32): none of the view fields changed
    const hdrEnd = magicAt + 12;
    if (hdrEnd + trailerLength(b, hdrEnd, layout) === len) return { at: hdrEnd, flags: 0, magic: true };
    const r = parseCamAt(b, dv, hdrEnd, layout);
    if (r) {
      r.blk.magic = true;
      return r.blk;
    }
  }
  // 2) backward scan for a non-empty block that consumes the payload exactly
  const lo = Math.max(minOffset, len - maxScan);
  for (let s = len - 5; s >= lo; s--) {
    if (dv.getUint32(s, true) === 0) continue;
    const r = parseCamAt(b, dv, s, layout);
    if (r) {
      r.blk.magic = magicAt >= 0 && s > magicAt;
      return r.blk;
    }
  }
  return null;
}

export interface FootTargets {
  l?: [number, number, number];
  r?: [number, number, number];
  /** Offset just past the last foot entry that was read. */
  end: number;
}

/** Bytes of one foot IK entry counted from its bone hash. */
const FOOT_ENTRY = 40;

function readFoot(dv: DataView, at: number, len: number): [number, number, number] | undefined {
  // at = offset of the hash; 9 floats follow (pos xyz, 1, quat xyzw, 1) → 40 bytes from the hash
  if (at + FOOT_ENTRY > len) return undefined;
  const x = dv.getFloat32(at + 4, true);
  const y = dv.getFloat32(at + 8, true);
  const z = dv.getFloat32(at + 12, true);
  const one = dv.getFloat32(at + 16, true);
  if (!(Math.abs(one - 1) < 1e-3)) return undefined;
  if (!(Math.abs(x) < 3 && Math.abs(y) < 3 && z > -1.5 && z < 2.5)) return undefined;
  return [x, y, z];
}

/** First LeftFoot/RightFoot targets within `window` bytes after `from`. */
export function parseFeet(b: Uint8Array, dv: DataView, from: number, window = 160): FootTargets {
  const out: FootTargets = { end: from };
  const stop = Math.min(b.length - 4, from + window);
  for (let i = from; i <= stop; i++) {
    if (b[i - 1] !== 0) continue;
    const h = dv.getUint32(i, true);
    if (h === BONE.LeftFoot && !out.l) {
      out.l = readFoot(dv, i, b.length);
      if (out.l) out.end = i + FOOT_ENTRY;
    } else if (h === BONE.RightFoot && !out.r) {
      out.r = readFoot(dv, i, b.length);
      if (out.r) out.end = i + FOOT_ENTRY;
    }
    if (out.l && out.r) break;
  }
  return out;
}

export interface HandTargets {
  left?: string;
  right?: string;
}

function isEntityId(hi: number, lo: number): boolean {
  return hi === 0 && (lo === 0 || lo >>> 28 === 0xf);
}

/** Hand IK target entities (held items) within [from, to). */
export function parseHands(b: Uint8Array, dv: DataView, from: number, to: number): HandTargets {
  const out: HandTargets = {};
  const stop = Math.min(to, b.length - 14);
  for (let i = Math.max(from, 1); i <= stop; i++) {
    const tag = b[i - 1];
    if (tag !== 0x07 && tag !== 0x0b) continue;
    const h = dv.getUint32(i, true);
    if (h !== BONE.LeftHand && h !== BONE.RightHand) continue;
    const lo = dv.getUint32(i + 6, true);
    const hi = dv.getUint32(i + 10, true);
    if (!isEntityId(hi, lo)) continue;
    const id = String(lo);
    if (h === BONE.LeftHand && out.left === undefined) out.left = id;
    if (h === BONE.RightHand && out.right === undefined) out.right = id;
    if (out.left !== undefined && out.right !== undefined) break;
  }
  return out;
}
