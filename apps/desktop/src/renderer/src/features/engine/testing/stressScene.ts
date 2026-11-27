/**
 * Synthetic stress MapScene (frozen r6-mapscene format, in memory) at Clubhouse scale:
 * ~20k instances of ~4k unique meshes, ~10M instanced LOD0 triangles, ~470 materials, a multi-floor
 * building with slabs + walls, LOD chains (subdivided boxes), culling cells, breakables, far backdrop and
 * every texture path (BC1 / BC1-alpha / BC3 / BC4 / BC5 normals / BC7 / rgba8).
 *
 * Used by the `engine.loadStress` test hook (e2e fps gate) and unit tests (small configurations).
 */
import {
  type BufferView,
  type MapCell,
  type MapMaterial,
  type MapMesh,
  type MapPlacementGroup,
  type MapSceneManifest,
  type MapTexture,
  mulberry32,
  toHalf,
} from '@r6/shared';
import type { BcFormat } from '../map/bcDecode';
import { encodeBc, mipChain } from './bcEncode';

export interface StressOptions {
  instances?: number;
  meshes?: number;
  materials?: number;
  /** Building footprint (m, square) and storeys. */
  size?: number;
  floors?: number;
  textureSize?: number;
  /** Culling cell size (m). */
  cell?: number;
  seed?: number;
}

export interface StressScene {
  manifest: MapSceneManifest;
  files: Record<string, Uint8Array>;
}

class Bytes {
  private buf = new Uint8Array(1 << 20);
  length = 0;
  push(b: Uint8Array): number {
    const pad = (4 - (this.length % 4)) % 4;
    const need = this.length + pad + b.length;
    if (need > this.buf.length) {
      let cap = this.buf.length;
      while (cap < need) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, this.length));
      this.buf = nb;
    }
    this.length += pad;
    const at = this.length;
    this.buf.set(b, at);
    this.length += b.length;
    return at;
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

const u8 = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

/**
 * Box of size (sx, sy, sz) with every face subdivided n×n. LOD k uses every 2^k-th grid line (same
 * vertices), so LODs share the vertex buffer like the game's meshes. Two slots: sides (0), top/bottom (1).
 */
function subdividedBox(sx: number, sy: number, sz: number, n: number, tile: number, twoSlots: boolean) {
  const faces = [
    { n: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1], du: sy, dv: sz, slot: 0 },
    { n: [-1, 0, 0], u: [0, -1, 0], v: [0, 0, 1], du: sy, dv: sz, slot: 0 },
    { n: [0, 1, 0], u: [-1, 0, 0], v: [0, 0, 1], du: sx, dv: sz, slot: 0 },
    { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1], du: sx, dv: sz, slot: 0 },
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0], du: sx, dv: sy, slot: 1 },
    { n: [0, 0, -1], u: [1, 0, 0], v: [0, -1, 0], du: sx, dv: sy, slot: 1 },
  ];
  const h = [sx / 2, sy / 2, sz / 2];
  const vpf = (n + 1) * (n + 1);
  const nv = 6 * vpf;
  const pos = new Float32Array(nv * 3);
  const nrm = new Int8Array(nv * 4);
  const uv = new Uint16Array(nv * 2);
  faces.forEach((f, fi) => {
    for (let j = 0; j <= n; j++) {
      for (let i = 0; i <= n; i++) {
        const su = (i / n) * 2 - 1;
        const sv = (j / n) * 2 - 1;
        const vi = fi * vpf + j * (n + 1) + i;
        for (let a = 0; a < 3; a++) pos[vi * 3 + a] = (f.n[a] + f.u[a] * su + f.v[a] * sv) * h[a];
        for (let a = 0; a < 3; a++) nrm[vi * 4 + a] = f.n[a] * 127;
        uv[vi * 2] = toHalf(((su + 1) / 2) * (f.du / tile));
        uv[vi * 2 + 1] = toHalf(((1 - sv) / 2) * (f.dv / tile));
      }
    }
  });
  const lods: { slot0: number[]; slot1: number[] }[] = [];
  for (let step = 1; step <= n && lods.length < 3; step *= 2) {
    if (n % step) break;
    const s0: number[] = [];
    const s1: number[] = [];
    faces.forEach((f, fi) => {
      const out = twoSlots && f.slot === 1 ? s1 : s0;
      for (let j = 0; j < n; j += step) {
        for (let i = 0; i < n; i += step) {
          const a = fi * vpf + j * (n + 1) + i;
          const b = a + step;
          const c = a + step * (n + 1) + step;
          const d = a + step * (n + 1);
          out.push(a, b, c, a, c, d);
        }
      }
    });
    lods.push({ slot0: s0, slot1: s1 });
    if (step === n) break;
  }
  return { pos, nrm, uv, lods, nv };
}

