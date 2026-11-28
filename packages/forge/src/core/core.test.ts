import fs from 'node:fs';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { decompressContainer, parseContainerHeader, parseToc, splitSubFiles } from './container';
import { loadIndex } from './forgeIndex';
import { loadOodle } from './oodle';
import { renderPreview } from './preview';
import { ForgeReader } from './reader';
import { decodeTextureRgba, parseTexturePayload, STRIP_PIXELS, type TexturePayload } from './texture';

function storedContainer(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(19 + 8 + 4 + payload.length);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, 0x1015fa9957fbaa37n, true);
  dv.setUint16(8, 3, true);
  dv.setUint16(10, 0x0f, true);
  dv.setUint16(13, 0x8004, true);
  dv.setUint32(15, 1, true);
  dv.setUint32(19, payload.length, true);
  dv.setUint32(23, payload.length, true);
  out.set(payload, 31);
  return out;
}

describe('forge containers', () => {
  it('parses stored containers, TOC and sub-files', () => {
    const sub = new Uint8Array(8 + 4 + 12 + 4);
    const sdv = new DataView(sub.buffer);
    sdv.setUint16(0, 4, true);
    sdv.setUint16(2, 2, true);
    sdv.setUint32(12, 0x87ce3d94, true);
    sdv.setBigUint64(16, 0x1234n, true);
    sdv.setUint32(24, 0x87ce3d94, true);
    const toc = new Uint8Array(4 + 12);
    const tdv = new DataView(toc.buffer);
    tdv.setUint32(0, 1, true);
    tdv.setBigUint64(4, 0x1234n, true);
    tdv.setUint32(12, sub.length | 0x40000000, true);
    const c = storedContainer(toc);
    const h = parseContainerHeader(c);
    expect(h?.totalSize).toBe(c.length);
    const entries = parseToc(decompressContainer(c, 0, h as NonNullable<typeof h>, undefined));
    expect(entries).toEqual([{ uid: 0x1234n, size: sub.length }]);
    const subs = splitSubFiles(sub, entries);
    expect(subs[0].kind).toBe(0x87ce3d94);
    expect(subs[0].uid).toBe(0x1234n);
  });

  it('parses a texture payload and decodes BC1', async () => {
    const w = 8;
    const h = 8;
    const blocks = new Uint8Array(4 * 8);
    for (let b = 0; b < 4; b++) {
      blocks[b * 8] = 0x00;
      blocks[b * 8 + 1] = 0xf8; // red 565
    }
    const p = new Uint8Array(12 + blocks.length + 48);
    const dv = new DataView(p.buffer);
    p.set([0x3d, 0x4b, 0x0c, 0xc3], 0);
    dv.setUint32(4, blocks.length + 4, true);
    dv.setUint32(8, 7, true);
    p.set(blocks, 12);
    const tr = 12 + blocks.length;
    dv.setUint32(tr, w, true);
    dv.setUint32(tr + 4, h, true);
    dv.setUint32(tr + 32, 2, true);
    const t = parseTexturePayload(p);
    expect(t?.format).toBe('bc1');
    expect(t?.mips[0].byteLength).toBe(32);
    const img = await decodeTextureRgba(t as NonNullable<typeof t>);
    expect(img?.rgba[0]).toBeGreaterThan(240);
    expect(img?.rgba[1]).toBeLessThan(10);
  });

  it('preview rasterizer draws triangles', () => {
    const img = renderPreview([{ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], color: [255, 255, 255] }], {
      width: 64,
      height: 64,
    });
    let lit = 0;
    for (let i = 0; i < 64 * 64; i++) if (img.rgba[i * 4] > 100) lit++;
    expect(lit).toBeGreaterThan(200);
  });
});

/** Compiled texture payload (magic, size, 7, data, 48-byte trailer with w/h/format). */
function texturePayload(formatCode: number, w: number, h: number, data: Uint8Array): Uint8Array {
  const p = new Uint8Array(12 + data.length + 48);
  const dv = new DataView(p.buffer);
  p.set([0x3d, 0x4b, 0x0c, 0xc3], 0);
  dv.setUint32(4, data.length + 4, true);
  dv.setUint32(8, 7, true);
  p.set(data, 12);
  const tr = 12 + data.length;
  dv.setUint32(tr, w, true);
  dv.setUint32(tr + 4, h, true);
  dv.setUint32(tr + 32, formatCode, true);
  return p;
}

