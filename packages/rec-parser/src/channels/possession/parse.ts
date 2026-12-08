/**
 * Low-level parser for the possession channel `35C4A4AC` (rec-format.md §3). OWNER: unit 03.
 *
 * Static snapshot and every frame record share one layout:
 *   u8 count; count × { u64 playerId, u16 flags, fields… }
 * Records are DELTAS: only flagged fields are present (static = full initial state).
 *
 * Field payloads (verified on all 149,125 static + frame records of the 30 local matches, 100 % parse
 * exactly to the end of the record). Write order is NOT plain bit order — 0x1000 precedes 0x400/0x800:
 *   0x08 u8 slot · 0x10 u8 team · 0x20 u8 (0x01 recording player / 0xff others) · 0x40 u8 index of the
 *   viewed thing (0xff none) · 0x80 u8 view type · 0x100 u64 viewed drone/camera (0 none) ·
 *   0x1000 f32 yaw, f32 pitch (device look angles, radians) · 0x400 u64 body pawn (0 = dead/none) ·
 *   0x800 u64 spectated player id (all-ones = none) · 0x2000 u32 n, n × { u64 playerId, u8 } ·
 *   0x01 / 0x02 / 0x04 / 0x200 carry no payload.
 *
 * Y10S4 (build 9429324, docs/research/rec-y10s4.md §3) has no view-type byte: every field above it moves
 * down one bit (viewed 0x80, no-payload 0x100, body 0x200, spectating 0x400, look 0x800, list 0x1000) and
 * the write order is the same. `POSS_Y10S4` is that layout; the version profile picks one (`ctx.profile`).
 */

/** Bit of each possession field (0 = the layout has no such field) and the bits that carry no payload. */
export interface PossessionBits {
  readonly slot: number;
  readonly team: number;
  readonly recFlag: number;
  readonly index: number;
  readonly viewType: number;
  readonly viewed: number;
  readonly look: number;
  readonly body: number;
  readonly spectating: number;
  readonly list: number;
  /** Bits without payload (defaults to the Y11S3 set when absent). */
  readonly noPayload?: number;
}

export const POSS = {
  slot: 0x08,
  team: 0x10,
  recFlag: 0x20,
  index: 0x40,
  viewType: 0x80,
  viewed: 0x100,
  look: 0x1000,
  body: 0x400,
  spectating: 0x800,
  list: 0x2000,
} as const;

/** Y10S4 possession layout: no view-type byte, the fields above it one bit lower (measured, 39,717 records). */
export const POSS_Y10S4: PossessionBits = Object.freeze({
  slot: 0x08,
  team: 0x10,
  recFlag: 0x20,
  index: 0x40,
  viewType: 0,
  viewed: 0x80,
  look: 0x800,
  body: 0x200,
  spectating: 0x400,
  list: 0x1000,
  noPayload: 0x01 | 0x02 | 0x04 | 0x100,
});

/** Bits without payload. */
const NO_PAYLOAD = 0x01 | 0x02 | 0x04 | 0x200;

function knownBits(p: PossessionBits): number {
  return (
    (p.noPayload ?? NO_PAYLOAD) |
    p.slot |
    p.team |
    p.recFlag |
    p.index |
    p.viewType |
    p.viewed |
    p.look |
    p.body |
    p.spectating |
    p.list
  );
}

const KNOWN_BITS = knownBits(POSS);

const U64_NONE = '18446744073709551615';

export interface PossessionEntry {
  /** Header player id (decimal string). */
  playerId: string;
  flags: number;
  slot?: number;
  team?: number;
  recFlag?: number;
  index?: number;
  viewType?: number;
  /** Viewed drone/camera entity ('0' = none). */
  viewed?: string;
  /** Look angles (radians) while viewing a device. */
  yaw?: number;
  pitch?: number;
  /** Body pawn entity ('0' = none / dead). */
  body?: string;
  /** Spectated player id (undefined when the field says none). */
  spectating?: string | null;
  list?: { playerId: string; value: number }[];
}

export interface PossessionRecord {
  t: number;
  frame: number;
  entries: PossessionEntry[];
  /** Parsed exactly to the end of the record. */
  exact: boolean;
}

function u64(dv: DataView, o: number): string {
  return dv.getBigUint64(o, true).toString(10);
}

/**
 * Parse one possession record (static or frame). Never throws; `exact` = consumed every byte.
 * `bits` is the layout (Y11S3 `POSS` by default, `POSS_Y10S4` for Y10S4).
 */
export function parsePossessionRecord(
  data: Uint8Array,
  bits: PossessionBits = POSS,
): { entries: PossessionEntry[]; exact: boolean } {
  const entries: PossessionEntry[] = [];
  if (data.length < 1) return { entries, exact: false };
  const known = bits === POSS ? KNOWN_BITS : knownBits(bits);
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = data[0];
  let o = 1;
  const need = (k: number) => o + k <= data.length;
  for (let i = 0; i < n; i++) {
    if (!need(10)) return { entries, exact: false };
    const e: PossessionEntry = { playerId: u64(dv, o), flags: dv.getUint16(o + 8, true) };
    o += 10;
    const fl = e.flags;
    if (fl & ~known) return { entries, exact: false };
    if (fl & bits.slot) {
      if (!need(1)) return { entries, exact: false };
      e.slot = data[o++];
    }
    if (fl & bits.team) {
      if (!need(1)) return { entries, exact: false };
      e.team = data[o++];
    }
    if (fl & bits.recFlag) {
      if (!need(1)) return { entries, exact: false };
      e.recFlag = data[o++];
    }
    if (fl & bits.index) {
      if (!need(1)) return { entries, exact: false };
      e.index = data[o++];
    }
    if (fl & bits.viewType) {
      if (!need(1)) return { entries, exact: false };
      e.viewType = data[o++];
    }
    if (fl & bits.viewed) {
      if (!need(8)) return { entries, exact: false };
      e.viewed = u64(dv, o);
      o += 8;
    }
    if (fl & bits.look) {
      if (!need(8)) return { entries, exact: false };
      e.yaw = dv.getFloat32(o, true);
      e.pitch = dv.getFloat32(o + 4, true);
      o += 8;
    }
    if (fl & bits.body) {
      if (!need(8)) return { entries, exact: false };
      e.body = u64(dv, o);
      o += 8;
    }
    if (fl & bits.spectating) {
      if (!need(8)) return { entries, exact: false };
      const v = u64(dv, o);
      e.spectating = v === U64_NONE || v === '0' ? null : v;
      o += 8;
    }
    if (fl & bits.list) {
      if (!need(4)) return { entries, exact: false };
      const c = dv.getUint32(o, true);
      o += 4;
      if (c > 64 || !need(c * 9)) return { entries, exact: false };
      e.list = [];
      for (let k = 0; k < c; k++) {
        e.list.push({ playerId: u64(dv, o), value: data[o + 8] });
        o += 9;
      }
    }
    entries.push(e);
  }
  return { entries, exact: o === data.length };
}
