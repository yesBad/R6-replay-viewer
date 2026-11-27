/**
 * Bind-pose previews (software rasterizer from core/preview.ts). Character-facing names:
 *   front = looking at the character's face (rasterizer view 'side' after a 180° turn about Z, so the
 *           character's right hand is on the image's left)
 *   side  = right profile, character facing image-right (rasterizer view 'front': screen x = model y)
 * Without decoded geometry a stick figure is drawn from the skeleton (one thin prism per bone).
 */
import path from 'node:path';
import type { BoneInfo } from '@r6/shared';
import { type PreviewMesh, writePreview } from '../core/preview';

export interface PreviewGeometry {
  positions: Float32Array;
  indices: Uint32Array;
  color: [number, number, number];
}

/** Thin square prisms between each bone and its parent. */
export function skeletonSticks(bones: BoneInfo[], radius = 0.012): PreviewMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  for (const b of bones) {
    if (b.parent < 0 || !b.bindPos) continue;
    const a = bones[b.parent].bindPos;
    const c = b.bindPos;
    if (!a) continue;
    const d = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const len = Math.hypot(d[0], d[1], d[2]);
    if (len < 1e-4) continue;
    const dir = d.map((x) => x / len);
    // two perpendiculars
    const ref = Math.abs(dir[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    let u = [
      dir[1] * ref[2] - dir[2] * ref[1],
      dir[2] * ref[0] - dir[0] * ref[2],
      dir[0] * ref[1] - dir[1] * ref[0],
    ];
    const ul = Math.hypot(u[0], u[1], u[2]);
    u = u.map((x) => (x / ul) * radius);
    const v = [dir[1] * u[2] - dir[2] * u[1], dir[2] * u[0] - dir[0] * u[2], dir[0] * u[1] - dir[1] * u[0]];
    const base = pos.length / 3;
    for (const p of [a, c])
      for (const [su, sv] of [
        [1, 1],
        [-1, 1],
        [-1, -1],
        [1, -1],
      ])
        pos.push(p[0] + su * u[0] + sv * v[0], p[1] + su * u[1] + sv * v[1], p[2] + su * u[2] + sv * v[2]);
    for (let k = 0; k < 4; k++) {
      const k1 = (k + 1) % 4;
      idx.push(base + k, base + k1, base + 4 + k, base + k1, base + 4 + k1, base + 4 + k);
    }
  }
  return { positions: pos, indices: idx, color: [230, 200, 80] };
}

export interface CharacterPreviewFiles {
  front: string;
  side: string;
}

/** Write `<prefix>front.png` and `<prefix>side.png` (bind pose, bone markers in red). */
export function writeCharacterPreviews(
  dir: string,
  parts: PreviewGeometry[],
  bones: BoneInfo[],
  opts: { prefix?: string; size?: number; markers?: boolean } = {},
): CharacterPreviewFiles {
  const meshes: PreviewMesh[] = parts.length
    ? parts.map((p) => ({ positions: p.positions, indices: p.indices, color: p.color }))
    : [skeletonSticks(bones)];
  const markers =
    opts.markers === false
      ? []
      : bones.filter((b) => b.bindPos).map((b) => b.bindPos as [number, number, number]);
  const size = opts.size ?? 768;
  const prefix = opts.prefix ?? '';
  const front = path.join(dir, `${prefix}front.png`);
  const side = path.join(dir, `${prefix}side.png`);
  const common = { width: size, height: size, background: [24, 26, 32] as [number, number, number] };
  // the rasterizer's 'side' camera sits at -Y; turn the character 180° about Z so we see its face
  const turn = [-1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  writePreview(
    front,
    meshes.map((m) => ({ ...m, instances: [turn] })),
    {
      ...common,
      view: 'side',
      markers: markers.map((p) => [-p[0], -p[1], p[2]] as [number, number, number]),
    },
  );
  writePreview(side, meshes, { ...common, view: 'front', markers });
  return { front, side };
}
