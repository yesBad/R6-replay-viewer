/**
 * Procedural mock MapScene ("Mock House") in the frozen r6-mapscene format, matching the mock round
 * (layout.ts): basement, 1F, 2F, roof slabs, outer/inner walls with door gaps, a stair ramp to 2F,
 * instanced crates, an alpha-masked fence, a glass pane and ground tiles.
 *
 * Breakables (unit 35, `manifest.breakables`, MOCK_BREAKABLES in layout.ts): a 1F soft wall, a 2F soft floor
 * panel (four boxes) with a hatch, a map barricade in the 1F west door y ∈ [7, 9] with 6 pre-fractured
 * planks, and a 2F cabinet with 12 pre-fractured pieces (one fragment placement group, 12 instances).
 *
 * Exercises: per-mesh f32x3 positions, snorm8x4 normals, f16x2 uvs, u16 indices, multi-instance
 * placements, LODs, cells, rgba8 (with mips + alpha) and BC1 textures, opaque / mask / blend materials.
 *
 * `createMockMapScene()` returns the manifest plus its files keyed by manifest-relative uri, ready to be
 * written to `<cacheDir>/mapscene/<worldId>/` or served from memory.
 */
import type { MapBreakable } from '../contracts/destruction';
import type {
  Box3,
  BufferView,
  MapMaterial,
  MapMesh,
  MapPlacementGroup,
  MapSceneManifest,
  MapTexture,
} from '../contracts/mapscene';
import { toHalf } from '../util';
import {
  MOCK_BREAKABLES,
  MOCK_BUILDING,
  MOCK_FLOOR_Z,
  MOCK_FLOORS,
  MOCK_MAP_KEY,
  MOCK_MAP_NAME,
  MOCK_SITES,
  MOCK_STAIRS,
  MOCK_WORLD_ID,
} from './layout';

export interface MockMapScene {
  manifest: MapSceneManifest;
  /** uri (relative to manifest.json) → bytes */
  files: Record<string, Uint8Array>;
}

/** Material ids in the mock scene. */
export const MOCK_MATERIALS = {
  concrete: 0,
  wallBrick: 1,
  woodFloor: 2,
  crate: 3,
  fence: 4,
  glass: 5,
  ground: 6,
  siteMarker: 7,
  drywall: 8,
  plank: 9,
  cabinet: 10,
} as const;

class Bytes {
  private buf = new Uint8Array(1 << 16);
  length = 0;
  private grow(n: number) {
    if (this.length + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.length + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.length));
    this.buf = nb;
  }
  align(n = 4) {
    const pad = (n - (this.length % n)) % n;
    this.grow(pad);
    this.length += pad;
  }
  push(bytes: Uint8Array): number {
    this.align();
    const at = this.length;
    this.grow(bytes.length);
    this.buf.set(bytes, at);
    this.length += bytes.length;
    return at;
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

type Size = [number, number, number];

/** Axis-aligned box mesh centred on the origin; UVs tile every `tile` metres. */
function boxGeometry(size: Size, tile: number) {
  const [hx, hy, hz] = [size[0] / 2, size[1] / 2, size[2] / 2];
  // face: normal, u axis, v axis (each as index + sign), extents
  const faces: { n: Size; u: Size; v: Size; du: number; dv: number }[] = [
    { n: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1], du: size[1], dv: size[2] },
    { n: [-1, 0, 0], u: [0, -1, 0], v: [0, 0, 1], du: size[1], dv: size[2] },
    { n: [0, 1, 0], u: [-1, 0, 0], v: [0, 0, 1], du: size[0], dv: size[2] },
    { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1], du: size[0], dv: size[2] },
    { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0], du: size[0], dv: size[1] },
    { n: [0, 0, -1], u: [1, 0, 0], v: [0, -1, 0], du: size[0], dv: size[1] },
  ];
  const pos = new Float32Array(24 * 3);
  const nrm = new Int8Array(24 * 4);
  const uv = new Uint16Array(24 * 2);
  const idx = new Uint16Array(36);
  const h: Size = [hx, hy, hz];
  faces.forEach((f, fi) => {
    const corners: [number, number][] = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    corners.forEach(([su, sv], ci) => {
      const vi = fi * 4 + ci;
      for (let a = 0; a < 3; a++) pos[vi * 3 + a] = (f.n[a] + f.u[a] * su + f.v[a] * sv) * h[a];
      for (let a = 0; a < 3; a++) nrm[vi * 4 + a] = Math.round(f.n[a] * 127);
      nrm[vi * 4 + 3] = 0;
      uv[vi * 2] = toHalf(((su + 1) / 2) * (f.du / tile));
      uv[vi * 2 + 1] = toHalf(((1 - sv) / 2) * (f.dv / tile));
    });
    const b = fi * 4;
    idx.set([b, b + 1, b + 2, b, b + 2, b + 3], fi * 6);
  });
  return { pos, nrm, uv, idx };
}

