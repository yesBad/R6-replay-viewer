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
 */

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

/** Bits without payload. */
const NO_PAYLOAD = 0x01 | 0x02 | 0x04 | 0x200;
const KNOWN_BITS =
  NO_PAYLOAD |
  POSS.slot |
  POSS.team |
  POSS.recFlag |
  POSS.index |
  POSS.viewType |
  POSS.viewed |
  POSS.look |
  POSS.body |
  POSS.spectating |
  POSS.list;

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

/** Parse one possession record (static or frame). Never throws; `exact` = consumed every byte. */
export function parsePossessionRecord(data: Uint8Array): { entries: PossessionEntry[]; exact: boolean } {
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
    if (fl & ~KNOWN_BITS) return { entries, exact: false };
    if (fl & POSS.slot) {
      if (!need(1)) return { entries, exact: false };
      e.slot = data[o++];
    }
    if (fl & POSS.team) {
      if (!need(1)) return { entries, exact: false };
      e.team = data[o++];
    }
    if (fl & POSS.recFlag) {
      if (!need(1)) return { entries, exact: false };
      e.recFlag = data[o++];
    }
    if (fl & POSS.index) {
      if (!need(1)) return { entries, exact: false };
      e.index = data[o++];
    }
    if (fl & POSS.viewType) {
      if (!need(1)) return { entries, exact: false };
      e.viewType = data[o++];
    }
    if (fl & POSS.viewed) {
      if (!need(8)) return { entries, exact: false };
      e.viewed = u64(dv, o);
      o += 8;
    }
    if (fl & POSS.look) {
      if (!need(8)) return { entries, exact: false };
      e.yaw = dv.getFloat32(o, true);
      e.pitch = dv.getFloat32(o + 4, true);
      o += 8;
    }
    if (fl & POSS.body) {
      if (!need(8)) return { entries, exact: false };
      e.body = u64(dv, o);
      o += 8;
    }
    if (fl & POSS.spectating) {
      if (!need(8)) return { entries, exact: false };
      const v = u64(dv, o);
      e.spectating = v === U64_NONE || v === '0' ? null : v;
      o += 8;
    }
    if (fl & POSS.list) {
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