// ── textures ──

function pattern(kind: number, size: number, rnd: () => number, alpha: boolean): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const base = [60 + rnd() * 150, 55 + rnd() * 130, 50 + rnd() * 120];
  const cells = 4 << Math.floor(rnd() * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * cells;
      const v = (y / size) * cells;
      const fu = u % 1;
      const fv = v % 1;
      let k = 1;
      if (kind % 3 === 0)
        k = fu < 0.06 || fv < 0.08 ? 0.55 : 1 - 0.12 * (((Math.floor(u) + Math.floor(v)) % 2) as number);
      else if (kind % 3 === 1) k = 0.8 + 0.2 * Math.sin(u * 7.1 + Math.sin(v * 3.3) * 2);
      else k = fv < 0.1 || (fu + (Math.floor(v) % 2) * 0.5) % 1 < 0.05 ? 0.6 : 0.95;
      const o = (y * size + x) * 4;
      px[o] = Math.min(255, base[0] * k);
      px[o + 1] = Math.min(255, base[1] * k);
      px[o + 2] = Math.min(255, base[2] * k);
      px[o + 3] = alpha ? (Math.abs(fu - 0.5) > 0.38 || Math.abs(fv - 0.5) > 0.38 ? 255 : 0) : 255;
    }
  }
  return px;
}

/** Tangent-space normals (RG = XY) of a tiled groove height field. */
function normalPattern(size: number, cells: number): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const height = (x: number, y: number) => {
    const fu = ((x / size) * cells) % 1;
    const fv = ((y / size) * cells) % 1;
    const e = Math.min(fu, 1 - fu, fv, 1 - fv);
    return Math.min(1, e * 12);
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (height((x + 1) % size, y) - height((x + size - 1) % size, y)) * 2;
      const dy = (height(x, (y + 1) % size) - height(x, (y + size - 1) % size)) * 2;
      const l = Math.hypot(dx, dy, 1);
      const o = (y * size + x) * 4;
      px[o] = Math.round(((-dx / l) * 0.5 + 0.5) * 255);
      px[o + 1] = Math.round(((-dy / l) * 0.5 + 0.5) * 255);
      px[o + 2] = 255;
      px[o + 3] = 255;
    }
  }
  return px;
}