function matrixTRS(center: Size): Float32Array {
  // column-major (three.js Matrix4.elements); translation only (geometry is pre-sized)
  return Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, center[0], center[1], center[2], 1]);
}

function rotZ(center: Size, yaw: number): Float32Array {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  return Float32Array.from([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, center[0], center[1], center[2], 1]);
}

function u8(arr: ArrayBufferView): Uint8Array {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

// ── textures ──

function rgbaChecker(size: number, a: number[], b: number[], cells: number, alphaHoles = false) {
  const mips: Uint8Array[] = [];
  for (let s = size; s >= 1; s >>= 1) {
    const px = new Uint8Array(s * s * 4);
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const cx = Math.floor((x / s) * cells);
        const cy = Math.floor((y / s) * cells);
        const c = (cx + cy) % 2 === 0 ? a : b;
        const o = (y * s + x) * 4;
        px[o] = c[0];
        px[o + 1] = c[1];
        px[o + 2] = c[2];
        let alpha = 255;
        if (alphaHoles) {
          // chain-link: thin diagonal wires, holes elsewhere
          const u = (x / s) * cells;
          const v = (y / s) * cells;
          const d1 = Math.abs(((u + v) % 1) - 0.5);
          const d2 = Math.abs(((u - v + 64) % 1) - 0.5);
          alpha = d1 > 0.42 || d2 > 0.42 || s <= 4 ? 255 : 0;
        }
        px[o + 3] = alpha;
      }
    }
    mips.push(px);
  }
  return mips;
}

function rgb565(r: number, g: number, b: number): number {
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
}

/** BC1 "brick" texture: alternating block rows offset by half a brick, mortar lines via index bits. */
function bc1Bricks(size: number) {
  const mips: Uint8Array[] = [];
  const brick = rgb565(150, 70, 52);
  const mortar = rgb565(190, 185, 175);
  const c0 = Math.max(brick, mortar);
  const c1 = Math.min(brick, mortar);
  const brickIdx = c0 === brick ? 0 : 1;
  const mortarIdx = 1 - brickIdx;
  for (let s = size; s >= 1; s >>= 1) {
    const bw = Math.max(1, Math.ceil(s / 4));
    const out = new Uint8Array(bw * bw * 8);
    for (let by = 0; by < bw; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const o = (by * bw + bx) * 8;
        out[o] = c0 & 0xff;
        out[o + 1] = c0 >> 8;
        out[o + 2] = c1 & 0xff;
        out[o + 3] = c1 >> 8;
        let bits = 0;
        for (let py = 0; py < 4; py++) {
          for (let px = 0; px < 4; px++) {
            const x = bx * 4 + px;
            const y = by * 4 + py;
            const row = Math.floor(y / 4);
            const shift = row % 2 ? 4 : 0;
            const isMortar = s >= 16 && (y % 4 === 3 || (x + shift) % 8 === 7);
            bits |= (isMortar ? mortarIdx : brickIdx) << (2 * (py * 4 + px));
          }
        }
        out[o + 4] = bits & 0xff;
        out[o + 5] = (bits >>> 8) & 0xff;
        out[o + 6] = (bits >>> 16) & 0xff;
        out[o + 7] = (bits >>> 24) & 0xff;
      }
    }
    mips.push(out);
  }
  return mips;
}

