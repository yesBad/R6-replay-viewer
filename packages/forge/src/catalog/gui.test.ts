import { describe, expect, it } from 'vitest';
import { toUid } from '../core/bytes';
import type { Forge } from '../core/forge';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import {
  decodeGuiImage,
  decodeTextureSafe,
  decodeUncompressed,
  flipRowsInPlace,
  KIND_GUI_DESCRIPTOR,
  KIND_GUI_IMAGE,
  KIND_GUI_TEX_LOW,
  KIND_GUI_TEX_MEDIUM,
  parseGuiDescriptor,
  parseGuiImageObject,
  resolveGuiImage,
  STRIP_PIXELS,
} from './gui';

const RED = [0x00, 0xf8, 0x00, 0x00, 0, 0, 0, 0]; // BC1 block, colour0 = red 565, all indices 0
const WHITE = [0xff, 0xff, 0x00, 0x00, 0, 0, 0, 0];

/** Descriptor payload laid out like the real 192 px Thermite role image (marker at 57). */
function descriptorPayload(w: number, h: number, tiers: bigint[], slots = 5): Uint8Array {
  const m = 57;
  const p = new Uint8Array(m + 28 + slots * 12 + 16);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_GUI_DESCRIPTOR, true);
  p.set([0x77, 0x7d, 0x69, 0x6f], m);
  dv.setUint32(m + 8, w, true);
  dv.setUint32(m + 12, h, true);
  dv.setUint32(m + 16, 1, true);
  dv.setUint32(m + 20, tiers.length, true);
  dv.setUint32(m + 24, slots, true);
  tiers.forEach((t, i) => {
    dv.setUint32(m + 28 + 4 * i, 1000 + i, true);
    dv.setBigUint64(m + 28 + 4 * slots + 8 * i, t, true);
  });
  return p;
}

function imageObjectPayload(descriptor: bigint): Uint8Array {
  const p = new Uint8Array(19);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_GUI_IMAGE, true);
  dv.setBigUint64(11, descriptor, true);
  return p;
}

/**
 * Compiled texture payload (GUI kind prefix, magic, BC1 blocks, trailer) — see core/texture.ts. Plain
 * texture data (kind 0xC30C4B3D) starts directly with the magic, which is its kind.
 */
function texturePayload(kind: number, w: number, h: number, blocks: number[]): Uint8Array {
  const data = Uint8Array.from(blocks);
  const at = kind === 0xc30c4b3d ? 0 : 4;
  const p = new Uint8Array(at + 12 + data.length + 48);
  const dv = new DataView(p.buffer);
  if (at) dv.setUint32(0, kind, true);
  p.set([0x3d, 0x4b, 0x0c, 0xc3], at);
  dv.setUint32(at + 4, data.length + 4, true);
  dv.setUint32(at + 8, 7, true);
  p.set(data, at + 12);
  const tr = at + 12 + data.length;
  dv.setUint32(tr, w, true);
  dv.setUint32(tr + 4, h, true);
  dv.setUint32(tr + 32, 2, true); // bc1
  return p;
}

function fakeForge(entries: Record<string, { kind: number; payload: Uint8Array }>): Forge {
  return {
    read: (uid: bigint | string | number) => entries[toUid(uid).toString()],
  } as unknown as Forge;
}

describe('GUI descriptor / image object parsing', () => {
  it('parses tier sizes and uids after the marker', () => {
    const d = parseGuiDescriptor(descriptorPayload(192, 192, [0x18423013a5n, 0x18423013a6n]), 7n);
    expect(d).toEqual({
      uid: 7n,
      width: 192,
      height: 192,
      tiers: [
        { uid: 0x18423013a5n, byteSize: 1000 },
        { uid: 0x18423013a6n, byteSize: 1001 },
      ],
    });
  });

  it('rejects implausible descriptors', () => {
    expect(parseGuiDescriptor(new Uint8Array(64), 1n)).toBeUndefined(); // no marker
    expect(parseGuiDescriptor(descriptorPayload(0, 10, [5n]), 1n)).toBeUndefined();
    expect(parseGuiDescriptor(descriptorPayload(20000, 10, [5n]), 1n)).toBeUndefined();
    expect(parseGuiDescriptor(descriptorPayload(10, 10, [0n]), 1n)).toBeUndefined(); // no tiers
    expect(parseGuiDescriptor(descriptorPayload(10, 10, [5n], 40), 1n)).toBeUndefined(); // slots
  });

  it('reads the descriptor uid from an image object', () => {
    expect(parseGuiImageObject(imageObjectPayload(0x123456789an))).toBe(0x123456789an);
    expect(parseGuiImageObject(new Uint8Array(10))).toBeUndefined();
    expect(parseGuiImageObject(new Uint8Array(19))).toBeUndefined();
  });
});

