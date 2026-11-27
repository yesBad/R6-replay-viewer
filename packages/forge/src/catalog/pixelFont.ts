/**
 * Tiny 3×5 bitmap font (digits, A–Z, a few symbols) for contact-sheet captions. Original glyphs drawn
 * for this project. Lower case maps to upper case except `x` (a small multiplication x for "64x64").
 */

const ROWS: Record<string, string> = {
  '0': '111 101 101 101 111',
  '1': '010 110 010 010 111',
  '2': '111 001 111 100 111',
  '3': '111 001 011 001 111',
  '4': '101 101 111 001 001',
  '5': '111 100 111 001 111',
  '6': '111 100 111 101 111',
  '7': '111 001 001 010 010',
  '8': '111 101 111 101 111',
  '9': '111 101 111 001 111',
  A: '010 101 111 101 101',
  B: '110 101 110 101 110',
  C: '011 100 100 100 011',
  D: '110 101 101 101 110',
  E: '111 100 110 100 111',
  F: '111 100 110 100 100',
  G: '011 100 101 101 011',
  H: '101 101 111 101 101',
  I: '111 010 010 010 111',
  J: '001 001 001 101 010',
  K: '101 101 110 101 101',
  L: '100 100 100 100 111',
  M: '101 111 111 101 101',
  N: '110 101 101 101 101',
  O: '010 101 101 101 010',
  P: '110 101 110 100 100',
  Q: '010 101 101 110 011',
  R: '110 101 110 101 101',
  S: '011 100 010 001 110',
  T: '111 010 010 010 010',
  U: '101 101 101 101 111',
  V: '101 101 101 101 010',
  W: '101 101 111 111 101',
  X: '101 101 010 101 101',
  Y: '101 101 010 010 010',
  Z: '111 001 010 100 111',
  x: '000 101 010 101 000',
  ' ': '000 000 000 000 000',
  '#': '101 111 101 111 101',
  '-': '000 000 111 000 000',
  _: '000 000 000 000 111',
  '.': '000 000 000 000 010',
  ',': '000 000 000 010 100',
  ':': '000 010 000 010 000',
  '/': '001 001 010 100 100',
  '(': '010 100 100 100 010',
  ')': '010 001 001 001 010',
  '=': '000 111 000 111 000',
  '+': '000 010 111 010 000',
  '?': '111 001 010 000 010',
  '*': '000 101 010 101 000',
};

export const GLYPH_W = 3;
export const GLYPH_H = 5;
/** Horizontal advance per character in font pixels (glyph + 1 px spacing). */
export const ADVANCE = 4;

const GLYPHS = new Map<string, Uint8Array>();
for (const [ch, rows] of Object.entries(ROWS)) {
  const bits = new Uint8Array(GLYPH_W * GLYPH_H);
  rows.split(' ').forEach((r, y) => {
    for (let x = 0; x < GLYPH_W; x++) bits[y * GLYPH_W + x] = r[x] === '1' ? 1 : 0;
  });
  GLYPHS.set(ch, bits);
}

function glyphFor(ch: string): Uint8Array {
  return GLYPHS.get(ch) ?? GLYPHS.get(ch.toUpperCase()) ?? (GLYPHS.get('?') as Uint8Array);
}

/** Rendered width in pixels of `text` at `scale` (no trailing spacing). */
export function textWidth(text: string, scale = 1): number {
  return text.length ? (text.length * ADVANCE - 1) * scale : 0;
}

export interface RgbaImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

/** Draw `text` with its top-left at (x, y); clipped to the image. */
export function drawText(
  img: RgbaImage,
  x: number,
  y: number,
  text: string,
  color: [number, number, number],
  scale = 1,
): void {
  let cx = x;
  for (const ch of text) {
    const g = glyphFor(ch);
    for (let gy = 0; gy < GLYPH_H; gy++)
      for (let gx = 0; gx < GLYPH_W; gx++) {
        if (!g[gy * GLYPH_W + gx]) continue;
        for (let sy = 0; sy < scale; sy++)
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            const py = y + gy * scale + sy;
            if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
            const o = (py * img.width + px) * 4;
            img.rgba[o] = color[0];
            img.rgba[o + 1] = color[1];
            img.rgba[o + 2] = color[2];
            img.rgba[o + 3] = 255;
          }
      }
    cx += ADVANCE * scale;
  }
}