/** Deterministic pseudo-random bytes (any byte string is a valid BC1 block stream). */
function noise(n: number, seed = 12345): Uint8Array {
  const data = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    data[i] = s >>> 24;
  }
  return data;
}

function bc1Payload(w: number, h: number, data: Uint8Array, formatCode = 2): TexturePayload {
  return {
    format: 'bc1',
    formatCode,
    rawWidth: w,
    rawHeight: h,
    mipShift: 0,
    width: w,
    height: h,
    texType: 0,
    data,
    mips: [{ offset: 0, byteLength: data.length, width: w, height: h }],
  };
}

describe('texture formats', () => {
  it('decodes format code 0 as BGRA8 with its mip chain', async () => {
    // 2×2 + 1×1 chain
    const data = Uint8Array.from([10, 20, 30, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 50, 60, 70, 80]);
    const t = parseTexturePayload(texturePayload(0, 2, 2, data));
    expect(t?.format).toBe('bgra8');
    expect(t?.mips.map((m) => [m.width, m.byteLength])).toEqual([
      [2, 16],
      [1, 4],
    ]);
    const tex = t as TexturePayload;
    const img = await decodeTextureRgba(tex);
    expect(Array.from(img?.rgba ?? [])).toEqual([30, 20, 10, 255, 3, 2, 1, 4, 7, 6, 5, 8, 11, 10, 9, 12]);
    expect(Array.from((await decodeTextureRgba(tex, 1))?.rgba ?? [])).toEqual([70, 60, 50, 80]);
    // decode never touches the payload
    expect(Array.from(tex.data.subarray(0, 4))).toEqual([10, 20, 30, 255]);
    // too short for one 4 B/px mip → no mips
    expect(parseTexturePayload(texturePayload(0, 2, 2, data.subarray(0, 8)))?.mips).toEqual([]);
  });

  it('infers RGBA16F (8 B/px) or BC6H (1 B/px) for format code 15', () => {
    expect(parseTexturePayload(texturePayload(15, 8, 8, new Uint8Array(8 * 8 * 8)))?.format).toBe('rgba16f');
    const bc6 = parseTexturePayload(texturePayload(15, 8, 8, new Uint8Array(8 * 8)));
    expect(bc6?.format).toBe('bc6h');
    expect(bc6?.mips[0]).toEqual({ offset: 0, byteLength: 64, width: 8, height: 8 });
    // longer than a full BC6H chain but short of RGBA16F: not guessed
    const odd = parseTexturePayload(texturePayload(15, 8, 8, new Uint8Array(200)));
    expect([odd?.format, odd?.mips.length]).toEqual(['unknown', 0]);
  });

  it('decodes BCn by format, not by format code (placeholder code 0)', async () => {
    const red = Uint8Array.from([0x00, 0xf8, 0, 0, 0, 0, 0, 0]);
    const img = await decodeTextureRgba(bc1Payload(4, 4, red, 0));
    expect(Array.from(img?.rgba.subarray(0, 4) ?? [])).toEqual([255, 0, 0, 255]);
  });

  it('returns undefined for truncated block data', async () => {
    expect(await decodeTextureRgba(bc1Payload(8, 8, new Uint8Array(16)))).toBeUndefined();
  });
});