describe('GUI image resolve + decode', () => {
  // 4x8 image: stored bottom-up, so the first stored block row (red) is the bottom of the image.
  const forge = fakeForge({
    '100': { kind: KIND_GUI_IMAGE, payload: imageObjectPayload(200n) },
    '200': { kind: KIND_GUI_DESCRIPTOR, payload: descriptorPayload(4, 8, [300n, 301n]) },
    '300': { kind: KIND_GUI_TEX_LOW, payload: texturePayload(KIND_GUI_TEX_LOW, 4, 4, RED) },
    '301': {
      kind: KIND_GUI_TEX_MEDIUM,
      payload: texturePayload(KIND_GUI_TEX_MEDIUM, 4, 8, [...RED, ...WHITE]),
    },
    '400': { kind: 0xc30c4b3d, payload: texturePayload(0xc30c4b3d, 4, 8, [...RED, ...WHITE]) },
  });

  it('follows image object → descriptor → tiers', () => {
    const r = resolveGuiImage(forge, 100n);
    expect(r).toMatchObject({
      uid: 100n,
      objectUid: 100n,
      width: 4,
      height: 8,
      tiers: [300n, 301n],
      flipY: true,
    });
    expect(resolveGuiImage(forge, '200')?.descriptor?.uid).toBe(200n);
    expect(resolveGuiImage(forge, 999n)).toBeUndefined();
    expect(resolveGuiImage(forge, 300n)?.flipY).toBe(true);
    expect(resolveGuiImage(forge, 400n)?.flipY).toBe(false);
  });

  it('picks tiers by size and flips GUI textures upright', async () => {
    const r = resolveGuiImage(forge, 100n);
    if (!r) throw new Error('unresolved');
    const big = await decodeGuiImage(forge, r);
    expect(big).toMatchObject({ width: 4, height: 8, tierUid: 301n, format: 'bc1' });
    expect(Array.from(big?.rgba.subarray(0, 3) ?? [])).toEqual([255, 255, 255]); // top = white
    expect(big?.rgba[7 * 4 * 4]).toBeGreaterThan(240); // bottom = red
    expect(big?.rgba[7 * 4 * 4 + 1]).toBeLessThan(10);
    expect((await decodeGuiImage(forge, r, 'smallest'))?.tierUid).toBe(300n);
    expect((await decodeGuiImage(forge, r, 4))?.tierUid).toBe(301n);
    expect((await decodeGuiImage(forge, r, 2))?.tierUid).toBe(300n); // nothing fits → smallest
    const plain = resolveGuiImage(forge, 400n);
    const raw = plain ? await decodeGuiImage(forge, plain) : undefined;
    expect(raw?.rgba[1]).toBeLessThan(10); // not flipped: top = red
  });

  it('rejects non-texture kinds and image-object cycles', () => {
    const f = fakeForge({
      '1': { kind: 0x12345678, payload: texturePayload(0x12345678, 4, 4, RED) },
      '2': { kind: KIND_GUI_IMAGE, payload: imageObjectPayload(2n) },
      '3': { kind: KIND_GUI_IMAGE, payload: imageObjectPayload(4n) },
      '4': { kind: KIND_GUI_IMAGE, payload: imageObjectPayload(3n) },
    });
    expect(resolveGuiImage(f, 1n)).toBeUndefined();
    expect(resolveGuiImage(f, 2n)).toBeUndefined();
    expect(resolveGuiImage(f, 3n)).toBeUndefined();
  });

  it('reads tiers lazily and skips unreadable ones', async () => {
    const entries: Record<string, { kind: number; payload: Uint8Array }> = {
      '200': { kind: KIND_GUI_DESCRIPTOR, payload: descriptorPayload(8, 8, [300n, 301n, 302n]) },
      '300': { kind: KIND_GUI_TEX_LOW, payload: texturePayload(KIND_GUI_TEX_LOW, 4, 4, RED) },
      '302': {
        kind: KIND_GUI_TEX_MEDIUM,
        payload: texturePayload(KIND_GUI_TEX_MEDIUM, 8, 8, [...RED, ...RED, ...WHITE, ...WHITE]),
      },
    };
    const reads: string[] = [];
    const f = {
      read: (uid: bigint | string | number) => {
        const k = toUid(uid).toString();
        reads.push(k);
        if (k === '301') throw new Error('unreadable asset');
        return entries[k];
      },
    } as unknown as Forge;
    const r = resolveGuiImage(f, 200n);
    if (!r) throw new Error('unresolved');
    reads.length = 0;
    expect((await decodeGuiImage(f, r, 'smallest'))?.tierUid).toBe(300n);
    expect(reads).toEqual(['300']);
    reads.length = 0;
    expect((await decodeGuiImage(f, r, 'largest'))?.tierUid).toBe(302n);
    expect(reads).toEqual(['302']);
    reads.length = 0;
    expect((await decodeGuiImage(f, r, 4))?.tierUid).toBe(300n);
    expect(reads).toEqual(['300', '301', '302']);
  });

  it('flips rows in place', () => {
    const img = { rgba: Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]), width: 1, height: 3 };
    flipRowsInPlace(img);
    expect(Array.from(img.rgba)).toEqual([3, 3, 3, 3, 2, 2, 2, 2, 1, 1, 1, 1]);
  });
});

