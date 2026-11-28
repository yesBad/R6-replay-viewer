import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaIndexEntry } from '../../contracts';
import type { Forge } from '../../core/forge';
import { buildIndex } from '../../core/forgeIndex';
import { ForgeReader } from '../../core/reader';
import { CLASS_BANK, CLASS_MEDIA, LANGUAGE_SFX, skimBank } from './bank';
import { deserializeMediaIndex, type MediaIndexWithMeta, serializeMediaIndex } from './cache';
import { buildMediaIndex, mediaLookup, type PrefetchHead, readMediaBytes } from './index';
import { parseMediaHeader } from './riff';
import { scanSoundMedia } from './scan';

// ───────────── synthetic builders (layouts from docs/research/sound.md) ─────────────

class W {
  private parts: Uint8Array[] = [];
  u8(v: number) {
    this.parts.push(Uint8Array.of(v));
    return this;
  }
  u16(v: number) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.parts.push(b);
    return this;
  }
  u32(v: number) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.parts.push(b);
    return this;
  }
  u64(v: bigint) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    this.parts.push(b);
    return this;
  }
  str(s: string) {
    this.parts.push(new TextEncoder().encode(s));
    return this;
  }
  bytes(b: Uint8Array) {
    this.parts.push(b);
    return this;
  }
  zeros(n: number) {
    this.parts.push(new Uint8Array(n));
    return this;
  }
  get length() {
    return this.parts.reduce((s, p) => s + p.length, 0);
  }
  done(): Uint8Array {
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

function chunk(id: string, body: Uint8Array): Uint8Array {
  return new W().str(id).u32(body.length).bytes(body).done();
}

function riff(chunks: Uint8Array[], declaredExtra = 0): Uint8Array {
  const inner = new W().str('WAVE');
  for (const c of chunks) inner.bytes(c);
  const b = inner.done();
  return new W()
    .str('RIFF')
    .u32(b.length + declaredExtra)
    .bytes(b)
    .done();
}

function hashChunk(h: number): Uint8Array {
  return chunk('hash', new W().u32(h).zeros(12).done());
}

function wemVorbis(o: { channels: number; rate: number; samples: number; hash: number; dataLen?: number }) {
  const fmt = new W()
    .u16(0xffff)
    .u16(o.channels)
    .u32(o.rate)
    .u32(12000)
    .u16(0)
    .u16(0)
    .u16(0x30)
    .u16(0)
    .u32(o.channels === 1 ? 0x4101 : 0x3102)
    .u32(o.samples)
    .zeros(0x42 - 0x1c)
    .done();
  return riff([
    chunk('fmt ', fmt),
    hashChunk(o.hash),
    chunk('data', new Uint8Array(o.dataLen ?? 64).fill(7)),
  ]);
}

function wemPcm(o: { channels: number; rate: number; frames: number; hash: number }) {
  const fmt = new W()
    .u16(0xfffe)
    .u16(o.channels)
    .u32(o.rate)
    .u32(o.rate * o.channels * 2)
    .u16(o.channels * 2)
    .u16(16)
    .u16(6)
    .u16(0)
    .u32(o.channels === 1 ? 0x4101 : 0x3102)
    .done();
  const pcm = new Uint8Array(o.frames * o.channels * 2);
  const dv = new DataView(pcm.buffer);
  for (let i = 0; i < o.frames * o.channels; i++)
    dv.setInt16(i * 2, Math.round(8000 * Math.sin(i / 10)), true);
  return riff([chunk('fmt ', fmt), hashChunk(o.hash), chunk('data', pcm)]);
}

function plugGunfire(o: {
  channels: number;
  samples: number;
  slices: [number, number, number][];
  hash: number;
}) {
  const pcm = new Uint8Array(o.samples * o.channels * 2).fill(1);
  const head = new W()
    .u32(0x207)
    .u32(0) // patched below
    .u32(o.samples)
    .u32(o.channels)
    .u32(48000)
    .u32(0)
    .u32(2);
  for (let i = 0; i < 7; i++) head.u32(0xffffffff);
  head.u32(o.slices.length);
  for (const [s, e, t] of o.slices) head.u32(s).u32(e).u32(t);
  head.u32(0);
  const body = new W().bytes(head.done()).bytes(pcm).done();
  new DataView(body.buffer).setUint32(4, body.length, true);
  const inner = new W()
    .bytes(hashChunk(o.hash))
    .bytes(chunk('junk', new Uint8Array(0)))
    .bytes(chunk('data', body));
  const b = inner.done();
  return new W().str('PLUG').u32(b.length).bytes(b).done();
}

interface Src {
  sourceId: number;
  stream: 0 | 1 | 2;
  cacheId: number;
  plugin?: number;
}

function source(s: Src): W {
  return new W()
    .u32(s.plugin ?? 0x00040001)
    .u8(s.stream)
    .u32(s.sourceId)
    .u32(s.cacheId)
    .u32(0)
    .u8(0);
}

function bankBlob(o: { bankId: number; language?: number; sounds: Src[]; music?: Src[][]; name?: string }) {
  const objs: Uint8Array[] = [];
  let oid = 1000;
  for (const s of o.sounds) {
    const body = new W().u32(oid++).bytes(source(s).done()).zeros(12).done();
    objs.push(new W().u8(0x02).u32(body.length).bytes(body).done());
  }
  for (const srcs of o.music ?? []) {
    const w = new W().u32(oid++).u32(srcs.length);
    for (const s of srcs) w.bytes(source(s).done());
    w.u8(0).u32(0).zeros(8);
    const body = w.done();
    objs.push(new W().u8(0x0b).u32(body.length).bytes(body).done());
  }
  const ev = new W().u32(oid++).u8(0).done();
  objs.push(new W().u8(0x04).u32(ev.length).bytes(ev).done());
  const hirc = new W().u32(objs.length);
  for (const x of objs) hirc.bytes(x);
  const bkhd = new W()
    .u32(154)
    .u32(o.bankId)
    .u32(o.language ?? LANGUAGE_SFX)
    .u32(0x10)
    .zeros(24)
    .done();
  const w = new W().bytes(chunk('BKHD', bkhd)).bytes(chunk('HIRC', hirc.done()));
  if (o.name) {
    const n = new TextEncoder().encode(o.name);
    w.bytes(chunk('STID', new W().u32(1).u32(1).u32(o.bankId).u8(n.length).bytes(n).done()));
  }
  return w.done();
}

/** Resource payload of a bank / media asset (+ sub-file header). */
function subFile(uid: bigint, cls: number, wwiseId: number, blob: Uint8Array): Uint8Array {
  const payload = new W().u32(cls).u32(wwiseId).u32(0).u32(blob.length).bytes(blob).zeros(20).done();
  return new W().u16(4).u16(2).u32(0).str('name').u32(cls).u64(uid).bytes(payload).done();
}

const CHUNK = 256 * 1024;
function container(data: Uint8Array): Uint8Array {
  const n = Math.max(1, Math.ceil(data.length / CHUNK));
  const w = new W().u64(0x1015fa9957fbaa37n).u16(3).u16(0x0f).u8(0).u16(0x8004).u32(n);
  for (let i = 0; i < n; i++) {
    const len = Math.min(CHUNK, data.length - i * CHUNK);
    w.u32(len).u32(len);
  }
  for (let i = 0; i < n; i++) w.u32(0).bytes(data.subarray(i * CHUNK, (i + 1) * CHUNK));
  return w.done();
}

function asset(uid: bigint, sub: Uint8Array): Uint8Array {
  const toc = new W()
    .u32(1)
    .u64(uid)
    .u32(sub.length | 0x40000000)
    .zeros(16)
    .done();
  return new W().bytes(container(toc)).bytes(container(sub)).done();
}

/** Forge-like file: header page, then every blob on its own 4 KiB boundary (optional gap pages). */
function writeForgeFile(file: string, blobs: (Uint8Array | 'gap' | 'junk')[]): number[] {
  const w = new W().str('scimitar').u8(0).u32(34);
  w.zeros(4096 - w.length);
  const offsets: number[] = [];
  for (const b of blobs) {
    if (b === 'gap') {
      w.zeros(4096);
      continue;
    }
    if (b === 'junk') {
      w.str('JUNKJUNK').zeros(4096 - 8);
      continue;
    }
    offsets.push(w.length);
    w.bytes(b);
    const pad = (4096 - (w.length % 4096)) % 4096;
    w.zeros(pad);
  }
  w.zeros(4096); // trailer
  fs.writeFileSync(file, w.done());
  return offsets;
}

function setMtime(file: string, iso: string): void {
  const t = new Date(iso);
  fs.utimesSync(file, t, t);
}

function makeForge(gameDir: string): Forge {
  const index = buildIndex(gameDir);
  const reader = new ForgeReader(index, undefined);
  return { gameDir, index, oodle: undefined, reader } as unknown as Forge;
}

// ───────────── unit tests ─────────────

describe('riff/plug headers', () => {
  it('parses Wwise Vorbis, PCM and PLUG headers', () => {
    const v = parseMediaHeader(wemVorbis({ channels: 2, rate: 48000, samples: 239616, hash: 0xdeadbeef }));
    expect(v).toMatchObject({
      kind: 'vorbis',
      channels: 2,
      rate: 48000,
      samples: 239616,
      hash32: 0xdeadbeef,
    });
    const p = parseMediaHeader(wemPcm({ channels: 3, rate: 48000, frames: 100, hash: 7 }));
    expect(p).toMatchObject({ kind: 'pcm', codec: 0xfffe, channels: 3, samples: 100, hash32: 7 });
    const g = parseMediaHeader(
      plugGunfire({
        channels: 1,
        samples: 500,
        slices: [
          [0, 100, 1],
          [100, 500, 2],
        ],
        hash: 9,
      }),
    );
    expect(g).toMatchObject({
      kind: 'plug',
      plugVariant: 'gunfire',
      channels: 1,
      rate: 48000,
      samples: 500,
      hash32: 9,
    });
    expect(parseMediaHeader(new TextEncoder().encode('NOPE0000WAVE'))).toBe('magic');
    const odd = wemVorbis({ channels: 1, rate: 44100, samples: 1, hash: 1 });
    new DataView(odd.buffer).setUint16(20, 0x0002, true); // ADPCM tag
    expect(parseMediaHeader(odd)).toBe('codec');
  });

  it('skims banks: BKHD, Sound and MusicTrack sources, STID', () => {
    const b = skimBank(
      bankBlob({
        bankId: 0x61be5b7f,
        sounds: [
          { sourceId: 11, stream: 0, cacheId: 0 },
          { sourceId: 12, stream: 2, cacheId: 0xabc },
          { sourceId: 13, stream: 0, cacheId: 0, plugin: 0x03200802 },
        ],
        music: [
          [
            { sourceId: 21, stream: 1, cacheId: 0x21 },
            { sourceId: 22, stream: 1, cacheId: 0x22 },
          ],
        ],
        name: 'BNK_Test',
      }),
    );
    expect(b?.version).toBe(154);
    expect(b?.bankId).toBe(0x61be5b7f);
    expect(b?.language).toBe(LANGUAGE_SFX);
    expect(b?.objects).toBe(5);
    expect(b?.events.length).toBe(1);
    expect(b?.names.get(0x61be5b7f)).toBe('BNK_Test');
    expect(b?.sources.map((s) => [s.sourceId, s.streamType, s.cacheId])).toEqual([
      [11, 'inmemory', 0],
      [12, 'stream', 0xabc],
      [13, 'inmemory', 0],
      [21, 'prefetch', 0x21],
      [22, 'prefetch', 0x22],
    ]);
  });

  it('round-trips the binary cache', () => {
    const idx: MediaIndexWithMeta = {
      version: 1,
      builtAt: '2026-01-01T00:00:00.000Z',
      banks: [{ id: 5, uid: '123', forge: 'a.forge', size: 9, name: 'X' }],
      media: [
        {
          id: 0xffffffff,
          hash32: 0x80000001,
          kind: 'plug',
          source: 'inmemory',
          forge: 'a.forge',
          resourceUid: '424242424242',
          offset: 16,
          length: 99,
          channels: 3,
          rate: 48000,
          samples: 12,
          bankId: 5,
        },
        {
          id: 2,
          kind: 'vorbis',
          source: 'stream',
          forge: 'b.forge',
          resourceUid: '0',
          offset: 5 * 2 ** 32,
          length: 4,
          channels: 1,
          rate: 44100,
        },
      ],
      stats: { banks: 1, inMemory: 1, riff: 1, streamedResolved: 1, streamedTotal: 1 },
      key: 'k',
      extra: { a: 1 },
    };
    const back = deserializeMediaIndex(serializeMediaIndex(idx));
    expect(back.media).toEqual(idx.media);
    expect(back.banks).toEqual(idx.banks);
    expect(back.stats).toEqual(idx.stats);
    expect(back.key).toBe('k');
    expect(() => deserializeMediaIndex(new Uint8Array(32))).toThrow();
  });
});

describe('buildMediaIndex (synthetic install)', () => {
  let dir: string;
  let forge: Forge;
  let riffOffsets: number[];
  const HEAD = wemVorbis({ channels: 2, rate: 48000, samples: 48000, hash: 0xbbbb, dataLen: 64 });
  // full soundmedia files; prefetch heads are their first bytes (RIFF size field intact)
  const FULL_B = wemVorbis({ channels: 2, rate: 48000, samples: 48000, hash: 0xbbbb, dataLen: 5000 });
  const FULL_E = wemVorbis({ channels: 1, rate: 24000, samples: 4000, hash: 0xeeee });
  const FULL_BC = wemVorbis({ channels: 1, rate: 48000, samples: 900, hash: 0xbcbc, dataLen: 3000 });
  const prefix = (full: Uint8Array, cut: number) => full.slice(0, full.length - cut);

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-media-'));
    // base soundbank forge (older)
    const base = path.join(dir, 'datapc64_merged_bnk_soundbank.forge');
    const bankV1 = bankBlob({ bankId: 100, sounds: [{ sourceId: 1, stream: 0, cacheId: 0 }] });
    const bankV2 = bankBlob({
      bankId: 100,
      name: 'BNK_Synthetic',
      sounds: [
        { sourceId: 1, stream: 0, cacheId: 0 },
        { sourceId: 2, stream: 2, cacheId: 0xaaaa },
        { sourceId: 3, stream: 1, cacheId: 0xbbbb },
        { sourceId: 8, stream: 2, cacheId: 0xdddd },
        { sourceId: 9, stream: 1, cacheId: 0xf0f0 }, // prefetch head with no stream copy
        { sourceId: 12, stream: 1, cacheId: 0xbcbc }, // prefetch head declaring another size than its RIFF
        { sourceId: 11, stream: 0, cacheId: 0xabab }, // in-memory source only found by cacheID
        { sourceId: 6, stream: 0, cacheId: 0, plugin: 0x03200802 },
      ],
      music: [[{ sourceId: 4, stream: 2, cacheId: 0xcccc }]],
    });
    // prefetch heads: the RIFF declares more bytes than the in-memory blob holds
    const truncatedHead = (hash: number, declaredExtra: number) =>
      riff(
        [
          chunk(
            'fmt ',
            HEAD.subarray(20, 20 + 0x42), // reuse the vorbis fmt body
          ),
          hashChunk(hash),
          chunk('data', new Uint8Array(16)),
        ],
        declaredExtra,
      );
    writeForgeFile(base, [
      asset(0x1001n, subFile(0x1001n, CLASS_BANK, 100, bankV1)),
      asset(
        0x2001n,
        subFile(0x2001n, CLASS_MEDIA, 1, wemVorbis({ channels: 1, rate: 48000, samples: 10, hash: 0x11 })),
      ),
      asset(0x2003n, subFile(0x2003n, CLASS_MEDIA, 3, prefix(FULL_B, 4000))),
      asset(0x2009n, subFile(0x2009n, CLASS_MEDIA, 9, truncatedHead(0xf0f0, 100000))),
      // same hash as RIFF 0xbcbc, but declares 100000 more bytes than that RIFF has
      asset(0x2012n, subFile(0x2012n, CLASS_MEDIA, 12, truncatedHead(0xbcbc, 100000))),
      // head of RIFF 0xeeee that no bank source links: resolves by its own hash32
      asset(0x2013n, subFile(0x2013n, CLASS_MEDIA, 13, prefix(FULL_E, 32))),
      asset(
        0x2005n,
        subFile(0x2005n, CLASS_MEDIA, 5, wemPcm({ channels: 2, rate: 48000, frames: 480, hash: 0x55 })),
      ),
      asset(
        0x2006n,
        subFile(
          0x2006n,
          CLASS_MEDIA,
          6,
          plugGunfire({
            channels: 1,
            samples: 300,
            slices: [
              [0, 100, 1],
              [100, 300, 2],
            ],
            hash: 0x66,
          }),
        ),
      ),
      asset(
        0x2007n,
        subFile(0x2007n, CLASS_MEDIA, 7, wemVorbis({ channels: 1, rate: 48000, samples: 7, hash: 0x77 })),
      ),
    ]);
    setMtime(base, '2026-07-15T00:00:00Z');
    // patch soundbank forge (newer): bank 100 v2 and media 7 (now stereo)
    const patch = path.join(dir, 'datapc64_merged_bnk_000000005_soundbank.forge');
    writeForgeFile(patch, [
      asset(0x1101n, subFile(0x1101n, CLASS_BANK, 100, bankV2)),
      asset(
        0x2107n,
        subFile(0x2107n, CLASS_MEDIA, 7, wemVorbis({ channels: 2, rate: 48000, samples: 7, hash: 0x77 })),
      ),
    ]);
    setMtime(patch, '2026-09-03T00:00:00Z');
    // soundmedia forges (raw RIFFs, gaps and a junk page in between)
    const media = path.join(dir, 'datapc64_merged_bnk_soundmedia.forge');
    riffOffsets = writeForgeFile(media, [
      wemVorbis({ channels: 2, rate: 48000, samples: 1000, hash: 0xaaaa, dataLen: 9000 }), // spans pages
      'gap',
      FULL_B,
      'junk',
      wemVorbis({ channels: 6, rate: 48000, samples: 2000, hash: 0xcccc }),
      wemVorbis({ channels: 1, rate: 48000, samples: 3000, hash: 0xdddd }),
      FULL_E,
      wemVorbis({ channels: 1, rate: 22050, samples: 5000, hash: 0xabab }),
    ]);
    setMtime(media, '2026-07-15T00:00:00Z');
    const mediaPatch = path.join(dir, 'datapc64_merged_bnk_117497391_soundmedia.forge');
    writeForgeFile(mediaPatch, [
      wemVorbis({ channels: 2, rate: 44100, samples: 3000, hash: 0xdddd }),
      FULL_BC,
    ]);
    setMtime(mediaPatch, '2026-09-22T00:00:00Z');
    forge = makeForge(dir);
  });

  afterAll(() => {
    forge?.reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('scans soundmedia pages across gaps and junk', () => {
    const found: number[] = [];
    const st = scanSoundMedia(path.join(dir, 'datapc64_merged_bnk_soundmedia.forge'), (m) =>
      found.push(m.offset),
    );
    expect(found).toEqual(riffOffsets);
    expect(st.riffs).toBe(6);
  });

  it('indexes banks, in-memory media and RIFFs with newest-forge precedence', async () => {
    const heads = new Map<number, [PrefetchHead, MediaIndexEntry | undefined]>();
    const idx = (await buildMediaIndex(forge, {
      onPrefetchHead: (h, e) => heads.set(h.id, [h, e]),
    })) as MediaIndexWithMeta;
    expect([...heads.keys()].sort((a, b) => a - b)).toEqual([3, 9, 12, 13]);
    expect(heads.get(3)?.[0]).toMatchObject({
      hash32: 0xbbbb,
      size: FULL_B.length,
      length: FULL_B.length - 4000,
    });
    expect(heads.get(3)?.[1]).toMatchObject({ id: 3, source: 'prefetch', length: FULL_B.length });
    expect(heads.get(9)?.[1]).toBeUndefined();
    expect(idx.stats).toEqual({ banks: 1, inMemory: 8, riff: 8, streamedResolved: 5, streamedTotal: 6 });
    expect(idx.banks).toHaveLength(1);
    expect(idx.banks[0]).toMatchObject({
      id: 100,
      forge: 'datapc64_merged_bnk_000000005_soundbank.forge',
      name: 'BNK_Synthetic',
    });
    const { byId, byHash } = mediaLookup(idx);
    const get = (id: number) => byId.get(id) as MediaIndexEntry;
    expect(get(1)).toMatchObject({ kind: 'vorbis', source: 'inmemory', channels: 1, bankId: 100 });
    expect(get(2)).toMatchObject({ source: 'stream', resourceUid: '0', hash32: 0xaaaa, samples: 1000 });
    // prefetch → the complete stream RIFF, not the in-memory head
    expect(get(3)).toMatchObject({
      source: 'prefetch',
      resourceUid: '0',
      hash32: 0xbbbb,
      length: FULL_B.length,
      forge: 'datapc64_merged_bnk_soundmedia.forge',
    });
    expect(get(4)).toMatchObject({ source: 'stream', channels: 6 });
    // newest soundmedia forge wins for hash 0xdddd
    expect(get(8)).toMatchObject({ forge: 'datapc64_merged_bnk_117497391_soundmedia.forge', rate: 44100 });
    expect(get(5)).toMatchObject({ kind: 'pcm', channels: 2, samples: 480 });
    expect(get(6)).toMatchObject({ kind: 'plug', channels: 1, samples: 300 });
    // newest soundbank forge wins for media 7
    expect(get(7)).toMatchObject({ channels: 2, forge: 'datapc64_merged_bnk_000000005_soundbank.forge' });
    // unreferenced RIFF keeps id = hash32
    expect(get(0xeeee)).toMatchObject({ source: 'stream', rate: 24000 });
    expect(byHash.get(0xcccc)?.id).toBe(4);
    expect(idx.media.map((e) => e.id)).toEqual([...idx.media.map((e) => e.id)].sort((a, b) => a - b));
    expect(new Set(idx.media.map((e) => e.id)).size).toBe(idx.media.length);
    expect(idx.extra?.prefetchHeads).toBe(4);
    // head 3 links to a RIFF of the size it declares; head 12's RIFF has another size, and the bank's
    // cacheID still wins (the RIFF is a complete file on its own)
    expect(idx.extra?.prefetchLinked).toBe(1);
    expect(idx.extra?.prefetchSizeMismatch).toBe(1);
    expect(idx.extra?.prefetchHashMismatch).toBe(0);
    expect(get(12)).toMatchObject({
      source: 'prefetch',
      resourceUid: '0',
      hash32: 0xbcbc,
      length: FULL_BC.length,
    });
    // a head no bank links resolves by its own hash32 (same declared size); the RIFF keeps its hash-id
    expect(get(13)).toMatchObject({
      source: 'prefetch',
      resourceUid: '0',
      hash32: 0xeeee,
      length: FULL_E.length,
    });
    expect(get(0xeeee)).toMatchObject({ source: 'stream', length: FULL_E.length });
    expect(idx.extra?.prefetchHeadsByHash).toBe(1);
    // a truncated prefetch head alone is not playable; an in-memory source resolved by cacheID gets no
    // second hash-id entry
    expect(byId.has(9)).toBe(false);
    expect(idx.extra?.prefetchHeadsUnresolved).toBe(1);
    expect(get(11)).toMatchObject({ hash32: 0xabab, rate: 22050, resourceUid: '0' });
    expect(byId.has(0xabab)).toBe(false);
    expect(idx.extra?.unreferencedRiffs).toBe(1);

    for (const e of idx.media) {
      const b = readMediaBytes(forge, e);
      expect(b, `media ${e.id}`).toBeDefined();
      const info = parseMediaHeader(b as Uint8Array);
      expect(typeof info).toBe('object');
      if (typeof info === 'object') {
        expect(info.size).toBe(e.length);
        expect(info.hash32).toBe(e.hash32);
        expect(info.kind).toBe(e.kind);
      }
    }
  });

  it('persists the index and invalidates on forge changes', async () => {
    const cachePath = path.join(dir, 'cache', 'media-index.bin');
    const a = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(a.timings?.load).toBeUndefined();
    expect(fs.existsSync(cachePath)).toBe(true);
    const b = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(b.timings?.load).toBeDefined();
    expect(b.media).toEqual(a.media);
    expect(b.banks).toEqual(a.banks);
    setMtime(path.join(dir, 'datapc64_merged_bnk_117497391_soundmedia.forge'), '2026-09-23T00:00:00Z');
    const c = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(c.timings?.load).toBeUndefined();
    expect(c.key).not.toBe(a.key);
    const d = (await buildMediaIndex(forge, { cachePath, force: true })) as MediaIndexWithMeta;
    expect(d.timings?.load).toBeUndefined();
  });

  it('uses a JSON cache, including the one the sound job writes', async () => {
    const cachePath = path.join(dir, 'cache', 'sound', 'media-index.json');
    const a = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    const onDisk = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as MediaIndexWithMeta;
    expect(onDisk.version).toBe(1);
    expect(onDisk.key).toBe(a.key);
    const b = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(b.timings?.load).toBeDefined();
    expect(b.media).toEqual(a.media);
    expect(b.stats).toEqual(a.stats);
    // core/jobs.ts: `fs.writeFileSync(<cache>/sound/media-index.json, JSON.stringify(await buildMediaIndex(forge)))`
    fs.writeFileSync(cachePath, JSON.stringify(await buildMediaIndex(forge)));
    const c = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(c.timings?.load).toBeDefined();
    expect(c.media).toEqual(a.media);
    // a stub / truncated / foreign file is rebuilt and replaced
    for (const junk of ['{"version":1}', '{"version":1,"media":[', 'R6MI']) {
      fs.writeFileSync(cachePath, junk);
      const d = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
      expect(d.timings?.load).toBeUndefined();
      expect(d.media).toEqual(a.media);
      expect((JSON.parse(fs.readFileSync(cachePath, 'utf8')) as MediaIndexWithMeta).media).toHaveLength(
        a.media.length,
      );
    }
  });
});