describe('strip decoding', () => {
  it('matches per-block-row decodes for textures above the strip size', async () => {
    const w = 1024;
    const h = 1030; // > STRIP_PIXELS and not block aligned
    expect(w * h).toBeGreaterThan(STRIP_PIXELS);
    const rowBytes = (w / 4) * 8;
    const data = noise(rowBytes * Math.ceil(h / 4));
    const full = await decodeTextureRgba(bc1Payload(w, h, data));
    expect(full?.width).toBe(w);
    expect(full?.height).toBe(h);
    // reference: each block row decoded on its own (one small decoder call each)
    for (const by of [0, 1, 63, 64, 128, 255, 257]) {
      const rows = Math.min(4, h - by * 4);
      const row = await decodeTextureRgba(
        bc1Payload(w, rows, data.subarray(by * rowBytes, (by + 1) * rowBytes)),
      );
      const got = full?.rgba.subarray(by * 4 * w * 4, (by * 4 + rows) * w * 4) ?? [];
      expect(Buffer.from(got).equals(Buffer.from(row?.rgba ?? [1]))).toBe(true);
    }
  });

  it('decodes a 4096² BC1 texture and leaves the decoder healthy', async () => {
    // a single decoder call this size needs 64 MB of output (WASM heap: 16 MB) and used to abort
    const w = 4096;
    const red = [0x00, 0xf8, 0, 0, 0, 0, 0, 0];
    const blue = [0x1f, 0x00, 0, 0, 0, 0, 0, 0];
    const bw = w / 4;
    const data = new Uint8Array(bw * bw * 8);
    for (let by = 0; by < bw; by++)
      for (let bx = 0; bx < bw; bx++) data.set(by < bw / 2 ? red : blue, (by * bw + bx) * 8);
    const big = await decodeTextureRgba(bc1Payload(w, w, data));
    expect(big?.width).toBe(w);
    const px = (x: number, y: number) =>
      Array.from(big?.rgba.subarray((y * w + x) * 4, (y * w + x) * 4 + 4) ?? []);
    expect(px(0, 0)).toEqual([255, 0, 0, 255]);
    expect(px(w - 1, w / 2 - 1)).toEqual([255, 0, 0, 255]);
    expect(px(0, w / 2)).toEqual([0, 0, 255, 255]);
    expect(px(w - 1, w - 1)).toEqual([0, 0, 255, 255]);
    // a following decode still works
    const small = await decodeTextureRgba(bc1Payload(4, 4, Uint8Array.from(red)));
    expect(Array.from(small?.rgba.subarray(0, 4) ?? [])).toEqual([255, 0, 0, 255]);
  });
});

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real forge', () => {
  it('resolves the Thermite-style roleimage chain to a 192 px BC7 icon', async () => {
    const idx = loadIndex(env.forgeIndex, env.gameDir);
    expect(idx?.entryCount).toBeGreaterThan(4_000_000);
    const r = new ForgeReader(idx as NonNullable<typeof idx>, await loadOodle(env.oodleDll));
    const desc = r.read(0x184230139fn);
    expect(desc?.kind).toBe(0x07ca0c90);
    const refs = r.scanRefs(desc?.payload as Uint8Array).map((x) => x.uid);
    expect(refs).toContain(0x18423013a6n);
    const tex = parseTexturePayload(r.read(0x18423013a6n)?.payload as Uint8Array);
    expect(tex?.format).toBe('bc7');
    expect(tex?.width).toBe(192);
    expect(r.read(407193663917n)?.kind).toBe(0xb4f9751b);
    r.close();
  });
  it('decodes real BGRA8, BC6H and 4096² textures in one process', async () => {
    const idx = loadIndex(env.forgeIndex, env.gameDir);
    const r = new ForgeReader(idx as NonNullable<typeof idx>, await loadOodle(env.oodleDll));
    const tex = (uid: bigint) => parseTexturePayload(r.read(uid)?.payload as Uint8Array) as TexturePayload;
    // code 0: GUI 1-up mushroom (stored bottom-up); its face is tan only with the B/R swap
    const mush = tex(357397358966n);
    expect([mush.format, mush.formatCode, mush.width]).toEqual(['bgra8', 0, 256]);
    const m = await decodeTextureRgba(mush);
    const face = m?.rgba.subarray((60 * 256 + 128) * 4, (60 * 256 + 128) * 4 + 4) ?? [];
    expect(face[0] - face[2]).toBeGreaterThan(30);
    // code 15 at 1 B/px: BC6H GUI background, 1392×1056
    const hdr = tex(431312594274n);
    expect([hdr.format, hdr.formatCode, hdr.width, hdr.height]).toEqual(['bc6h', 15, 1392, 1056]);
    expect((await decodeTextureRgba(hdr))?.rgba.length).toBe(1392 * 1056 * 4);
    // 4096² BC7 (one decoder call this size used to abort the WASM decoder for the process)
    const big = tex(30438945138n);
    expect([big.format, big.width, big.height]).toEqual(['bc7', 4096, 4096]);
    expect((await decodeTextureRgba(big))?.width).toBe(4096);
    expect((await decodeTextureRgba(mush))?.rgba).toEqual(m?.rgba);
    r.close();
  }, 120_000);
  it('index file exists', () => {
    expect(fs.statSync(env.forgeIndex).size).toBeGreaterThan(10_000_000);
  });
});
