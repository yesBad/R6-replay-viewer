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
 * Those are the Y11S3 bits (`POSS`). Y10S4 (build 9429324, docs/research/rec-y10s4.md §3) has no view-type
 * byte: every field above it moves down one bit (viewed 0x80, no-payload 0x100, body 0x200, spectating
 * 0x400, look 0x800, list 0x1000). Y11S4 moved them again (`POSS_Y11S4`). The write order is the same in
 * every layout; the version profile picks the set (`ctx.profile`).
 */

/**
 * Entry flag bits of one possession layout (a version profile picks it; 0 = the field does not exist).
 * Fields are written in this order: slot, team, recFlag, index, viewType, viewed, look, body, spectating,
 * list, whatever their bit values.
 */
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
  /** Bits that carry no payload. */
  readonly noPayload: number;
}

/** Y11S3 layout (rec-format.md §3). */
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
  noPayload: 0x01 | 0x02 | 0x04 | 0x200,
} as const satisfies PossessionBits;

/** Y10S4 layout: no view-type byte, the fields above it one bit lower (measured, 39,717 records). */
export const POSS_Y10S4 = {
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
} as const satisfies PossessionBits;

/**
 * Y11S4 layout (build 10050079, docs/research/rec-y11s4.md §1): the `index` (old 0x40) and `viewType`
 * (old 0x80) fields are gone and every higher bit moved down two places (viewed 0x100 → 0x40, the
 * payload-less 0x200 → 0x80, body 0x400 → 0x100, spectating 0x800 → 0x200, look 0x1000 → 0x400,
 * list 0x2000 → 0x800). The write order is unchanged.
 */
export const POSS_Y11S4 = {
  slot: 0x08,
  team: 0x10,
  recFlag: 0x20,
  index: 0,
  viewType: 0,
  viewed: 0x40,
  look: 0x400,
  body: 0x100,
  spectating: 0x200,
  list: 0x800,
  noPayload: 0x01 | 0x02 | 0x04 | 0x80,
} as const satisfies PossessionBits;

function knownBits(b: PossessionBits): number {
  return (
    b.noPayload |
    b.slot |
    b.team |
    b.recFlag |
    b.index |
    b.viewType |
    b.viewed |
    b.look |
    b.body |
    b.spectating |
    b.list
  );
}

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
 * Parse one possession record (static or frame) with a profile's bit layout (default Y11S3 `POSS`;
 * `POSS_Y10S4`, `POSS_Y11S4`). Never throws; `exact` = consumed every byte.
 */
export function parsePossessionRecord(
  data: Uint8Array,
  bits: PossessionBits = POSS,
): { entries: PossessionEntry[]; exact: boolean } {
  const known = knownBits(bits);
  const entries: PossessionEntry[] = [];
  if (data.length < 1) return { entries, exact: false };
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
