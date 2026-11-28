/**
 * Particle sprite sheets (unit 44): the game's particle textures are sheets of frames (flipbooks played
 * over a particle's life, or variants picked per particle) laid out on a regular grid. Neither the
 * TextureMap nor the TextureMapSpec stores the grid, so it is detected from the pixels: the grid whose
 * interior cell borders carry no coverage (alpha, or brightness for opaque additive textures) and that has
 * the most cells. Pure pixel code, no forge access.
 */

export interface Rgba {
  rgba: Uint8Array;
  width: number;
  height: number;
}

/** How the sprite's opacity is stored. */
export type CoverageSource = 'alpha' | 'luma';

/**
 * `alpha` when the alpha channel carries the shape; `luma` for opaque textures (BC1 / alpha ≈ 255
 * everywhere) drawn additively on black: the brightness is the coverage.
 */
export function coverageSource(img: Rgba): CoverageSource {
  const { rgba } = img;
  let low = 0;
  const n = rgba.length >> 2;
  const step = Math.max(1, Math.floor(n / 65536));
  let seen = 0;
  for (let i = 0; i < n; i += step) {
    seen++;
    if (rgba[i * 4 + 3] < 250) low++;
  }
  return low / seen > 0.02 ? 'alpha' : 'luma';
}

/** Coverage 0..1 of pixel (x, y). */
function coverageAt(img: Rgba, src: CoverageSource, x: number, y: number): number {
  const o = (y * img.width + x) * 4;
  const d = img.rgba;
  return src === 'alpha' ? d[o + 3] / 255 : Math.max(d[o], d[o + 1], d[o + 2]) / 255;
}

/** Mean coverage along the vertical line x (or horizontal line y), max over a ±1 px band. */
function lineCoverage(img: Rgba, src: CoverageSource, axis: 'x' | 'y', at: number): number {
  const len = axis === 'x' ? img.height : img.width;
  const lim = axis === 'x' ? img.width : img.height;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    let m = 0;
    for (let d = -1; d <= 0; d++) {
      const p = Math.min(lim - 1, Math.max(0, at + d));
      const c = axis === 'x' ? coverageAt(img, src, p, i) : coverageAt(img, src, i, p);
      if (c > m) m = c;
    }
    sum += m;
  }
  return sum / len;
}

export interface GridGuess {
  cols: number;
  rows: number;
  /** Worst interior border: line coverage ÷ mean coverage of the cell-centre lines (0 = clean). */
  border: number;
  /** Cells with any content. */
  filled: number;
}

const DIVS = Array.from({ length: 16 }, (_, i) => i + 1);

/**
 * Detect the frame grid: among grids of 1..16 columns × 1..16 rows (not only powers of two: 3×6, 6×4,
 * 9×9 and 10×10 sheets exist) with cells of aspect ¼..4 and ≥ 16 px, take
 * the one with the most cells where every interior border line is a valley (mean coverage ≤ `clean`, or
 * ≤ `ratio` × the mean coverage of the lines through the cell centres: dense smoke flipbooks touch their
 * borders a little) and most cells hold something. 1×1 when no grid qualifies.
 */
export function detectGrid(img: Rgba, clean = 0.012, ratio = 0.3): GridGuess {
  const src = coverageSource(img);
  const colLine = new Map<number, number>();
  const rowLine = new Map<number, number>();
  const col = (x: number) => {
    let v = colLine.get(x);
    if (v === undefined) {
      v = lineCoverage(img, src, 'x', x);
      colLine.set(x, v);
    }
    return v;
  };
  const row = (y: number) => {
    let v = rowLine.get(y);
    if (v === undefined) {
      v = lineCoverage(img, src, 'y', y);
      rowLine.set(y, v);
    }
    return v;
  };
  let best: GridGuess = { cols: 1, rows: 1, border: 0, filled: 1 };
  for (const cols of DIVS)
    for (const rows of DIVS) {
      if (cols * rows === 1) continue;
      const cw = img.width / cols;
      const ch = img.height / rows;
      if (cw < 16 || ch < 16 || cw / ch > 4 || ch / cw > 4) continue;
      let border = 0;
      let ok = true;
      const axis = (n: number, size: number, line: (at: number) => number) => {
        if (n < 2) return;
        let centre = 0;
        for (let k = 0; k < n; k++) centre += line(Math.floor((k + 0.5) * size));
        centre /= n;
        for (let k = 1; k < n; k++) {
          const b = line(Math.round(k * size));
          if (b > clean && b > ratio * centre) ok = false;
          border = Math.max(border, centre > 0 ? b / centre : 0);
        }
      };
      axis(cols, cw, col);
      axis(rows, ch, row);
      if (!ok) continue;
      const filled = filledCells(img, src, cols, rows);
      // a grid is only believable when most of its cells hold something
      if (filled < Math.max(2, cols * rows * 0.5)) continue;
      const n = cols * rows;
      const bn = best.cols * best.rows;
      if (n > bn || (n === bn && border < best.border)) best = { cols, rows, border, filled };
    }
  return best;
}

