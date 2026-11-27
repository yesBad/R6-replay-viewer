/** Contact sheets (grid of RGBA images, alpha-composited on a background) for visual checks. OWNER: unit 07. */

export interface SheetImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export interface SheetOptions {
  /** Cell size in px (images are fit inside, keeping aspect). */
  cell?: number;
  cols?: number;
  gap?: number;
  background?: [number, number, number];
}

/** Lay `images` out in a grid; each is box-filtered down (or nearest-upscaled) to fit its cell. */
export function contactSheet(images: SheetImage[], opts: SheetOptions = {}): SheetImage {
  const cell = opts.cell ?? 96;
  const gap = opts.gap ?? 4;
  const cols = Math.max(1, Math.min(opts.cols ?? 12, images.length || 1));
  const rows = Math.max(1, Math.ceil(images.length / cols));
  const width = cols * cell + (cols + 1) * gap;
  const height = rows * cell + (rows + 1) * gap;
  const [br, bg, bb] = opts.background ?? [12, 15, 22];
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = br;
    out[i * 4 + 1] = bg;
    out[i * 4 + 2] = bb;
    out[i * 4 + 3] = 255;
  }
  images.forEach((img, k) => {
    const s = Math.min(cell / img.width, cell / img.height);
    const w = Math.max(1, Math.round(img.width * s));
    const h = Math.max(1, Math.round(img.height * s));
    const ox = gap + (k % cols) * (cell + gap) + ((cell - w) >> 1);
    const oy = gap + Math.floor(k / cols) * (cell + gap) + ((cell - h) >> 1);
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor((y * img.height) / h);
      const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * img.height) / h));
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor((x * img.width) / w);
        const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * img.width) / w));
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        let n = 0;
        for (let yy = y0; yy < y1; yy++)
          for (let xx = x0; xx < x1; xx++) {
            const p = (yy * img.width + xx) * 4;
            const al = img.rgba[p + 3];
            r += img.rgba[p] * al;
            g += img.rgba[p + 1] * al;
            b += img.rgba[p + 2] * al;
            a += al;
            n++;
          }
        const d = ((oy + y) * width + ox + x) * 4;
        const alpha = a / n / 255;
        if (a > 0) {
          out[d] = Math.round((r / a) * alpha + out[d] * (1 - alpha));
          out[d + 1] = Math.round((g / a) * alpha + out[d + 1] * (1 - alpha));
          out[d + 2] = Math.round((b / a) * alpha + out[d + 2] * (1 - alpha));
        }
      }
    }
  });
  return { rgba: out, width, height };
}