describe('uncompressed tiers', () => {
  it('decodes format code 0 as BGRA8', () => {
    const tex: TexturePayload = {
      format: 'unknown',
      formatCode: 0,
      rawWidth: 2,
      rawHeight: 1,
      mipShift: 0,
      width: 2,
      height: 1,
      texType: 0,
      data: Uint8Array.from([10, 20, 30, 255, 1, 2, 3, 4]),
      mips: [],
    };
    expect(Array.from(decodeUncompressed(tex)?.rgba ?? [])).toEqual([30, 20, 10, 255, 3, 2, 1, 4]);
    expect(decodeUncompressed({ ...tex, formatCode: 15 })).toBeUndefined();
    expect(decodeUncompressed({ ...tex, data: tex.data.subarray(0, 4) })).toBeUndefined();
  });
});

describe('strip decoding', () => {
  it('matches a direct decode for textures above the strip size', async () => {
    const w = 1024;
    const h = 1030; // > STRIP_PIXELS and not block aligned
    expect(w * h).toBeGreaterThan(STRIP_PIXELS);
    const blocks = Math.ceil(w / 4) * Math.ceil(h / 4);
    const data = new Uint8Array(blocks * 8);
    let s = 12345;
    for (let i = 0; i < data.length; i++) {
      s = (s * 1103515245 + 12345) >>> 0;
      data[i] = s >>> 24;
    }
    const tex: TexturePayload = {
      format: 'bc1',
      formatCode: 2,
      rawWidth: w,
      rawHeight: h,
      mipShift: 0,
      width: w,
      height: h,
      texType: 0,
      data,
      mips: [{ offset: 0, byteLength: data.length, width: w, height: h }],
    };
    const strips = await decodeTextureSafe(tex);
    const direct = await decodeTextureRgba(tex, 0);
    expect(strips?.width).toBe(w);
    expect(strips?.height).toBe(h);
    expect(Buffer.from(strips?.rgba ?? []).equals(Buffer.from(direct?.rgba ?? [1]))).toBe(true);
  });
});