function filledCells(img: Rgba, src: CoverageSource, cols: number, rows: number): number {
  const cw = img.width / cols;
  const ch = img.height / rows;
  let n = 0;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      let cnt = 0;
      const sx = Math.max(1, Math.floor(cw / 16));
      const sy = Math.max(1, Math.floor(ch / 16));
      for (let y = Math.ceil(r * ch); y < (r + 1) * ch; y += sy)
        for (let x = Math.ceil(c * cw); x < (c + 1) * cw; x += sx) {
          sum += coverageAt(img, src, x, y);
          cnt++;
        }
      if (sum / cnt > 0.01) n++;
    }
  return n;
}

/** True when the cell (c, r) of a grid holds content. */
export function cellFilled(img: Rgba, cols: number, rows: number, c: number, r: number): boolean {
  const src = coverageSource(img);
  const cw = img.width / cols;
  const ch = img.height / rows;
  let sum = 0;
  let cnt = 0;
  for (let y = Math.ceil(r * ch); y < (r + 1) * ch; y += 2)
    for (let x = Math.ceil(c * cw); x < (c + 1) * cw; x += 2) {
      sum += coverageAt(img, src, x, y);
      cnt++;
    }
  return cnt > 0 && sum / cnt > 0.004;
}

export interface CellStats {
  /** Coverage-weighted mean luminance of RGB (0..1). */
  lum: number;
  /** Coverage-weighted mean saturation (max − min of RGB, 0..1). */
  sat: number;
  /** Coverage-weighted mean colour (0..1). */
  mean: [number, number, number];
}

/** Colour statistics of a whole image (weighted by coverage). */
export function colorStats(img: Rgba, src = coverageSource(img)): CellStats {
  const d = img.rgba;
  let w = 0;
  let l = 0;
  let s = 0;
  const m: [number, number, number] = [0, 0, 0];
  const n = d.length >> 2;
  const step = Math.max(1, Math.floor(n / 262144));
  for (let i = 0; i < n; i += step) {
    const o = i * 4;
    const r = d[o] / 255;
    const g = d[o + 1] / 255;
    const b = d[o + 2] / 255;
    const c = src === 'alpha' ? d[o + 3] / 255 : Math.max(r, g, b);
    if (c <= 0.02) continue;
    w += c;
    l += c * (0.2126 * r + 0.7152 * g + 0.0722 * b);
    s += c * (Math.max(r, g, b) - Math.min(r, g, b));
    m[0] += c * r;
    m[1] += c * g;
    m[2] += c * b;
  }
  if (w <= 0) return { lum: 0, sat: 0, mean: [0, 0, 0] };
  return { lum: l / w, sat: s / w, mean: [m[0] / w, m[1] / w, m[2] / w] };
}

/** What the cut frame's RGB holds (contracts/fx.ts `FxSpriteRgb`). */
export type FrameRgb = 'grey' | 'color' | 'white';

export interface CutOptions {
  src: CoverageSource;
  rgb: FrameRgb;
  /** RGB scale for `grey` (luminance normalisation), result clamped to 1. */
  gain: number;
  /** Quarter turn: the source's horizontal axis runs along the cell's vertical axis. */
  rotate?: boolean;
}