export function createMockMapScene(): MockMapScene {
  const geo = new Bytes();
  const inst = new Bytes();
  const meshes: MapMesh[] = [];
  const placements: MapPlacementGroup[] = [];
  const files: Record<string, Uint8Array> = {};
  let triangles = 0;
  let instances = 0;

  const view = (buffer: number, byteOffset: number, byteLength: number): BufferView => ({
    buffer,
    byteOffset,
    byteLength,
  });

  const addMesh = (size: Size, tile: number, lods = 1): number => {
    const g = boxGeometry(size, tile);
    const pOff = geo.push(u8(g.pos));
    const nOff = geo.push(u8(g.nrm));
    const uOff = geo.push(u8(g.uv));
    const iOff = geo.push(u8(g.idx));
    const id = meshes.length;
    const full = { start: 0, count: 36, slot: 0 };
    meshes.push({
      id,
      vertexCount: 24,
      attributes: {
        position: { view: view(0, pOff, g.pos.byteLength), format: 'f32x3' },
        normal: { view: view(0, nOff, g.nrm.byteLength), format: 'snorm8x4' },
        uv0: { view: view(0, uOff, g.uv.byteLength), format: 'f16x2' },
      },
      index: { view: view(0, iOff, g.idx.byteLength), type: 'u16' },
      lods:
        lods > 1
          ? [{ submeshes: [full], maxDistance: 60 }, { submeshes: [{ start: 24, count: 12, slot: 0 }] }]
          : [{ submeshes: [full] }],
      bounds: {
        min: [-size[0] / 2, -size[1] / 2, -size[2] / 2],
        max: [size[0] / 2, size[1] / 2, size[2] / 2],
      },
    });
    return id;
  };

  const boundsOf = (mats: Float32Array[], half: Size): Box3 => {
    const min: Size = [Infinity, Infinity, Infinity];
    const max: Size = [-Infinity, -Infinity, -Infinity];
    for (const m of mats) {
      for (let a = 0; a < 3; a++) {
        // |R| * half extents (axis-aligned bound of a rotated box)
        const ext = Math.abs(m[a]) * half[0] + Math.abs(m[4 + a]) * half[1] + Math.abs(m[8 + a]) * half[2];
        min[a] = Math.min(min[a], m[12 + a] - ext);
        max[a] = Math.max(max[a], m[12 + a] + ext);
      }
    }
    return { min, max };
  };

  const place = (
    mesh: number,
    material: number,
    mats: Float32Array[],
    kind: MapPlacementGroup['kind'] = 'static',
    extra: Partial<MapPlacementGroup> = {},
  ) => {
    const all = new Float32Array(mats.length * 16);
    for (let i = 0; i < mats.length; i++) all.set(mats[i], i * 16);
    const off = inst.push(u8(all));
    const b = meshes[mesh].bounds;
    const half: Size = [b.max[0], b.max[1], b.max[2]];
    placements.push({
      mesh,
      materials: [material],
      instances: view(1, off, all.byteLength),
      count: mats.length,
      kind,
      bounds: boundsOf(mats, half),
      entityUids: mats.map((_, i) => String(9000000 + placements.length * 100 + i)),
      ...extra,
    });
    instances += mats.length;
    triangles += mats.length * 12;
  };

  /** Static box from min/max corners. */
  const box = (
    min: Size,
    max: Size,
    material: number,
    kind: MapPlacementGroup['kind'] = 'static',
    tile = 2,
    extra: Partial<MapPlacementGroup> = {},
  ) => {
    const size: Size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const center: Size = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const mesh = addMesh(size, tile);
    place(mesh, material, [matrixTRS(center)], kind, extra);
    return placements.length - 1;
  };

  const { minX, maxX, minY, maxY } = MOCK_BUILDING;
  const SLAB = 0.3;
  const WALL = 0.3;
  const M = MOCK_MATERIALS;

  // ground tiles around the building (backdrop), top at z = -0.02
  const G = 60;
  box([-G, -G, -0.4], [minX, G, -0.02], M.ground, 'backdrop', 4);
  box([maxX, -G, -0.4], [G, G, -0.02], M.ground, 'backdrop', 4);
  box([minX, maxY, -0.4], [maxX, G, -0.02], M.ground, 'backdrop', 4);
  box([minX, -G, -0.4], [maxX, minY, -0.02], M.ground, 'backdrop', 4);

  // slabs (top surface at floor height)
  const slab = (z: number, mat: number, rects: [number, number, number, number][]) => {
    for (const [x0, x1, y0, y1] of rects) box([x0, y0, z - SLAB], [x1, y1, z], mat);
  };
  slab(MOCK_FLOOR_Z.B, M.concrete, [[minX, maxX, minY, maxY]]);
  slab(MOCK_FLOOR_Z['1F'], M.woodFloor, [[minX, maxX, minY, maxY]]);
  const S = MOCK_STAIRS;
  slab(MOCK_FLOOR_Z['2F'], M.woodFloor, [
    // around the soft floor panel x ∈ [−13, −8], y ∈ [−9, −4]
    [minX, -13, minY, maxY],
    [-8, S.x0, minY, maxY],
    [-13, -8, minY, -9],
    [-13, -8, -4, maxY],
    [S.x0, maxX, S.y1, maxY],
    [S.x1, maxX, minY, S.y1],
  ]);
  const z2 = MOCK_FLOOR_Z['2F'];
  const B = MOCK_BREAKABLES;
  // soft floor panel: four boxes around the hatch opening x ∈ [−11, −10], y ∈ [−7, −6]
  const floorParts = (
    [
      [-13, -11, -9, -4],
      [-10, -8, -9, -4],
      [-11, -10, -9, -7],
      [-11, -10, -6, -4],
    ] as const
  ).map(([x0, x1, y0, y1]) =>
    box([x0, y0, z2 - SLAB], [x1, y1, z2], M.woodFloor, 'breakable', 2, {
      breakableGroup: 1,
      entityUids: [B.floor.uid],
    }),
  );
  const hatchPg = box([-11, -7, z2 - 0.1], [-10, -6, z2], M.plank, 'breakable', 1, {
    breakableGroup: 2,
    entityUids: [B.hatch.uid],
  });
  slab(MOCK_FLOOR_Z.R, M.concrete, [[minX, maxX, minY, maxY]]);

  // outer walls per storey; west wall has door gaps on 1F where the attackers enter
  const storeys: [number, number][] = [
    [MOCK_FLOOR_Z.B, MOCK_FLOOR_Z['1F'] - SLAB],
    [MOCK_FLOOR_Z['1F'], MOCK_FLOOR_Z['2F'] - SLAB],
    [MOCK_FLOOR_Z['2F'], MOCK_FLOOR_Z.R - SLAB],
  ];
  storeys.forEach(([z0, z1], si) => {
    box([minX, maxY - WALL, z0], [maxX, maxY, z1], M.wallBrick); // north
    box([minX, minY, z0], [maxX, minY + WALL, z1], M.wallBrick); // south
    box([maxX - WALL, minY + WALL, z0], [maxX, maxY - WALL, z1], M.wallBrick); // east
    if (si === 1) {
      const segs: [number, number][] = [
        [-10, -9],
        [-7, -5],
        [-3, -1],
        [1, 3],
        [5, 7],
        [9, 10],
      ];
      for (const [y0, y1] of segs)
        box([minX, Math.max(minY + WALL, y0), z0], [minX + WALL, Math.min(maxY - WALL, y1), z1], M.wallBrick);
      // door headers above the gaps
      box([minX, minY + WALL, z1 - 0.9], [minX + WALL, maxY - WALL, z1], M.wallBrick);
    } else {
      box([minX, minY + WALL, z0], [minX + WALL, maxY - WALL, z1], M.wallBrick);
    }
  });

  // 1F interior wall at x = 0 with gaps y ∈ [-8,-4] and [0,4]; north segment is breakable
  const [f1z0, f1z1] = storeys[1];
  box([-WALL / 2, minY + WALL, f1z0], [WALL / 2, -8, f1z1], M.concrete, 'static', 2);
  box([-WALL / 2, -4, f1z0], [WALL / 2, 0, f1z1], M.concrete, 'static', 2);
  const softWallPg = box([-WALL / 2, 4, f1z0], [WALL / 2, maxY - WALL, f1z1], M.drywall, 'breakable', 2, {
    breakableGroup: 0,
    entityUids: [B.softWall.uid],
  });

  // map barricade in the 1F west door y ∈ [7, 9] (z 0 … 2.2): intact boards + 6 pre-fractured planks
  const bx = B.barricade.center[0];
  const doorTop = f1z1 - 0.9;
  const barricadePg = box([bx - 0.025, 7, f1z0], [bx + 0.025, 9, doorTop], M.plank, 'breakable', 1, {
    breakableGroup: 3,
    entityUids: [B.barricade.uid],
  });
  const plankH = (doorTop - f1z0) / 6;
  const plankMesh = addMesh([0.05, 2, plankH * 0.92], 1);
  place(
    plankMesh,
    M.plank,
    Array.from({ length: 6 }, (_, i) => matrixTRS([bx, 8, f1z0 + plankH * (i + 0.5)])),
    'breakable',
    { breakableGroup: 3, fragment: true, entityUids: Array.from({ length: 6 }, () => B.barricade.uid) },
  );
  const barricadePiecesPg = placements.length - 1;

  // 2F interior wall at y = 2 from x = 0 to east wall with a door x ∈ [8.5, 12]
  const [f2z0, f2z1] = storeys[2];
  box([0, 2 - WALL / 2, f2z0], [8.5, 2 + WALL / 2, f2z1], M.wallBrick);
  box([12, 2 - WALL / 2, f2z0], [maxX - WALL, 2 + WALL / 2, f2z1], M.wallBrick);

  // 2F cabinet north of the y = 2 wall: intact box + 2 × 2 × 3 pre-fractured pieces
  const cab = B.cabinet.center;
  const cabSize: Size = [1.2, 0.5, 1.2];
  const cabMin: Size = [cab[0] - cabSize[0] / 2, cab[1] - cabSize[1] / 2, z2];
  const cabinetPg = box(
    cabMin,
    [cabMin[0] + cabSize[0], cabMin[1] + cabSize[1], z2 + cabSize[2]],
    M.cabinet,
    'breakable',
    1,
    {
      breakableGroup: 4,
      entityUids: [B.cabinet.uid],
    },
  );
  const piece: Size = [cabSize[0] / 2, cabSize[1] / 2, cabSize[2] / 3];
  const pieceMesh = addMesh([piece[0] * 0.98, piece[1] * 0.98, piece[2] * 0.98], 1);
  const pieceMats: Float32Array[] = [];
  for (let iz = 0; iz < 3; iz++)
    for (let iy = 0; iy < 2; iy++)
      for (let ix = 0; ix < 2; ix++)
        pieceMats.push(
          matrixTRS([
            cabMin[0] + piece[0] * (ix + 0.5),
            cabMin[1] + piece[1] * (iy + 0.5),
            cabMin[2] + piece[2] * (iz + 0.5),
          ]),
        );
  place(pieceMesh, M.cabinet, pieceMats, 'breakable', {
    breakableGroup: 4,
    fragment: true,
    entityUids: pieceMats.map(() => B.cabinet.uid),
  });
  const cabinetPiecesPg = placements.length - 1;

  // stairs: 10 steps along +X
  const steps = 10;
  for (let i = 0; i < steps; i++) {
    const x0 = S.x0 + ((S.x1 - S.x0) * i) / steps;
    const x1 = S.x0 + ((S.x1 - S.x0) * (i + 1)) / steps;
    const top = S.z0 + ((S.z1 - S.z0) * (i + 1)) / steps;
    box([x0, S.y0, S.z0], [x1, S.y1, top], M.concrete, 'static', 1);
  }

  // instanced crates (2 LODs) + rotated variants
  const crate = addMesh([1, 1, 1], 1, 2);
  place(
    crate,
    M.crate,
    [
      matrixTRS([-12, 8, 0.5]),
      matrixTRS([-12, 6.9, 0.5]),
      matrixTRS([-12, 7.45, 1.5]),
      rotZ([10, -3, 0.5], 0.4),
      rotZ([-6, -8, 0.5], 1.1),
      rotZ([13, 8, 3.9], 0.2),
      rotZ([-10, -6, -2.9], 0.7),
      rotZ([4, 6, -2.9], 0),
    ],
    'prop',
  );

  // site markers (thin tables)
  box(
    [MOCK_SITES.A.pos[0] - 0.8, MOCK_SITES.A.pos[1] - 0.4, MOCK_SITES.A.pos[2]],
    [MOCK_SITES.A.pos[0] + 0.8, MOCK_SITES.A.pos[1] + 0.4, MOCK_SITES.A.pos[2] + 0.75],
    M.siteMarker,
    'prop',
    1,
  );
  box(
    [MOCK_SITES.B.pos[0] - 1.5, MOCK_SITES.B.pos[1] - 0.3, MOCK_SITES.B.pos[2]],
    [MOCK_SITES.B.pos[0] + 1.5, MOCK_SITES.B.pos[1] + 0.3, MOCK_SITES.B.pos[2] + 0.9],
    M.siteMarker,
    'prop',
    1,
  );

  // alpha-masked fence west of the building, glass pane in the north wall gap area
  box([-30, -12, 0], [-30 + 0.05, -4, 2.2], M.fence, 'prop', 2);
  box([-30, 4, 0], [-30 + 0.05, 12, 2.2], M.fence, 'prop', 2);
  box([-4, maxY + 0.02, 4.2], [-2, maxY + 0.06, 5.6], M.glass, 'prop', 2);

  // ── textures ──
  const textures: MapTexture[] = [];
  const addTexture = (
    format: MapTexture['format'],
    size: number,
    mips: Uint8Array[],
    srgb: boolean,
    role: MapTexture['role'],
  ) => {
    const id = textures.length;
    const total = mips.reduce((s, m) => s + m.length, 0);
    const data = new Uint8Array(total);
    let off = 0;
    const mipViews = mips.map((m, i) => {
      data.set(m, off);
      const v = {
        byteOffset: off,
        byteLength: m.length,
        width: Math.max(1, size >> i),
        height: Math.max(1, size >> i),
      };
      off += m.length;
      return v;
    });
    const uri = `textures/${id}.bin`;
    files[uri] = data;
    textures.push({ id, uri, format, width: size, height: size, srgb, mips: mipViews, role });
    return id;
  };
  const tConcrete = addTexture(
    'rgba8',
    64,
    rgbaChecker(64, [128, 128, 124], [112, 112, 108], 8),
    true,
    'albedo',
  );
  const tBrick = addTexture('bc1', 64, bc1Bricks(64), true, 'albedo');
  const tWood = addTexture('rgba8', 64, rgbaChecker(64, [140, 98, 60], [122, 84, 50], 4), true, 'albedo');
  const tFence = addTexture(
    'rgba8',
    64,
    rgbaChecker(64, [170, 175, 180], [150, 155, 160], 8, true),
    true,
    'albedo',
  );
  const tGround = addTexture('rgba8', 32, rgbaChecker(32, [78, 92, 60], [70, 84, 54], 4), true, 'albedo');
  const tDrywall = addTexture(
    'rgba8',
    64,
    rgbaChecker(64, [204, 199, 188], [194, 189, 178], 16),
    true,
    'albedo',
  );

  const materials: MapMaterial[] = [
    { id: M.concrete, albedo: tConcrete, color: [1, 1, 1, 1], alphaMode: 'opaque' },
    { id: M.wallBrick, albedo: tBrick, color: [1, 1, 1, 1], alphaMode: 'opaque' },
    { id: M.woodFloor, albedo: tWood, color: [1, 1, 1, 1], alphaMode: 'opaque' },
    { id: M.crate, color: [0.42, 0.3, 0.16, 1], alphaMode: 'opaque', hint: 'wood' },
    {
      id: M.fence,
      albedo: tFence,
      color: [1, 1, 1, 1],
      alphaMode: 'mask',
      alphaCutoff: 0.5,
      doubleSided: true,
      hint: 'fence',
    },
    { id: M.glass, color: [0.6, 0.75, 0.85, 0.3], alphaMode: 'blend', doubleSided: true, hint: 'glass' },
    { id: M.ground, albedo: tGround, color: [1, 1, 1, 1], alphaMode: 'opaque', hint: 'terrain' },
    { id: M.siteMarker, color: [0.85, 0.2, 0.15, 1], alphaMode: 'opaque' },
    { id: M.drywall, albedo: tDrywall, color: [1, 1, 1, 1], alphaMode: 'opaque', hint: 'drywall' },
    { id: M.plank, albedo: tWood, color: [0.8, 0.68, 0.55, 1], alphaMode: 'opaque', hint: 'wood' },
    { id: M.cabinet, color: [0.28, 0.33, 0.38, 1], alphaMode: 'opaque' },
  ];

  // ── breakables table (contracts/destruction.ts) ──
  const boundsOfPlacements = (pgs: number[]): Box3 => {
    const min: Size = [Infinity, Infinity, Infinity];
    const max: Size = [-Infinity, -Infinity, -Infinity];
    for (const pg of pgs)
      for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], placements[pg].bounds.min[a]);
        max[a] = Math.max(max[a], placements[pg].bounds.max[a]);
      }
    return { min, max };
  };
  const pairs = (pg: number, n = 1) => Array.from({ length: n }, (_, i) => [pg, i]).flat();
  const breakables: MapBreakable[] = [
    {
      id: 0,
      entityUid: B.softWall.uid,
      kind: 'wall',
      procedural: true,
      intact: pairs(softWallPg),
      bounds: boundsOfPlacements([softWallPg]),
      surface: {
        center: B.softWall.center,
        normal: [1, 0, 0],
        size: [maxY - WALL - 4, f1z1 - f1z0],
        thickness: WALL,
      },
    },
    {
      id: 1,
      entityUid: B.floor.uid,
      kind: 'floor',
      procedural: true,
      intact: floorParts.flatMap((pg) => pairs(pg)),
      bounds: boundsOfPlacements(floorParts),
      surface: { center: B.floor.center, normal: [0, 0, 1], size: [5, 5], thickness: SLAB },
    },
    {
      id: 2,
      entityUid: B.hatch.uid,
      kind: 'hatch',
      procedural: true,
      intact: pairs(hatchPg),
      bounds: boundsOfPlacements([hatchPg]),
      surface: { center: B.hatch.center, normal: [0, 0, 1], size: [1, 1], thickness: 0.1 },
    },
    {
      id: 3,
      entityUid: B.barricade.uid,
      kind: 'barricade',
      procedural: false,
      intact: pairs(barricadePg),
      fragments: pairs(barricadePiecesPg, 6),
      bounds: boundsOfPlacements([barricadePg]),
    },
    {
      id: 4,
      entityUid: B.cabinet.uid,
      kind: 'prop',
      procedural: false,
      intact: pairs(cabinetPg),
      fragments: pairs(cabinetPiecesPg, 12),
      bounds: boundsOfPlacements([cabinetPg]),
    },
  ];

  // cells: inside the building / outside
  const inside: number[] = [];
  const outside: number[] = [];
  placements.forEach((p, i) => {
    const c = [(p.bounds.min[0] + p.bounds.max[0]) / 2, (p.bounds.min[1] + p.bounds.max[1]) / 2];
    const isIn = c[0] >= minX - 0.5 && c[0] <= maxX + 0.5 && c[1] >= minY - 0.5 && c[1] <= maxY + 0.5;
    p.cell = isIn ? 0 : 1;
    (isIn ? inside : outside).push(i);
  });

  files['geometry.bin'] = geo.bytes();
  files['instances.bin'] = inst.bytes();
  const textureBytes = textures.reduce((s, t) => s + files[t.uri].length, 0);

  const manifest: MapSceneManifest = {
    format: 'r6-mapscene',
    version: 1,
    worldId: MOCK_WORLD_ID,
    mapKey: MOCK_MAP_KEY,
    name: MOCK_MAP_NAME,
    builtAt: '2026-01-01T00:00:00.000Z',
    source: { stamp: 'mock', textureTier: 0 },
    frame: 'replay-zup',
    bounds: { min: [-G, -G, MOCK_FLOOR_Z.B - SLAB], max: [G, G, MOCK_FLOOR_Z.R] },
    buffers: [
      { uri: 'geometry.bin', byteLength: files['geometry.bin'].length },
      { uri: 'instances.bin', byteLength: files['instances.bin'].length },
    ],
    meshes,
    materials,
    textures,
    placements,
    cells: [
      {
        id: 0,
        bounds: { min: [minX, minY, MOCK_FLOOR_Z.B - SLAB], max: [maxX, maxY, MOCK_FLOOR_Z.R] },
        groups: inside,
      },
      { id: 1, bounds: { min: [-G, -G, -1], max: [G, G, 3] }, groups: outside },
    ],
    floors: MOCK_FLOORS,
    stats: { meshes: meshes.length, instances, triangles, textures: textures.length, textureBytes },
    breakables,
  };
  return { manifest, files };
}
