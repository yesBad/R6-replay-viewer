/**
 * Minimal sfnt (TrueType / OpenType) reader: locate a font inside a byte blob, validate its table
 * directory, compute its byte length, verify checksums and read the naming / style metadata
 * (`name`, `OS/2`, `head`). Written from the OpenType spec (no third-party code). Browser-safe.
 *
 *   offset 0  u32 sfntVersion (0x00010000 | 'OTTO' | 'true')  u16 numTables  u16 searchRange
 *             u16 entrySelector  u16 rangeShift
 *   offset 12 numTables × { tag[4], u32 checksum, u32 offset, u32 length }      (all big-endian)
 */

export const SFNT_TRUETYPE = 0x00010000;
export const SFNT_OTTO = 0x4f54544f; // 'OTTO' (CFF outlines)
export const SFNT_TRUE = 0x74727565; // 'true' (Apple TrueType)
/** `head.checkSumAdjustment` makes the whole-font checksum equal this constant. */
export const SFNT_CHECKSUM_MAGIC = 0xb1b0afba;

export interface SfntTable {
  tag: string;
  checksum: number;
  offset: number;
  length: number;
}

export interface SfntInfo {
  /** Byte offset of the sfnt header inside the blob it was found in. */
  at: number;
  sfntVersion: number;
  /** 'otf' for CFF outlines ('OTTO'), else 'ttf'. */
  ext: 'otf' | 'ttf';
  tables: SfntTable[];
  /** End of the last table (relative to `at`), not padded. */
  byteLength: number;
}

export interface FontNames {
  /** nameID 1 */
  family?: string;
  /** nameID 2 */
  subfamily?: string;
  /** nameID 4 */
  fullName?: string;
  /** nameID 6 */
  postScriptName?: string;
  /** nameID 16 (typographic family) */
  typographicFamily?: string;
  /** nameID 17 (typographic subfamily) */
  typographicSubfamily?: string;
}

export interface FontMeta extends FontNames {
  ext: 'otf' | 'ttf';
  /** CSS weight (OS/2 usWeightClass, or inferred from the subfamily). */
  weight: number;
  italic: boolean;
  numGlyphs?: number;
  tables: string[];
}

const SFNT_VERSIONS = new Set([SFNT_TRUETYPE, SFNT_OTTO, SFNT_TRUE]);

function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}

function isTagChar(c: number): boolean {
  return c >= 0x20 && c <= 0x7e;
}

/**
 * Parse and validate an sfnt table directory at `at`. Returns undefined unless the header is sane:
 * known version, 1..128 tables, printable tags, every table inside `bytes`, and the tables every font
 * needs (`head`, `cmap`, `name`, plus `glyf`/`CFF `/`CFF2` outlines).
 */
export function parseSfntDirectory(bytes: Uint8Array, at = 0): SfntInfo | undefined {
  if (at < 0 || at + 12 > bytes.length) return undefined;
  const sfntVersion = u32be(bytes, at);
  if (!SFNT_VERSIONS.has(sfntVersion)) return undefined;
  const numTables = u16be(bytes, at + 4);
  if (numTables < 1 || numTables > 128 || at + 12 + numTables * 16 > bytes.length) return undefined;
  const avail = bytes.length - at;
  const tables: SfntTable[] = [];
  let end = 12 + numTables * 16;
  for (let i = 0; i < numTables; i++) {
    const r = at + 12 + i * 16;
    for (let k = 0; k < 4; k++) if (!isTagChar(bytes[r + k])) return undefined;
    const tag = String.fromCharCode(bytes[r], bytes[r + 1], bytes[r + 2], bytes[r + 3]);
    const checksum = u32be(bytes, r + 4);
    const offset = u32be(bytes, r + 8);
    const length = u32be(bytes, r + 12);
    if (offset < 12 + numTables * 16 || offset + length > avail) return undefined;
    tables.push({ tag, checksum, offset, length });
    end = Math.max(end, offset + length);
  }
  const has = (t: string) => tables.some((x) => x.tag === t);
  if (!has('head') || !has('cmap') || !has('name')) return undefined;
  if (!has('glyf') && !has('CFF ') && !has('CFF2')) return undefined;
  return { at, sfntVersion, ext: sfntVersion === SFNT_OTTO ? 'otf' : 'ttf', tables, byteLength: end };
}

/**
 * Find the first valid sfnt header in `bytes[from, to)` by searching the version magics
 * (`00 01 00 00`, `OTTO`, `true`) and validating the table directory.
 */