/**
 * Cut frame (c, r) of a `cols` × `rows` sheet (row 0 = top) and resample it (box filter, premultiplied)
 * into a `size`² RGBA cell with a `pad` px transparent border, rows bottom-up (GL texture order: row 0 =
 * bottom). The frame is stretched to the square (the particle quad gives the aspect). `luma` coverage
 * frames get alpha = brightness and their RGB divided by it (straight alpha). RGB becomes greyscale
 * (`grey`, × gain), stays (`color`) or is white (`white`: shape only).
 */
export function cutFrame(
  img: Rgba,
  cols: number,
  rows: number,
  c: number,
  r: number,
  size: number,
  pad: number,
  o: CutOptions,
): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const fw = img.width / cols;
  const fh = img.height / rows;
  const inner = size - 2 * pad;
  const d = img.rgba;
  const alpha = o.src === 'alpha';
  // source box size per output texel
  const bw = fw / inner;
  const bh = fh / inner;
  for (let y = 0; y < inner; y++) {
    const fy = (y + 0.5) / inner; // from the bottom
    for (let x = 0; x < inner; x++) {
      const fx = (x + 0.5) / inner;
      // normalised source position in the frame (u right, v down)
      const u = o.rotate ? fy : fx;
      const v = o.rotate ? fx : 1 - fy;
      const cx = c * fw + u * fw;
      const cy = r * fh + v * fh;
      const x0 = Math.floor(cx - bw / 2);
      const x1 = Math.max(x0 + 1, Math.ceil(cx + bw / 2));
      const y0 = Math.floor(cy - bh / 2);
      const y1 = Math.max(y0 + 1, Math.ceil(cy + bh / 2));
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        const sy = Math.min(img.height - 1, Math.max(Math.floor(r * fh), yy));
        for (let xx = x0; xx < x1; xx++) {
          const sx = Math.min(img.width - 1, Math.max(Math.floor(c * fw), xx));
          const p = (sy * img.width + sx) * 4;
          const R = d[p] / 255;
          const G = d[p + 1] / 255;
          const B = d[p + 2] / 255;
          const A = alpha ? d[p + 3] / 255 : Math.max(R, G, B);
          // premultiplied sums so transparent texels do not darken the edges (luma: RGB = colour × A)
          ar += alpha ? R * A : R;
          ag += alpha ? G * A : G;
          ab += alpha ? B * A : B;
          aa += A;
          n++;
        }
      }
      const a = aa / n;
      const q = ((y + pad) * size + x + pad) * 4;
      if (a <= 1 / 512) {
        out[q] = out[q + 1] = out[q + 2] = 128;
        continue;
      }
      let R = ar / aa;
      let G = ag / aa;
      let B = ab / aa;
      if (o.rgb === 'white') R = G = B = 1;
      else if (o.rgb === 'grey') R = G = B = (0.2126 * R + 0.7152 * G + 0.0722 * B) * o.gain;
      out[q] = Math.round(Math.min(1, R) * 255);
      out[q + 1] = Math.round(Math.min(1, G) * 255);
      out[q + 2] = Math.round(Math.min(1, B) * 255);
      out[q + 3] = Math.round(Math.min(1, a) * 255);
    }
  }
  // neutral colour under the transparent border (bilinear / mip filtering mixes it in)
  for (let i = 0; i < size * size; i++)
    if (out[i * 4 + 3] === 0) out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = 128;
  return out;
}

/** Copy a `cell`² RGBA tile into an atlas of `grid` × `grid` cells at cell index k (row 0 = bottom). */
export function blitCell(atlas: Uint8Array, grid: number, cell: number, k: number, tile: Uint8Array): void {
  const W = grid * cell;
  const tx = (k % grid) * cell;
  const ty = Math.floor(k / grid) * cell;
  for (let y = 0; y < cell; y++)
    atlas.set(tile.subarray(y * cell * 4, (y + 1) * cell * 4), ((ty + y) * W + tx) * 4);
}

/** Indices of `count` frames spread evenly over `frames` (all when count ≥ frames.length). */
export function subsample<T>(frames: readonly T[], count: number): T[] {
  if (frames.length <= count) return [...frames];
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(frames[Math.round((i * (frames.length - 1)) / (count - 1))]);
  return out;
}
