/**
 * Wwise bank skim for the media index (sound.md §1.2, §3): BKHD (version, bank id, language), DIDX/DATA
 * (embedded media), STID (bank names) and the *source* fields of HIRC Sound (0x02) / MusicTrack (0x0B)
 * objects (pluginId, streamType, sourceID, cacheID, inMemSize). This is not a HIRC parser — the full
 * object model (containers, actions, events) is unit 16's `parseBank`; we only read what the index needs
 * to map streamed/prefetch sources to soundmedia RIFFs. Browser-safe.
 */

const FOURCC_BKHD = 0x44484b42; // 'BKHD'
const FOURCC_DIDX = 0x58444944; // 'DIDX'
const FOURCC_DATA = 0x41544144; // 'DATA'
const FOURCC_HIRC = 0x43524948; // 'HIRC'
const FOURCC_STID = 0x44495453; // 'STID'

/** HIRC object types we read sources from. */
export const HIRC_SOUND = 0x02;
export const HIRC_MUSIC_TRACK = 0x0b;

/** Bank resource class (payload `classId`) and in-memory media class (sound.md §1.2). */
export const CLASS_BANK = 0x82688e42;
export const CLASS_MEDIA = 0x427411a3;

/** FNV-1("sfx") — the language id of non-localised banks. */
export const LANGUAGE_SFX = 0x17705d3e;

export type StreamType = 'inmemory' | 'prefetch' | 'stream';

export interface BankSource {
  /** HIRC object id (Sound or MusicTrack). */
  objectId: number;
  objectType: number;
  pluginId: number;
  streamType: StreamType;
  sourceId: number;
  cacheId: number;
  inMemSize: number;
}

export interface BankEmbeddedMedia {
  id: number;
  /** Offset inside the bank blob. */
  offset: number;
  size: number;
}

export interface BankSkim {
  version: number;
  bankId: number;
  language: number;
  chunks: string[];
  /** HIRC object count (0 without HIRC). */
  objects: number;
  /** Event (0x04) ids in HIRC order. */
  events: number[];
  sources: BankSource[];
  media: BankEmbeddedMedia[];
  /** STID names (bank id → name). */
  names: Map<number, string>;
}

const STREAM: StreamType[] = ['inmemory', 'prefetch', 'stream'];

function fourcc(v: number): string {
  return String.fromCharCode(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

/** Codec plugins (type nibble 1) carry media; source plugins (2) do not. */
export function isCodecPlugin(pluginId: number): boolean {
  return (pluginId & 0x0f) === 1;
}

/**
 * Read an AkBankSourceData at `o` (v154: u32 pluginId, u8 streamType, u32 sourceID, u32 cacheID,
 * u32 inMemSize, u8 sourceBits [, u32 paramSize + params for source plugins]). Returns the source and
 * the offset after it, or undefined when out of bounds.
 */
function readSource(
  dv: DataView,
  o: number,
  end: number,
): { src: Omit<BankSource, 'objectId' | 'objectType'>; next: number } | undefined {
  if (o + 18 > end) return undefined;
  const pluginId = dv.getUint32(o, true);
  const st = dv.getUint8(o + 4);
  const sourceId = dv.getUint32(o + 5, true);
  const cacheId = dv.getUint32(o + 9, true);
  const inMemSize = dv.getUint32(o + 13, true);
  let next = o + 18;
  if ((pluginId & 0x0f) === 2) {
    if (next + 4 > end) return undefined;
    next += 4 + dv.getUint32(next, true);
  }
  return {
    src: { pluginId, streamType: STREAM[st] ?? 'inmemory', sourceId, cacheId, inMemSize },
    next,
  };
}

/** Skim a bank blob (starts with `BKHD`). Undefined if it is not a bank. */
export function skimBank(blob: Uint8Array): BankSkim | undefined {
  if (blob.length < 20) return undefined;
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  if (dv.getUint32(0, true) !== FOURCC_BKHD) return undefined;
  const out: BankSkim = {
    version: 0,
    bankId: 0,
    language: 0,
    chunks: [],
    objects: 0,
    events: [],
    sources: [],
    media: [],
    names: new Map(),
  };
  let didx: { id: number; offset: number; size: number }[] = [];
  let dataAt = -1;
  let p = 0;
  while (p + 8 <= blob.length) {
    const id = dv.getUint32(p, true);
    const len = dv.getUint32(p + 4, true);
    const body = p + 8;
    const end = Math.min(blob.length, body + len);
    out.chunks.push(fourcc(id));
    if (id === FOURCC_BKHD && len >= 12) {
      out.version = dv.getUint32(body, true);
      out.bankId = dv.getUint32(body + 4, true);
      out.language = dv.getUint32(body + 8, true);
    } else if (id === FOURCC_DIDX) {
      didx = [];
      for (let o = body; o + 12 <= end; o += 12)
        didx.push({
          id: dv.getUint32(o, true),
          offset: dv.getUint32(o + 4, true),
          size: dv.getUint32(o + 8, true),
        });
    } else if (id === FOURCC_DATA) {
      dataAt = body;
    } else if (id === FOURCC_HIRC && len >= 4) {
      skimHirc(dv, body, end, out);
    } else if (id === FOURCC_STID && len >= 8) {
      // u32 type, u32 count, count × (u32 id, u8 len, name[len])
      const count = dv.getUint32(body + 4, true);
      let o = body + 8;
      for (let i = 0; i < count && o + 5 <= end; i++) {
        const bid = dv.getUint32(o, true);
        const n = dv.getUint8(o + 4);
        if (o + 5 + n > end) break;
        out.names.set(bid, new TextDecoder().decode(blob.subarray(o + 5, o + 5 + n)));
        o += 5 + n;
      }
    }
    if (len > blob.length - body) break;
    p = body + len;
  }
  if (dataAt >= 0)
    for (const m of didx)
      if (dataAt + m.offset + m.size <= blob.length)
        out.media.push({ id: m.id, offset: dataAt + m.offset, size: m.size });
  return out;
}

function skimHirc(dv: DataView, body: number, end: number, out: BankSkim): void {
  const count = dv.getUint32(body, true);
  out.objects = count;
  let o = body + 4;
  for (let i = 0; i < count && o + 5 <= end; i++) {
    const type = dv.getUint8(o);
    const size = dv.getUint32(o + 1, true);
    const objEnd = Math.min(end, o + 5 + size);
    if (o + 9 <= objEnd) {
      const objectId = dv.getUint32(o + 5, true);
      if (type === HIRC_SOUND) {
        const s = readSource(dv, o + 9, objEnd);
        if (s) out.sources.push({ objectId, objectType: type, ...s.src });
      } else if (type === HIRC_MUSIC_TRACK) {
        // v154 (measured on all 2,420 tracks of the install): u32 numSources right after the id,
        // numSources × AkBankSourceData (contiguous), then a u8 and the playlist — the flags byte some
        // older layouts put first is not there (counts 1/2/6 and codec 0x00040001 line up only this way).
        let q = o + 9;
        if (q + 4 <= objEnd) {
          const n = dv.getUint32(q, true);
          q += 4;
          for (let k = 0; k < n && k < 1024; k++) {
            const s = readSource(dv, q, objEnd);
            if (!s) break;
            out.sources.push({ objectId, objectType: type, ...s.src });
            q = s.next;
          }
        }
      } else if (type === 0x04) out.events.push(objectId);
    }
    o += 5 + size;
  }
}
