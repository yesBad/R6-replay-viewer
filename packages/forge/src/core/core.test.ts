import fs from 'node:fs';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { decompressContainer, parseContainerHeader, parseToc, splitSubFiles } from './container';
import { loadIndex } from './forgeIndex';
import { loadOodle } from './oodle';
import { renderPreview } from './preview';
import { ForgeReader } from './reader';
import { decodeTextureRgba, parseTexturePayload } from './texture';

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
  it('index file exists', () => {
    expect(fs.statSync(env.forgeIndex).size).toBeGreaterThan(10_000_000);
  });
});