export function findSfnt(bytes: Uint8Array, from = 0, to = bytes.length): SfntInfo | undefined {
  const last = Math.min(to, bytes.length) - 12;
  for (let i = Math.max(0, from); i <= last; i++) {
    const c = bytes[i];
    if (c !== 0x00 && c !== 0x4f && c !== 0x74) continue;
    if (!SFNT_VERSIONS.has(u32be(bytes, i))) continue;
    const info = parseSfntDirectory(bytes, i);
    if (info) return info;
  }
  return undefined;
}

/** Sum of big-endian u32 words (zero-padded to 4 bytes), mod 2^32. */
export function sfntChecksum(bytes: Uint8Array, offset = 0, length = bytes.length - offset): number {
  let sum = 0;
  const end = offset + length;
  let o = offset;
  for (; o + 4 <= end; o += 4) sum = (sum + u32be(bytes, o)) >>> 0;
  if (o < end) {
    let w = 0;
    for (let k = 0; k < 4; k++) w = (w << 8) | (o + k < end ? bytes[o + k] : 0);
    sum = (sum + (w >>> 0)) >>> 0;
  }
  return sum;
}

export interface SfntChecksumReport {
  /** Tables whose stored checksum matches (`head` is computed with checkSumAdjustment zeroed). */
  tablesOk: number;
  tablesBad: string[];
  /** Whole-font checksum equals 0xB1B0AFBA (only meaningful for a complete, standalone font). */
  wholeOk: boolean;
}

/** Verify table checksums and the whole-file checksum of a standalone font (`font[0]` = header). */
export function verifySfntChecksums(font: Uint8Array): SfntChecksumReport {
  const info = parseSfntDirectory(font, 0);
  if (!info) return { tablesOk: 0, tablesBad: ['<directory>'], wholeOk: false };
  let tablesOk = 0;
  const tablesBad: string[] = [];
  for (const t of info.tables) {
    let sum = sfntChecksum(font, t.offset, t.length);
    if (t.tag === 'head' && t.length >= 12) sum = (sum - u32be(font, t.offset + 8)) >>> 0;
    if (sum === t.checksum) tablesOk++;
    else tablesBad.push(t.tag);
  }
  return { tablesOk, tablesBad, wholeOk: sfntChecksum(font) === SFNT_CHECKSUM_MAGIC };
}

/**
 * Byte length of the font starting at `info.at`: the end of the last table rounded up to 4 bytes
 * (clamped to what is available), or `declared` when it is plausible (≥ the table end and available).
 */
export function sfntCarveLength(bytes: Uint8Array, info: SfntInfo, declared?: number): number {
  const avail = bytes.length - info.at;
  if (declared !== undefined && declared >= info.byteLength && declared <= avail) return declared;
  return Math.min(avail, (info.byteLength + 3) & ~3);
}

function table(font: Uint8Array, info: SfntInfo, tag: string): Uint8Array | undefined {
  const t = info.tables.find((x) => x.tag === tag);
  return t ? font.subarray(info.at + t.offset, info.at + t.offset + t.length) : undefined;
}

/** Mac OS Roman bytes 0x80–0xFF → Unicode code points (128 entries). */
export const MAC_ROMAN_HIGH: readonly number[] = [
  0xc4,
  0xc5,
  0xc7,
  0xc9,
  0xd1,
  0xd6,
  0xdc,
  0xe1,
  0xe0,
  0xe2,
  0xe4,
  0xe3,
  0xe5,
  0xe7,
  0xe9,
  0xe8, // 0x80
  0xea,
  0xeb,
  0xed,
  0xec,
  0xee,
  0xef,
  0xf1,
  0xf3,
  0xf2,
  0xf4,
  0xf6,
  0xf5,
  0xfa,
  0xf9,
  0xfb,
  0xfc, // 0x90
  0x2020,
  0xb0,
  0xa2,
  0xa3,
  0xa7,
  0x2022,
  0xb6,
  0xdf,
  0xae,
  0xa9,
  0x2122,
  0xb4,
  0xa8,
  0x2260,
  0xc6,
  0xd8, // 0xA0
  0x221e,
  0xb1,
  0x2264,
  0x2265,
  0xa5,
  0xb5,
  0x2202,
  0x2211,
  0x220f,
  0x3c0,
  0x222b,
  0xaa,
  0xba,
  0x3a9,
  0xe6,
  0xf8, // 0xB0
  0xbf,
  0xa1,
  0xac,
  0x221a,
  0x192,
  0x2248,
  0x2206,
  0xab,
  0xbb,
  0x2026,
  0xa0,
  0xc0,
  0xc3,
  0xd5,
  0x152,
  0x153, // 0xC0
  0x2013,
  0x2014,
  0x201c,
  0x201d,
  0x2018,
  0x2019,
  0xf7,
  0x25ca,
  0xff,
  0x178,
  0x2044,
  0x20ac,
  0x2039,
  0x203a,
  0xfb01,
  0xfb02, // 0xD0
  0x2021,
  0xb7,
  0x201a,
  0x201e,
  0x2030,
  0xc2,
  0xca,
  0xc1,
  0xcb,
  0xc8,
  0xcd,
  0xce,
  0xcf,
  0xcc,
  0xd3,
  0xd4, // 0xE0
  0xf8ff,
  0xd2,
  0xda,
  0xdb,
  0xd9,
  0x131,
  0x2c6,
  0x2dc,
  0xaf,
  0x2d8,
  0x2d9,
  0x2da,
  0xb8,
  0x2dd,
  0x2db,
  0x2c7, // 0xF0
];

