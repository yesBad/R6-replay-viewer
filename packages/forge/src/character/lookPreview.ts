/**
 * Textured previews of character GLBs (unit 39 evidence): a small software rasterizer that re-reads the
 * written GLB files (so it shows exactly what the renderer gets), samples each primitive's base-colour
 * texture × factor, honours MASK alpha, blends BLEND primitives (factor alpha × COLOR_0 alpha, after the
 * opaque ones: the eye films of unit 48) and lights with one key light + ambient. Orthographic views in
 * the game model frame (Z up, +Y forward): `front` looks at the face, `back` from behind, `side` from
 * the character's right. Not fast; fine for a few 100 k triangles at ~1 k px.
 */
import { type Material, NodeIO, type Texture } from '@gltf-transform/core';
import { decodePng, encodePng } from '../core/png';

export type LookView = 'front' | 'back' | 'side';

export interface LookImage {
  rgba: Uint8Array;
  width: number;
  height: number;
}

interface Tex {
  rgba: Uint8Array;
  width: number;
  height: number;
}

interface Prim {
  pos: Float32Array;
  nrm?: Float32Array;
  uv?: Float32Array;
  idx: Uint32Array;
  color: [number, number, number, number];
  tex?: Tex;
  cutoff?: number;
  /** BLEND material: drawn after the opaque primitives, alpha = factor alpha × COLOR_0 alpha. */
  blend?: boolean;
  vAlpha?: Float32Array;
  /** Material extras `r6.shader` (unit 48: 'eye' | 'eyeFilm'). */
  shader?: string;
}

/** Load the primitives of GLB files (positions in the model frame; skinned meshes are bind-posed). */
export async function loadGlbPrims(glbs: Uint8Array[]): Promise<Prim[]> {
  const io = new NodeIO();
  const out: Prim[] = [];
  for (const bytes of glbs) {
    const doc = await io.readBinary(bytes);
    const texCache = new Map<Texture, Tex | undefined>();
    const tex = (t: Texture | null): Tex | undefined => {
      if (!t) return undefined;
      if (!texCache.has(t)) {
        const img = t.getImage();
        texCache.set(t, img ? decodePng(img) : undefined);
      }
      return texCache.get(t);
    };
    for (const node of doc.getRoot().listNodes()) {
      const mesh = node.getMesh();
      if (!mesh) continue;
      const m = node.getSkin() ? undefined : node.getWorldMatrix();
      for (const p of mesh.listPrimitives()) {
        const pa = p.getAttribute('POSITION')?.getArray();
        if (!pa) continue;
        const pos = new Float32Array(pa.length);
        const na = p.getAttribute('NORMAL')?.getArray();
        const nrm = na ? new Float32Array(na.length) : undefined;
        for (let i = 0; i < pa.length; i += 3) {
          const [x, y, z] = [pa[i], pa[i + 1], pa[i + 2]];
          pos[i] = m ? m[0] * x + m[4] * y + m[8] * z + m[12] : x;
          pos[i + 1] = m ? m[1] * x + m[5] * y + m[9] * z + m[13] : y;
          pos[i + 2] = m ? m[2] * x + m[6] * y + m[10] * z + m[14] : z;
          if (na && nrm) {
            const [a, b, c] = [na[i], na[i + 1], na[i + 2]];
            nrm[i] = m ? m[0] * a + m[4] * b + m[8] * c : a;
            nrm[i + 1] = m ? m[1] * a + m[5] * b + m[9] * c : b;
            nrm[i + 2] = m ? m[2] * a + m[6] * b + m[10] * c : c;
          }
        }
        const ia = p.getIndices()?.getArray();
        const idx = ia ? Uint32Array.from(ia) : Uint32Array.from({ length: pa.length / 3 }, (_, i) => i);
        const uvA = p.getAttribute('TEXCOORD_0')?.getArray();
        const mat: Material | null = p.getMaterial();
        const f = mat?.getBaseColorFactor() ?? [1, 1, 1, 1];
        const ca = p.getAttribute('COLOR_0');
        const cArr = ca?.getArray();
        const n = ca?.getElementSize() ?? 0;
        const vAlpha =
          cArr && n === 4
            ? Float32Array.from({ length: cArr.length / 4 }, (_, i) => cArr[i * 4 + 3])
            : undefined;
        const r6 = (mat?.getExtras() as { r6?: { shader?: string } } | undefined)?.r6;
        out.push({
          pos,
          nrm,
          uv: uvA ? Float32Array.from(uvA) : undefined,
          idx,
          color: [f[0], f[1], f[2], f[3]],
          tex: tex(mat?.getBaseColorTexture() ?? null),
          cutoff: mat?.getAlphaMode() === 'MASK' ? mat.getAlphaCutoff() : undefined,
          blend: mat?.getAlphaMode() === 'BLEND',
          vAlpha,
          shader: r6?.shader,
        });
      }
    }
  }
  return out;
}

