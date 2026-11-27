import { describe, expect, it } from 'vitest';
import { decodePng, encodePng } from '../core/png';
import { ADVANCE, drawText, GLYPH_H, textWidth } from './pixelFont';
import { fitSize, imageStats, renderSheet, resizeRgba, sheetLayout } from './sheet';

function solid(w: number, h: number, rgba: [number, number, number, number]) {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) out.set(rgba, i * 4);
  return { rgba: out, width: w, height: h };
}

describe('sheet layout', () => {
  const opts = { thumb: 96, perSheet: 100, captionLines: 2, scale: 2, captionChars: 14, headerLines: 2 };

  it('lays out a square grid of non-overlapping cells inside the sheet', () => {
    const l = sheetLayout(100, opts);
    expect(l.cols).toBe(10);
    expect(l.rows).toBe(10);
    expect(l.cells).toHaveLength(100);
    // caption text must fit its cell
    expect(l.cellW - l.pad).toBeGreaterThanOrEqual(textWidth('0'.repeat(14), 2));
    expect(l.cellH).toBe(96 + 2 + 2 * l.lineH + l.pad);
    for (const c of l.cells) {
      expect(c.tx).toBeGreaterThanOrEqual(c.x);
      expect(c.tx + opts.thumb).toBeLessThanOrEqual(c.x + l.cellW);
      expect(c.ty).toBeGreaterThanOrEqual(l.headerH);
      expect(c.cy + 2 * l.lineH).toBeLessThanOrEqual(l.height);
      expect(c.x + l.cellW).toBeLessThanOrEqual(l.width);
    }
    // row-major order, distinct origins
    expect(l.cells[1].x - l.cells[0].x).toBe(l.cellW);
    expect(l.cells[10].y - l.cells[0].y).toBe(l.cellH);
    expect(new Set(l.cells.map((c) => `${c.x},${c.y}`)).size).toBe(100);
  });

  it('shrinks the last sheet to the rows it needs', () => {
    const l = sheetLayout(23, opts);
    expect(l.cols).toBe(10);
    expect(l.rows).toBe(3);
    expect(l.height).toBe(l.pad + l.headerH + 3 * l.cellH);
    expect(sheetLayout(1, { ...opts, perSheet: 2 }).cols).toBe(2);
  });

  it('widens cells for long captions', () => {
    const narrow = sheetLayout(4, { ...opts, captionChars: 4 });
    const wide = sheetLayout(4, { ...opts, captionChars: 30 });
    expect(narrow.cellW).toBe(96 + narrow.pad);
    expect(wide.cellW).toBe(textWidth('0'.repeat(30), 2) + wide.pad);
  });
});

describe('thumbnails', () => {
  it('fits images into the thumbnail box (integer upscale, proportional downscale)', () => {
    expect(fitSize(16, 16, 96)).toEqual({ w: 96, h: 96 });
    expect(fitSize(24, 12, 96)).toEqual({ w: 96, h: 48 });
    expect(fitSize(8, 8, 96, 4)).toEqual({ w: 32, h: 32 });
    expect(fitSize(3840, 2160, 96)).toEqual({ w: 96, h: 54 });
    expect(fitSize(20, 52, 96)).toEqual({ w: 20, h: 52 });
  });

  it('box-filters on shrink and keeps colour under transparency', () => {
    const src = solid(4, 4, [255, 0, 0, 255]);
    for (let i = 0; i < 8; i++) src.rgba[i * 4 + 3] = 0; // top half transparent
    const out = resizeRgba(src, 2, 2);
    expect(out.width).toBe(2);
    expect(out.rgba[3]).toBe(0); // top-left: fully transparent
    expect(out.rgba[2 * 4 * 1 + 3]).toBe(255); // bottom-left: opaque
    expect(out.rgba[2 * 4 * 1]).toBe(255); // still red
    const up = resizeRgba(solid(2, 2, [1, 2, 3, 4]), 6, 6);
    expect(Array.from(up.rgba.subarray(0, 4))).toEqual([1, 2, 3, 4]);
  });

  it('classifies glyphs, coloured alpha images and opaque images', () => {
    const glyph = solid(8, 8, [255, 255, 255, 0]);
    for (let i = 0; i < 16; i++) glyph.rgba.set([255, 255, 255, 255], i * 4);
    expect(imageStats(glyph).cls).toBe('glyph');
    const coloured = solid(8, 8, [0, 0, 0, 0]);
    for (let i = 0; i < 16; i++) coloured.rgba.set([255, 30, 30, 255], i * 4);
    expect(imageStats(coloured).cls).toBe('alpha');
    expect(imageStats(solid(8, 8, [10, 200, 30, 255])).cls).toBe('opaque');
    expect(imageStats(solid(8, 8, [0, 0, 0, 0])).cls).toBe('empty');
  });
});

describe('pixel font + sheet rendering', () => {
  it('draws captions with the 3x5 font', () => {
    const img = solid(40, 10, [0, 0, 0, 255]);
    drawText(img, 0, 0, '10', [255, 255, 255], 1);
    expect(textWidth('10', 1)).toBe(2 * ADVANCE - 1);
    // "1" glyph row 0 is 010 → pixel (1,0) lit, (0,0) dark
    expect(img.rgba[(0 * 40 + 1) * 4]).toBe(255);
    expect(img.rgba[(0 * 40 + 0) * 4]).toBe(0);
    // nothing drawn below the glyph height
    let lit = 0;
    for (let x = 0; x < 40; x++) if (img.rgba[(GLYPH_H * 40 + x) * 4]) lit++;
    expect(lit).toBe(0);
  });

  it('renders a sheet that round-trips through PNG with thumbnails in their cells', () => {
    const thumb = 32;
    const items = [
      { image: solid(32, 32, [255, 255, 255, 255]), captions: ['#0 32x32', '1234567890'] },
      { image: solid(16, 8, [255, 0, 0, 255]), captions: ['#1 16x8', '42'] },
      { captions: ['#2 failed', '7'] },
    ];
    const layout = sheetLayout(items.length, {
      thumb,
      perSheet: 4,
      captionLines: 2,
      scale: 1,
      captionChars: 10,
    });
    const img = renderSheet(items, layout, thumb, 1, ['TEST SHEET']);
    expect(img.width).toBe(layout.width);
    expect(img.height).toBe(layout.height);
    const back = decodePng(encodePng(img.rgba, img.width, img.height));
    expect(back.width).toBe(layout.width);
    const px = (x: number, y: number) =>
      Array.from(back.rgba.subarray((y * back.width + x) * 4, (y * back.width + x) * 4 + 3));
    const c0 = layout.cells[0];
    expect(px(c0.tx + 16, c0.ty + 16)).toEqual([255, 255, 255]);
    const c1 = layout.cells[1];
    expect(px(c1.tx + 16, c1.ty + 16)).toEqual([255, 0, 0]); // centred 16x8 thumbnail
    const c2 = layout.cells[2];
    expect(px(c2.tx + 5, c2.ty + 5)[0]).toBeGreaterThan(150); // red X for a failed decode
  });
});