function decodeUtf16be(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i] << 8) | b[i + 1]);
  return s;
}
export function decodeMacRoman(b: Uint8Array): string {
  let s = '';
  for (const c of b) s += String.fromCharCode(c < 0x80 ? c : MAC_ROMAN_HIGH[c - 0x80]);
  return s;
}

/** Read the `name` table (prefers Windows/Unicode English records, falls back to Mac Roman). */
export function readFontNames(font: Uint8Array, info: SfntInfo): FontNames {
  const t = table(font, info, 'name');
  if (!t || t.length < 6) return {};
  const count = u16be(t, 2);
  const strOff = u16be(t, 4);
  // score: higher wins
  const best = new Map<number, { score: number; value: string }>();
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > t.length) break;
    const platform = u16be(t, r);
    const encoding = u16be(t, r + 2);
    const language = u16be(t, r + 4);
    const nameId = u16be(t, r + 6);
    const len = u16be(t, r + 8);
    const off = u16be(t, r + 10);
    if (nameId > 17) continue;
    const s = strOff + off;
    if (s + len > t.length) continue;
    const raw = t.subarray(s, s + len);
    let score = 0;
    let value: string;
    if (platform === 3 && (encoding === 1 || encoding === 10)) {
      value = decodeUtf16be(raw);
      score = language === 0x409 ? 30 : 20;
    } else if (platform === 0) {
      value = decodeUtf16be(raw);
      score = 15;
    } else if (platform === 1 && encoding === 0) {
      value = decodeMacRoman(raw);
      score = language === 0 ? 10 : 5;
    } else continue;
    value = value.replace(/\0/g, '').trim();
    if (!value) continue;
    const prev = best.get(nameId);
    if (!prev || score > prev.score) best.set(nameId, { score, value });
  }
  const g = (id: number) => best.get(id)?.value;
  return {
    family: g(1),
    subfamily: g(2),
    fullName: g(4),
    postScriptName: g(6),
    typographicFamily: g(16),
    typographicSubfamily: g(17),
  };
}

const WEIGHT_WORDS: [RegExp, number][] = [
  [/\b(thin|hairline)\b/i, 100],
  [/\b(extra|ultra)[ -]?light\b/i, 200],
  [/\blight\b/i, 300],
  [/\bmedium\b/i, 500],
  [/\b(semi|demi)[ -]?bold\b/i, 600],
  [/\b(extra|ultra)[ -]?bold\b/i, 800],
  [/\b(black|heavy)\b/i, 900],
  [/\bbold\b/i, 700],
];

/** CSS weight from a style name ("Bold Italic" → 700), default 400. */
export function weightFromStyleName(style: string | undefined): number {
  if (!style) return 400;
  for (const [re, w] of WEIGHT_WORDS) if (re.test(style)) return w;
  return 400;
}

/** Names + weight/italic (OS/2, head) of the font at `info.at` in `bytes`. */
export function readFontMeta(bytes: Uint8Array, info: SfntInfo): FontMeta {
  const names = readFontNames(bytes, info);
  const style = names.typographicSubfamily ?? names.subfamily;
  let weight: number | undefined;
  let italic = /\b(italic|oblique)\b/i.test(style ?? '');
  const os2 = table(bytes, info, 'OS/2');
  if (os2 && os2.length >= 64) {
    const w = u16be(os2, 4);
    if (w >= 1 && w <= 9) weight = w * 100;
    else if (w >= 1 && w <= 1000) weight = w;
    if (u16be(os2, 62) & 1) italic = true;
  }
  const head = table(bytes, info, 'head');
  if (head && head.length >= 46 && u16be(head, 44) & 2) italic = true;
  const maxp = table(bytes, info, 'maxp');
  const numGlyphs = maxp && maxp.length >= 6 ? u16be(maxp, 4) : undefined;
  return {
    ...names,
    ext: info.ext,
    weight: weight ?? weightFromStyleName(style),
    italic,
    numGlyphs,
    tables: info.tables.map((t) => t.tag),
  };
}