function project(view: LookView, x: number, y: number, z: number): [number, number, number] {
  // [screen x (right), screen y (up), depth (towards the viewer)]
  if (view === 'front') return [-x, z, y];
  if (view === 'back') return [x, z, -y];
  return [y, z, x]; // from the character's right (+X), facing image-right
}

const LIGHT: Record<LookView, [number, number, number]> = {
  front: [-0.35, 0.8, 0.5],
  back: [0.35, -0.8, 0.5],
  side: [0.8, 0.3, 0.5],
};

/**
 * Render primitives to an image, fit to the bounds of all geometry (or of `fit`, grown by `margin` model
 * units), `pad` px margin.
 */
export function renderLook(
  prims: Prim[],
  view: LookView,
  height = 1000,
  pad = 20,
  fit?: { prims: Prim[]; margin: number },
): LookImage {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of fit?.prims ?? prims)
    for (let i = 0; i < p.pos.length; i += 3) {
      const [sx, sy] = project(view, p.pos[i], p.pos[i + 1], p.pos[i + 2]);
      minX = Math.min(minX, sx);
      maxX = Math.max(maxX, sx);
      minY = Math.min(minY, sy);
      maxY = Math.max(maxY, sy);
    }
  if (!Number.isFinite(minX)) return { rgba: new Uint8Array(4 * 4).fill(40), width: 2, height: 2 };
  if (fit) {
    minX -= fit.margin;
    maxX += fit.margin;
    minY -= fit.margin;
    maxY += fit.margin;
  }
  const scale = (height - 2 * pad) / Math.max(1e-6, maxY - minY);
  const width = Math.max(8, Math.ceil((maxX - minX) * scale + 2 * pad));
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([46, 49, 54, 255], i * 4);
  const zbuf = new Float32Array(width * height).fill(-Infinity);
  const L = LIGHT[view];
  const ll = Math.hypot(L[0], L[1], L[2]);
  const light = [L[0] / ll, L[1] / ll, L[2] / ll];
  const sx = new Float32Array(3);
  const sy = new Float32Array(3);
  const sz = new Float32Array(3);
  const ordered = [...prims.filter((p) => !p.blend), ...prims.filter((p) => p.blend)];
  for (const p of ordered) {
    const { pos, nrm, uv, idx, tex, color, cutoff, blend, vAlpha } = p;
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const v = [idx[t], idx[t + 1], idx[t + 2]];
      for (let k = 0; k < 3; k++) {
        const [a, b, c] = project(view, pos[v[k] * 3], pos[v[k] * 3 + 1], pos[v[k] * 3 + 2]);
        sx[k] = (a - minX) * scale + pad;
        sy[k] = height - ((b - minY) * scale + pad);
        sz[k] = c;
      }
      const area = (sx[1] - sx[0]) * (sy[2] - sy[0]) - (sx[2] - sx[0]) * (sy[1] - sy[0]);
      if (Math.abs(area) < 1e-9) continue;
      const x0 = Math.max(0, Math.floor(Math.min(sx[0], sx[1], sx[2])));
      const x1 = Math.min(width - 1, Math.ceil(Math.max(sx[0], sx[1], sx[2])));
      const y0 = Math.max(0, Math.floor(Math.min(sy[0], sy[1], sy[2])));
      const y1 = Math.min(height - 1, Math.ceil(Math.max(sy[0], sy[1], sy[2])));
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const w0 = ((sx[1] - px) * (sy[2] - py) - (sx[2] - px) * (sy[1] - py)) / area;
          const w1 = ((sx[2] - px) * (sy[0] - py) - (sx[0] - px) * (sy[2] - py)) / area;
          const w2 = 1 - w0 - w1;
          if (w0 < 0 || w1 < 0 || w2 < 0) continue;
          const z = w0 * sz[0] + w1 * sz[1] + w2 * sz[2];
          const o = y * width + x;
          if (z <= zbuf[o]) continue;
          let r = color[0];
          let g = color[1];
          let b = color[2];
          if (tex && uv) {
            const u = w0 * uv[v[0] * 2] + w1 * uv[v[1] * 2] + w2 * uv[v[2] * 2];
            const vv = w0 * uv[v[0] * 2 + 1] + w1 * uv[v[1] * 2 + 1] + w2 * uv[v[2] * 2 + 1];
            const tx = Math.min(tex.width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * tex.width)));
            const ty = Math.min(tex.height - 1, Math.max(0, Math.floor((vv - Math.floor(vv)) * tex.height)));
            const ti = (ty * tex.width + tx) * 4;
            if (cutoff !== undefined && tex.rgba[ti + 3] / 255 < cutoff) continue;
            r *= tex.rgba[ti] / 255;
            g *= tex.rgba[ti + 1] / 255;
            b *= tex.rgba[ti + 2] / 255;
          }
          let shade = 1;
          if (nrm) {
            const nx = w0 * nrm[v[0] * 3] + w1 * nrm[v[1] * 3] + w2 * nrm[v[2] * 3];
            const ny = w0 * nrm[v[0] * 3 + 1] + w1 * nrm[v[1] * 3 + 1] + w2 * nrm[v[2] * 3 + 1];
            const nz = w0 * nrm[v[0] * 3 + 2] + w1 * nrm[v[1] * 3 + 2] + w2 * nrm[v[2] * 3 + 2];
            const nl = Math.hypot(nx, ny, nz) || 1;
            const d = (nx * light[0] + ny * light[1] + nz * light[2]) / nl;
            shade = 0.36 + 0.6 * Math.max(0, d);
          }
          if (blend) {
            const va = vAlpha ? w0 * vAlpha[v[0]] + w1 * vAlpha[v[1]] + w2 * vAlpha[v[2]] : 1;
            const a = Math.min(1, Math.max(0, color[3] * va));
            const mix = (c: number, k: number) =>
              Math.round(Math.min(255, c * shade * 255) * a + rgba[o * 4 + k] * (1 - a));
            rgba[o * 4] = mix(r, 0);
            rgba[o * 4 + 1] = mix(g, 1);
            rgba[o * 4 + 2] = mix(b, 2);
            continue;
          }
          zbuf[o] = z;
          rgba[o * 4] = Math.min(255, Math.round(r * shade * 255));
          rgba[o * 4 + 1] = Math.min(255, Math.round(g * shade * 255));
          rgba[o * 4 + 2] = Math.min(255, Math.round(b * shade * 255));
          rgba[o * 4 + 3] = 255;
        }
    }
  }
  return { rgba, width, height };
}