export function createStressMapScene(opts: StressOptions = {}): StressScene {
  const rnd = mulberry32(opts.seed ?? 24);
  const N_INST = opts.instances ?? 20_000;
  const N_MESH = Math.min(opts.meshes ?? 4_000, N_INST);
  const N_MAT = opts.materials ?? 470;
  const SIZE = opts.size ?? 160;
  const FLOORS = opts.floors ?? 4;
  const STOREY = 4;
  const TS = opts.textureSize ?? 256;
  const CELL = opts.cell ?? 40;
  const files: Record<string, Uint8Array> = {};
  const geo = new Bytes();
  const inst = new Bytes();
  const view = (buffer: number, byteOffset: number, byteLength: number): BufferView => ({
    buffer,
    byteOffset,
    byteLength,
  });

  // textures: one of every path
  const textures: MapTexture[] = [];
  const addTex = (
    format: MapTexture['format'],
    rgba: Uint8Array,
    srgb: boolean,
    role: MapTexture['role'],
    alpha = false,
  ) => {
    const id = textures.length;
    const chain = mipChain(rgba, TS, TS);
    const levels = chain.map((l) =>
      format === 'rgba8' ? l.data : encodeBc(format as BcFormat, l.data, l.w, l.h, alpha),
    );
    const total = levels.reduce((s, l) => s + l.length, 0);
    const data = new Uint8Array(total);
    let off = 0;
    const mips = levels.map((l, i) => {
      data.set(l, off);
      const m = { byteOffset: off, byteLength: l.length, width: chain[i].w, height: chain[i].h };
      off += l.length;
      return m;
    });
    const uri = `textures/${id}.bin`;
    files[uri] = data;
    textures.push({ id, uri, format, width: TS, height: TS, srgb, mips, role });
    return id;
  };
  const albedo: number[] = [];
  const cutout: number[] = [];
  const formats: MapTexture['format'][] = [
    'bc1',
    'bc1',
    'bc1',
    'bc7',
    'bc7',
    'bc3',
    'rgba8',
    'bc1',
    'bc7',
    'bc3',
    'bc1',
    'rgba8',
  ];
  for (const [i, f] of formats.entries()) albedo.push(addTex(f, pattern(i, TS, rnd, false), true, 'albedo'));
  cutout.push(addTex('bc1', pattern(20, TS, rnd, true), true, 'albedo', true));
  cutout.push(addTex('bc3', pattern(21, TS, rnd, true), true, 'albedo'));
  cutout.push(addTex('rgba8', pattern(22, TS, rnd, true), true, 'albedo'));
  const normals = [4, 8, 16].map((c) => addTex('bc5', normalPattern(TS, c), false, 'normal'));
  const masks = [addTex('bc4', pattern(30, TS, rnd, false), false, 'mask')];

  // materials
  const materials: MapMaterial[] = [];
  for (let i = 0; i < N_MAT; i++) {
    const r = rnd();
    const m: MapMaterial = {
      id: i,
      albedo: albedo[i % albedo.length],
      normal: rnd() < 0.6 ? normals[i % normals.length] : undefined,
      spec: rnd() < 0.1 ? masks[0] : undefined,
      color: [0.75 + rnd() * 0.25, 0.75 + rnd() * 0.25, 0.75 + rnd() * 0.25, 1],
      alphaMode: 'opaque',
    };
    if (r < 0.05)
      Object.assign(m, {
        albedo: cutout[i % cutout.length],
        alphaMode: 'mask',
        alphaCutoff: 0.5,
        doubleSided: true,
        hint: 'fence',
      });
    else if (r < 0.065)
      Object.assign(m, {
        albedo: undefined,
        normal: undefined,
        color: [0.6, 0.75, 0.85, 0.35],
        alphaMode: 'blend',
        doubleSided: true,
        hint: 'glass',
      });
    else if (r < 0.075) Object.assign(m, { hint: 'light' });
    materials.push(m);
  }

  // meshes: ~5% architecture (walls), the rest props; subdivision levels give the tri distribution
  const meshes: MapMesh[] = [];
  const meshInfo: { tris: number; arch: boolean; size: [number, number, number] }[] = [];
  const subdiv = [4, 4, 6, 6, 6, 8, 8, 8, 10];
  for (let k = 0; k < N_MESH; k++) {
    const arch = k % 20 === 0;
    const n = arch ? 8 : subdiv[Math.floor(rnd() * subdiv.length)];
    const size: [number, number, number] = arch
      ? [0.3, 4 + rnd() * 10, STOREY - 0.3]
      : [0.3 + rnd() * 1.6, 0.3 + rnd() * 1.6, 0.3 + rnd() * 1.4];
    const two = rnd() < 0.3;
    const b = subdividedBox(size[0], size[1], size[2], n, arch ? 2 : 1, two);
    const pOff = geo.push(u8(b.pos));
    const nOff = geo.push(u8(b.nrm));
    const uOff = geo.push(u8(b.uv));
    const lodsOut: MapMesh['lods'] = [];
    let first = true;
    const allIdx: number[] = [];
    for (const [li, l] of b.lods.entries()) {
      const subs: { start: number; count: number; slot: number }[] = [];
      if (l.slot0.length) {
        subs.push({ start: allIdx.length, count: l.slot0.length, slot: 0 });
        allIdx.push(...l.slot0);
      }
      if (l.slot1.length) {
        subs.push({ start: allIdx.length, count: l.slot1.length, slot: 1 });
        allIdx.push(...l.slot1);
      }
      lodsOut.push({
        submeshes: subs,
        maxDistance: li < b.lods.length - 1 ? (arch ? 60 : 18) * 2 ** li : undefined,
      });
      if (first) {
        meshInfo.push({ tris: (l.slot0.length + l.slot1.length) / 3, arch, size });
        first = false;
      }
    }
    const idx = Uint16Array.from(allIdx);
    const iOff = geo.push(u8(idx));
    meshes.push({
      id: k,
      vertexCount: b.nv,
      attributes: {
        position: { view: view(0, pOff, b.pos.byteLength), format: 'f32x3' },
        normal: { view: view(0, nOff, b.nrm.byteLength), format: 'snorm8x4' },
        uv0: { view: view(0, uOff, b.uv.byteLength), format: 'f16x2' },
      },
      index: { view: view(0, iOff, idx.byteLength), type: 'u16' },
      lods: lodsOut,
      bounds: {
        min: [-size[0] / 2, -size[1] / 2, -size[2] / 2],
        max: [size[0] / 2, size[1] / 2, size[2] / 2],
      },
    });
  }

  // instance counts: Zipf-like, every mesh ≥ 1, total N_INST
  const counts = new Array<number>(N_MESH).fill(1);
  let left = N_INST - N_MESH;
  const weights = counts.map((_, k) => 1 / (k + 4) ** 0.95);
  const wsum = weights.reduce((s, w) => s + w, 0);
  for (let k = 0; k < N_MESH && left > 0; k++) {
    const add = Math.min(left, Math.floor(((N_INST - N_MESH) * weights[k]) / wsum));
    counts[k] += add;
    left -= add;
  }
  for (let k = 0; left > 0; k = (k + 1) % N_MESH, left--) counts[k]++;

  // placements: instances of a mesh grouped per culling cell
  const placements: MapPlacementGroup[] = [];
  const cellsN = Math.ceil(SIZE / CELL);
  const cellGroups = new Map<number, number[]>();
  const backdropCell = cellsN * cellsN;
  let triangles = 0;
  let instances = 0;
  const half = SIZE / 2;
  for (let k = 0; k < N_MESH; k++) {
    const info = meshInfo[k];
    const byCell = new Map<number, number[]>();
    for (let i = 0; i < counts[k]; i++) {
      const backdrop = !info.arch && rnd() < 0.003;
      let x: number;
      let y: number;
      let z: number;
      let yaw: number;
      if (backdrop) {
        const a = rnd() * Math.PI * 2;
        const r = 320 + rnd() * 200;
        x = Math.cos(a) * r;
        y = Math.sin(a) * r;
        z = info.size[2] / 2;
        yaw = rnd() * Math.PI * 2;
      } else {
        const floor = Math.floor(rnd() * FLOORS);
        x = (rnd() - 0.5) * (SIZE - 4);
        y = (rnd() - 0.5) * (SIZE - 4);
        z = floor * STOREY + info.size[2] / 2;
        yaw = info.arch ? (rnd() < 0.5 ? 0 : Math.PI / 2) : rnd() * Math.PI * 2;
      }
      const s = info.arch ? 1 : 0.8 + rnd() * 0.5;
      const c = Math.cos(yaw) * s;
      const sn = Math.sin(yaw) * s;
      const m = [c, sn, 0, 0, -sn, c, 0, 0, 0, 0, s, 0, x, y, z, 1];
      const cell = backdrop
        ? backdropCell
        : Math.min(cellsN - 1, Math.floor((x + half) / CELL)) * cellsN +
          Math.min(cellsN - 1, Math.floor((y + half) / CELL));
      let list = byCell.get(cell);
      if (!list) {
        list = [];
        byCell.set(cell, list);
      }
      list.push(...m);
    }
    for (const [cell, flat] of byCell) {
      const mats = Float32Array.from(flat);
      const n = mats.length / 16;
      const off = inst.push(u8(mats));
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      const r = (Math.hypot(...info.size) / 2) * 1.3;
      for (let i = 0; i < n; i++)
        for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], mats[i * 16 + 12 + a] - r);
          hi[a] = Math.max(hi[a], mats[i * 16 + 12 + a] + r);
        }
      const kind: MapPlacementGroup['kind'] =
        cell === backdropCell ? 'backdrop' : info.arch ? (rnd() < 0.08 ? 'breakable' : 'static') : 'prop';
      const slots = meshes[k].lods[0].submeshes.length > 1 ? 2 : 1;
      placements.push({
        mesh: k,
        materials: Array.from({ length: slots }, () => Math.floor(rnd() * N_MAT)),
        instances: view(1, off, mats.byteLength),
        count: n,
        kind,
        breakableGroup: kind === 'breakable' ? placements.length : undefined,
        bounds: { min: lo as [number, number, number], max: hi as [number, number, number] },
        cell,
      });
      let g = cellGroups.get(cell);
      if (!g) {
        g = [];
        cellGroups.set(cell, g);
      }
      g.push(placements.length - 1);
      instances += n;
      triangles += n * info.tris;
    }
  }

  // floor slabs (one textured box per storey and cell, so the building reads as floors)
  const slabMats = materials
    .filter((m) => m.alphaMode === 'opaque' && !m.hint)
    .slice(0, 3)
    .map((m) => m.id);
  const slab = subdividedBox(CELL, CELL, 0.3, 8, 4, false);
  const sp = geo.push(u8(slab.pos));
  const sn = geo.push(u8(slab.nrm));
  const su = geo.push(u8(slab.uv));
  const sIdx = Uint16Array.from(slab.lods[0].slot0);
  const si = geo.push(u8(sIdx));
  const slabMesh = meshes.length;
  meshes.push({
    id: slabMesh,
    vertexCount: slab.nv,
    attributes: {
      position: { view: view(0, sp, slab.pos.byteLength), format: 'f32x3' },
      normal: { view: view(0, sn, slab.nrm.byteLength), format: 'snorm8x4' },
      uv0: { view: view(0, su, slab.uv.byteLength), format: 'f16x2' },
    },
    index: { view: view(0, si, sIdx.byteLength), type: 'u16' },
    lods: [{ submeshes: [{ start: 0, count: sIdx.length, slot: 0 }] }],
    bounds: { min: [-CELL / 2, -CELL / 2, -0.15], max: [CELL / 2, CELL / 2, 0.15] },
  });
  for (let cx = 0; cx < cellsN; cx++) {
    for (let cy = 0; cy < cellsN; cy++) {
      const cell = cx * cellsN + cy;
      const flat: number[] = [];
      for (let f = 0; f < FLOORS; f++)
        flat.push(
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          0,
          0,
          0,
          1,
          0,
          -half + (cx + 0.5) * CELL,
          -half + (cy + 0.5) * CELL,
          f * STOREY - 0.15,
          1,
        );
      const mats = Float32Array.from(flat);
      const off = inst.push(u8(mats));
      placements.push({
        mesh: slabMesh,
        materials: [slabMats[(cx + cy) % slabMats.length]],
        instances: view(1, off, mats.byteLength),
        count: FLOORS,
        kind: 'static',
        bounds: {
          min: [-half + cx * CELL, -half + cy * CELL, -0.3],
          max: [-half + (cx + 1) * CELL, -half + (cy + 1) * CELL, FLOORS * STOREY],
        },
        cell,
      });
      const cg = cellGroups.get(cell);
      if (cg) cg.push(placements.length - 1);
      else cellGroups.set(cell, [placements.length - 1]);
      instances += FLOORS;
      triangles += FLOORS * (sIdx.length / 3);
    }
  }

  const cells: MapCell[] = [...cellGroups.entries()].map(([id, groups]) => {
    if (id === backdropCell) return { id, bounds: { min: [-600, -600, -5], max: [600, 600, 20] }, groups };
    const cx = Math.floor(id / cellsN);
    const cy = id % cellsN;
    return {
      id,
      bounds: {
        min: [-half + cx * CELL - 2, -half + cy * CELL - 2, -1],
        max: [-half + (cx + 1) * CELL + 2, -half + (cy + 1) * CELL + 2, FLOORS * STOREY + 2],
      },
      groups,
    };
  });

  files['geometry.bin'] = geo.bytes();
  files['instances.bin'] = inst.bytes();
  const textureBytes = textures.reduce((s, t) => s + files[t.uri].length, 0);
  const manifest: MapSceneManifest = {
    format: 'r6-mapscene',
    version: 1,
    worldId: '9999000024',
    mapKey: 'stress',
    name: 'Stress Test',
    builtAt: new Date(0).toISOString(),
    source: { stamp: 'stress', textureTier: 0 },
    frame: 'replay-zup',
    bounds: { min: [-520, -520, -1], max: [520, 520, FLOORS * STOREY] },
    buffers: [
      { uri: 'geometry.bin', byteLength: files['geometry.bin'].length },
      { uri: 'instances.bin', byteLength: files['instances.bin'].length },
    ],
    meshes,
    materials,
    textures,
    placements,
    cells,
    floors: Array.from({ length: FLOORS }, (_, f) => ({
      key: (['B', '1F', '2F', '3F', 'R'] as const)[Math.min(4, f)],
      label: `Floor ${f}`,
      zMin: f * STOREY - 0.5,
      zMax: (f + 1) * STOREY - 0.5,
    })),
    stats: { meshes: meshes.length, instances, triangles, textures: textures.length, textureBytes },
  };
  return { manifest, files };
}
