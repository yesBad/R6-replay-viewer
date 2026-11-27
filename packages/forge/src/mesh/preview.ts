/** Mesh previews: 2×2 sheet (perspective, front, side, top) coloured by material slot. */
import type { DecodedMesh } from '../contracts';
import { type PreviewImage, type PreviewMesh, type PreviewView, renderPreview } from '../core/preview';

const SLOT_COLORS: [number, number, number][] = [
  [205, 200, 190],
  [110, 170, 230],
  [230, 150, 90],
  [140, 210, 120],
  [215, 110, 170],
  [235, 215, 90],
  [120, 205, 200],
  [170, 140, 230],
];

export function slotColor(slot: number): [number, number, number] {
  return SLOT_COLORS[slot % SLOT_COLORS.length];
}

/** One PreviewMesh per submesh of a LOD. */
export function meshPreviewParts(mesh: DecodedMesh, lod = 0): PreviewMesh[] {
  const l = mesh.lods[Math.min(lod, mesh.lods.length - 1)];
  return (l?.submeshes ?? []).map((s) => ({
    positions: mesh.positions,
    indices: mesh.indices.subarray(s.start, s.start + s.count),
    color: slotColor(s.slot),
  }));
}

/** Render a 2×2 sheet of `size`×`size` tiles: persp | front / side | top. */
export function renderMeshSheet(mesh: DecodedMesh, opts: { lod?: number; size?: number } = {}): PreviewImage {
  const size = opts.size ?? 512;
  const parts = meshPreviewParts(mesh, opts.lod ?? 0);
  const views: PreviewView[] = ['persp', 'front', 'side', 'top'];
  const W = size * 2;
  const rgba = new Uint8Array(W * W * 4);
  views.forEach((view, k) => {
    const tile = renderPreview(parts, { view, width: size, height: size, bounds: mesh.bounds });
    const ox = (k % 2) * size;
    const oy = Math.floor(k / 2) * size;
    for (let y = 0; y < size; y++) {
      const src = y * size * 4;
      const dst = ((oy + y) * W + ox) * 4;
      rgba.set(tile.rgba.subarray(src, src + size * 4), dst);
    }
    // 1 px separator
    for (let i = 0; i < size; i++) {
      for (const [x, y] of [
        [ox + i, oy],
        [ox, oy + i],
      ]) {
        const o = (y * W + x) * 4;
        rgba[o] = 70;
        rgba[o + 1] = 74;
        rgba[o + 2] = 84;
      }
    }
  });
  return { rgba, width: W, height: W };
}