/** Nearest-neighbour resize to a target height (keeps aspect). */
export function resizeToHeight(img: LookImage, height: number): LookImage {
  const width = Math.max(1, Math.round((img.width * height) / img.height));
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / width));
      const sy = Math.min(img.height - 1, Math.floor((y * img.height) / height));
      rgba.set(
        img.rgba.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4),
        (y * width + x) * 4,
      );
    }
  return { rgba, width, height };
}

/** Images side by side (same height; transparent reference pixels over the background colour). */
export function hstack(imgs: LookImage[], gap = 8, bg: [number, number, number] = [30, 32, 36]): LookImage {
  const height = Math.max(...imgs.map((i) => i.height));
  const width = imgs.reduce((s, i) => s + i.width, 0) + gap * (imgs.length - 1);
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([bg[0], bg[1], bg[2], 255], i * 4);
  let x0 = 0;
  for (const img of imgs) {
    for (let y = 0; y < img.height; y++)
      for (let x = 0; x < img.width; x++) {
        const s = (y * img.width + x) * 4;
        const d = (y * width + x0 + x) * 4;
        const a = img.rgba[s + 3] / 255;
        for (let c = 0; c < 3; c++) rgba[d + c] = Math.round(img.rgba[s + c] * a + rgba[d + c] * (1 - a));
      }
    x0 += img.width + gap;
  }
  return { rgba, width, height };
}

export function lookPng(img: LookImage): Uint8Array {
  return encodePng(img.rgba, img.width, img.height);
}
