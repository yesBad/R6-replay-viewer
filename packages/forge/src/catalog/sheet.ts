/**
 * Contact sheets: labelled grids of thumbnails (uid captions in a built-in pixel font), composited over
 * a dark checkerboard so white-on-transparent HUD glyphs stay visible. Pure RGBA in / RGBA out.
 */
import { drawText, GLYPH_H, type RgbaImage, textWidth } from './pixelFont';

export interface SheetLayoutOptions {
  /** Thumbnail box size in px (square). */
  thumb: number;
  /** Max cells per sheet (grid is ceil(sqrt(perSheet)) columns wide). */
  perSheet: number;
  /** Caption lines under each thumbnail. */
  captionLines: number;
  /** Pixel-font scale for captions. */
  scale: number;
  /** Longest caption in characters (cells widen to fit). */
  captionChars: number;
  /** Padding between cells / around the grid. */
  pad?: number;
  /** Header text lines at the top of the sheet. */
  headerLines?: number;
}

export interface SheetCell {
  /** Cell origin (top-left). */
  x: number;
  y: number;
  /** Thumbnail box origin. */
  tx: number;
  ty: number;
  /** First caption line origin. */
  cx: number;
  cy: number;
}

export interface SheetLayout {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  lineH: number;
  headerH: number;
  pad: number;
  width: number;
  height: number;
  cells: SheetCell[];
}

/** Grid geometry for `count` cells (count ≤ perSheet). */
export function sheetLayout(count: number, o: SheetLayoutOptions): SheetLayout {
  const pad = o.pad ?? 6;
  const lineH = (GLYPH_H + 2) * o.scale;
  const headerH = (o.headerLines ?? 1) * lineH + pad;
  const cols = Math.max(1, Math.ceil(Math.sqrt(o.perSheet)));
  const rows = Math.max(1, Math.ceil(count / cols));
  const cellW = Math.max(o.thumb, textWidth('0'.repeat(o.captionChars), o.scale)) + pad;
  const cellH = o.thumb + 2 + o.captionLines * lineH + pad;
  const width = pad + cols * cellW;
  const height = pad + headerH + rows * cellH;
  const cells: SheetCell[] = [];
  for (let i = 0; i < count; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = pad + c * cellW;
    const y = pad + headerH + r * cellH;
    const innerW = cellW - pad;
    cells.push({ x, y, tx: x + Math.floor((innerW - o.thumb) / 2), ty: y, cx: x, cy: y + o.thumb + 2 });
  }
  return { cols, rows, cellW, cellH, lineH, headerH, pad, width, height, cells };
}

export function fitSize(w: number, h: number, box: number, maxUpscale = 8): { w: number; h: number } {
  if (w <= box && h <= box) {
    const k = Math.max(1, Math.min(maxUpscale, Math.floor(box / Math.max(w, h))));
    return { w: w * k, h: h * k };
  }
  const s = box / Math.max(w, h);
  return { w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s)) };
}

/** Resize RGBA: box filter (premultiplied) when shrinking, nearest neighbour when growing. */
export function resizeRgba(src: RgbaImage, dw: number, dh: number): RgbaImage {
  const { width: sw, height: sh, rgba: s } = src;
  const out = new Uint8Array(dw * dh * 4);
  if (dw >= sw && dh >= sh) {
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(sh - 1, Math.floor((y * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(sw - 1, Math.floor((x * sw) / dw));
        const si = (sy * sw + sx) * 4;
        const di = (y * dw + x) * 4;
        out[di] = s[si];
        out[di + 1] = s[si + 1];
        out[di + 2] = s[si + 2];
        out[di + 3] = s[si + 3];
      }
    }
    return { rgba: out, width: dw, height: dh };
  }
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor((y * sh) / dh);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor((x * sw) / dw);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let yy = y0; yy < y1 && yy < sh; yy++)
        for (let xx = x0; xx < x1 && xx < sw; xx++) {
          const si = (yy * sw + xx) * 4;
          const al = s[si + 3];
          r += s[si] * al;
          g += s[si + 1] * al;
          b += s[si + 2] * al;
          a += al;
          n++;
        }
      const di = (y * dw + x) * 4;
      if (a > 0) {
        out[di] = Math.round(r / a);
        out[di + 1] = Math.round(g / a);
        out[di + 2] = Math.round(b / a);
      }
      out[di + 3] = n ? Math.round(a / n) : 0;
    }
  }
  return { rgba: out, width: dw, height: dh };
}

export type ImageClass = 'glyph' | 'alpha' | 'opaque' | 'empty';

export interface ImageStats {
  /** Fraction of pixels with alpha ≥ 64. */
  coverage: number;
  /** Mean HSV saturation of covered pixels (0..1). */
  saturation: number;
  /** Mean luminance of covered pixels (0..1). */
  luminance: number;
  /** Fraction of pixels with alpha < 250. */
  transparent: number;
  cls: ImageClass;
}

/**
 * Classify an image for sheet ordering: `glyph` = mostly monochrome light shape on transparency (HUD
 * icon candidates), `alpha` = coloured with transparency, `opaque` = photos/backgrounds.
 */
export function imageStats(img: RgbaImage): ImageStats {
  const { rgba, width, height } = img;
  const n = width * height;
  let covered = 0;
  let transp = 0;
  let sat = 0;
  let lum = 0;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 250) transp++;
    if (a < 64) continue;
    covered++;
    const r = rgba[i * 4] / 255;
    const g = rgba[i * 4 + 1] / 255;
    const b = rgba[i * 4 + 2] / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    sat += mx > 0 ? (mx - mn) / mx : 0;
    lum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const coverage = n ? covered / n : 0;
  const saturation = covered ? sat / covered : 0;
  const luminance = covered ? lum / covered : 0;
  const transparent = n ? transp / n : 0;
  let cls: ImageClass;
  if (covered === 0) cls = 'empty';
  else if (transparent < 0.02) cls = 'opaque';
  else if (saturation < 0.18 && luminance > 0.45) cls = 'glyph';
  else cls = 'alpha';
  return { coverage, saturation, luminance, transparent, cls };
}

export interface SheetItem {
  /** Already-fitted thumbnail (≤ thumb × thumb), or undefined for a failed decode. */
  image?: RgbaImage;
  captions: string[];
}

const CHECK_A: [number, number, number] = [28, 31, 38];
const CHECK_B: [number, number, number] = [44, 48, 58];
const BG: [number, number, number] = [12, 15, 22];
const TEXT: [number, number, number] = [230, 233, 238];
const TEXT_DIM: [number, number, number] = [150, 160, 172];
const FAIL: [number, number, number] = [200, 50, 40];

/** Render a contact sheet: header lines, then each item's thumbnail + caption lines. */
export function renderSheet(
  items: SheetItem[],
  layout: SheetLayout,
  thumb: number,
  scale: number,
  header: string[],
): RgbaImage {
  const { width, height } = layout;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = BG[0];
    rgba[i * 4 + 1] = BG[1];
    rgba[i * 4 + 2] = BG[2];
    rgba[i * 4 + 3] = 255;
  }
  const img: RgbaImage = { rgba, width, height };
  header.forEach((h, k) => {
    drawText(img, layout.pad, layout.pad + k * layout.lineH, h, k === 0 ? TEXT : TEXT_DIM, scale);
  });
  const check = Math.max(4, Math.round(thumb / 12));
  items.forEach((item, i) => {
    const c = layout.cells[i];
    if (!c) return;
    // checkerboard box
    for (let y = 0; y < thumb; y++)
      for (let x = 0; x < thumb; x++) {
        const col = (Math.floor(x / check) + Math.floor(y / check)) % 2 ? CHECK_A : CHECK_B;
        const o = ((c.ty + y) * width + c.tx + x) * 4;
        rgba[o] = col[0];
        rgba[o + 1] = col[1];
        rgba[o + 2] = col[2];
      }
    const t = item.image;
    if (t) {
      const ox = c.tx + Math.floor((thumb - t.width) / 2);
      const oy = c.ty + Math.floor((thumb - t.height) / 2);
      for (let y = 0; y < t.height; y++)
        for (let x = 0; x < t.width; x++) {
          const si = (y * t.width + x) * 4;
          const a = t.rgba[si + 3] / 255;
          if (a <= 0) continue;
          const o = ((oy + y) * width + ox + x) * 4;
          rgba[o] = Math.round(t.rgba[si] * a + rgba[o] * (1 - a));
          rgba[o + 1] = Math.round(t.rgba[si + 1] * a + rgba[o + 1] * (1 - a));
          rgba[o + 2] = Math.round(t.rgba[si + 2] * a + rgba[o + 2] * (1 - a));
        }
    } else {
      // failed decode: red X
      for (let k = 0; k < thumb; k++)
        for (const [x, y] of [
          [k, k],
          [thumb - 1 - k, k],
        ]) {
          const o = ((c.ty + y) * width + c.tx + x) * 4;
          rgba[o] = FAIL[0];
          rgba[o + 1] = FAIL[1];
          rgba[o + 2] = FAIL[2];
        }
    }
    item.captions.forEach((cap, k) => {
      drawText(img, c.cx, c.cy + k * layout.lineH, cap, k === 0 ? TEXT : TEXT_DIM, scale);
    });
  });
  return img;
}
