/**
 * Synthetic MapScene input (no game data): a two-storey building with slabs, walls, a two-slot wall,
 * breakable walls in two groups, instanced crates (with a content duplicate under another uid and
 * mirrored copies), 100 pillars, glass, foliage, a decal, an emissive sign, hills at 300 m / 2 km, a far
 * static prop, plus broken input (missing mesh/material/texture, NaN matrix, degenerate triangles, bad mips, tier-ignoring
 * texture). Used by the unit tests and `cli mapscene synthetic`. Counts calls for dedupe/cache tests.
 */
import type { FloorInfo } from '@r6/shared';
import type { DecodedMesh, MapPlacements, MaterialDef, PlacementInstance, TextureData } from '../contracts';
import type { BreakableSurfaceInfo } from '../world/breakables';
import type { BreakableInfo } from '../world/placements';
import { mipByteLength } from './textures';
import type { ForgeStat, MapSceneSource } from './types';

export const SYNTHETIC_WORLD_ID = '900000000012';

export const SYNTHETIC_FLOORS: FloorInfo[] = [
  { key: '1F', label: '1st Floor', zMin: -1.2, zMax: 2.3 },
  { key: '2F', label: '2nd Floor', zMin: 2.3, zMax: 5.8 },
  { key: 'R', label: 'Roof', zMin: 5.8, zMax: 60 },
];

export const MESH = {
  box: 0x1001n,
  crate: 0x1002n,
  crateDup: 0x1003n,
  wall2: 0x1004n,
  hill: 0x1005n,
  missing: 0x1006n,
  degenerate: 0x1007n,
  noNormals: 0x1008n,
} as const;

/** Meshes of the `breakables: true` source: real-size meshes under unscaled entity matrices, like the game. */
export const BMESH = {
  drywall: 0x1010n,
  studFrame: 0x1011n,
  stud: 0x1012n,
  floorTop: 0x1013n,
  hatchFrame: 0x1014n,
  hatchBoardTop: 0x1015n,
  hatchBoardBottom: 0x1016n,
  hatchBit: 0x1017n,
  pane: 0x1018n,
  crateBit: 0x1019n,
  bottle: 0x101an,
  shard: 0x101bn,
  smallBox: 0x101cn,
} as const;

/** Impact profile (0x2FDE1A62) uids of the synthetic breakables. */
export const SURFACE_TYPE = { drywall: 0x4001n, glass: 0x4002n, wood: 0x4003n } as const;

export const MAT = {
  concrete: 0x2001n,
  brick: 0x2002n,
  crate: 0x2003n,
  glass: 0x2004n,
  foliage: 0x2005n,
  missing: 0x2006n,
  decal: 0x2007n,
  sign: 0x2008n,
  glassPlain: 0x2009n,
} as const;

export const TEX = {
  concreteAlbedo: 0x3001n,
  concreteNormal: 0x3002n,
  brickAlbedo: 0x3003n,
  brickMask: 0x3004n,
  crateAlbedo: 0x3005n,
  foliageMissing: 0x3006n,
  crateSpec: 0x3008n,
  oddSize: 0x3009n,
  decalAlbedo: 0x300an,
  signEmissive: 0x300bn,
  signDetail: 0x300cn,
} as const;

/** MaterialDef plus the optional fields unit 11 adds at merge (read defensively by materials.ts). */
export type SyntheticMaterialDef = MaterialDef & {
  emissive?: bigint;
  detail?: bigint;
  albedoFromEmissive?: boolean;
};

export const FORGES = {
  map: 'synthetic_map.forge',
  mesh: 'synthetic_bnk_mesh.forge',
  textures: 'synthetic_textures1.forge',
} as const;

// ── geometry ──

type Face = { n: [number, number, number]; u: [number, number, number]; v: [number, number, number] };
const FACES: Face[] = [
  { n: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
  { n: [-1, 0, 0], u: [0, -1, 0], v: [0, 0, 1] },
  { n: [0, 1, 0], u: [-1, 0, 0], v: [0, 0, 1] },
  { n: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
  { n: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
  { n: [0, 0, -1], u: [1, 0, 0], v: [0, -1, 0] },
];

interface BoxOpts {
  size: [number, number, number];
  normals?: boolean;
  colors?: boolean;
  /** UV scale; 1 keeps every value half-exact (0, 0.5, 1). */
  uvScale?: number;
  /** 'lods' = LOD0 all faces, LOD1 faces 0/2/4, LOD2 face 4; 'twoSlots' = sides slot 0 (2 islands), caps slot 1. */
  layout?: 'single' | 'lods' | 'twoSlots';
  /** Box centre in mesh space (default origin), like pre-fractured pieces placed by the entity matrix. */
  offset?: [number, number, number];
}

function boxMesh(uid: bigint, o: BoxOpts): DecodedMesh {
  const [hx, hy, hz] = o.size.map((s) => s / 2);
  const h = [hx, hy, hz];
  const off = o.offset ?? [0, 0, 0];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const tangents = new Float32Array(24 * 4);
  const uv0 = new Float32Array(24 * 2);
  const colors = new Uint8Array(24 * 4);
  const s = o.uvScale ?? 1;
  FACES.forEach((f, fi) => {
    const corners = [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ];
    corners.forEach(([su, sv], ci) => {
      const vi = fi * 4 + ci;
      for (let a = 0; a < 3; a++) {
        positions[vi * 3 + a] = (f.n[a] + f.u[a] * su + f.v[a] * sv) * h[a] + off[a];
        normals[vi * 3 + a] = f.n[a];
        tangents[vi * 4 + a] = f.u[a];
      }
      // GL-flipped data like decodeMesh: v' runs against f.v, so the bitangent cross(n, t)·w needs w = −1
      tangents[vi * 4 + 3] = -1;
      uv0[vi * 2] = ((su + 1) / 2) * s;
      uv0[vi * 2 + 1] = ((1 - sv) / 2) * s;
      colors.set([200 + fi * 5, 180, 160, 255], vi * 4);
    });
  });
  const faceIdx = (fi: number) => {
    const b = fi * 4;
    return [b, b + 1, b + 2, b, b + 2, b + 3];
  };
  let indices: number[] = [];
  const lods: DecodedMesh['lods'] = [];
  const layout = o.layout ?? 'single';
  if (layout === 'twoSlots') {
    indices = [0, 1, 2, 3, 4, 5].flatMap(faceIdx);
    lods.push({
      submeshes: [
        { start: 0, count: 12, slot: 0 }, // island A
        { start: 12, count: 12, slot: 0 }, // island B (same slot → merged by the packer)
        { start: 24, count: 12, slot: 1 },
      ],
    });
  } else {
    indices = [0, 1, 2, 3, 4, 5].flatMap(faceIdx);
    lods.push({ submeshes: [{ start: 0, count: 36, slot: 0 }] });
    if (layout === 'lods') {
      const l1 = [0, 2, 4].flatMap(faceIdx);
      const l2 = faceIdx(4);
      lods.push({ submeshes: [{ start: indices.length, count: l1.length, slot: 0 }] });
      indices = indices.concat(l1);
      lods.push({ submeshes: [{ start: indices.length, count: l2.length, slot: 0 }] });
      indices = indices.concat(l2);
    }
  }
  return {
    uid,
    vertexCount: 24,
    positions,
    normals: o.normals === false ? undefined : normals,
    tangents: o.normals === false ? undefined : tangents,
    uv0,
    colors: o.colors ? colors : undefined,
    indices: Uint32Array.from(indices),
    lods,
    bounds: { min: [off[0] - hx, off[1] - hy, off[2] - hz], max: [off[0] + hx, off[1] + hy, off[2] + hz] },
  };
}

function hillMesh(uid: bigint): DecodedMesh {
  // square pyramid 20 × 20 × 10 m; LOD0 6 tris, LOD1 4 tris (no base), LOD2 2 tris
  const positions = Float32Array.from([-10, -10, 0, 10, -10, 0, 10, 10, 0, -10, 10, 0, 0, 0, 10]);
  const sides = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4];
  const base = [0, 2, 1, 0, 3, 2];
  const indices = [...sides, ...base, ...sides, 0, 1, 4, 2, 3, 4];
  return {
    uid,
    vertexCount: 5,
    positions,
    indices: Uint32Array.from(indices),
    lods: [
      { submeshes: [{ start: 0, count: 18, slot: 0 }] },
      { submeshes: [{ start: 18, count: 12, slot: 0 }] },
      { submeshes: [{ start: 30, count: 6, slot: 0 }] },
    ],
    bounds: { min: [-10, -10, 0], max: [10, 10, 10] },
  };
}

function degenerateMesh(uid: bigint): DecodedMesh {
  const m = boxMesh(uid, { size: [1, 1, 1] });
  // 12 good triangles + 2 degenerates (64-tri padding style) + 1 out of range
  const extra = [0, 0, 1, 5, 5, 5, 0, 1, 999];
  const indices = Uint32Array.from([...m.indices, ...extra]);
  return { ...m, indices, lods: [{ submeshes: [{ start: 0, count: indices.length, slot: 0 }] }] };
}

// ── textures ──

function pattern(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function texture(
  uid: bigint,
  format: TextureData['format'],
  size: number,
  opts: { srgb?: boolean; tier?: number; levels?: number; breakMip?: number; height?: number } = {},
): TextureData {
  const mips: TextureData['mips'] = [];
  let w = size;
  let h = opts.height ?? size;
  let off = 0;
  const levels = opts.levels ?? 32;
  for (let i = 0; i < levels; i++) {
    const len = mipByteLength(format, w, h);
    mips.push({ byteOffset: off, byteLength: i === opts.breakMip ? len - 1 : len, width: w, height: h });
    off += len;
    if (w === 1 && h === 1) break;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
  const data = format === 'rgba8' ? rgbaChecker(mips) : pattern(off, Number(uid & 0xffffn));
  return {
    uid,
    tier: opts.tier ?? 1,
    format,
    width: size,
    height: opts.height ?? size,
    srgb: !!opts.srgb,
    data,
    mips,
  };
}

function rgbaChecker(mips: TextureData['mips']): Uint8Array {
  const total = mips.reduce((s, m) => s + m.byteLength, 0);
  const out = new Uint8Array(total);
  for (const m of mips) {
    for (let y = 0; y < m.height; y++)
      for (let x = 0; x < m.width; x++) {
        const o = m.byteOffset + (y * m.width + x) * 4;
        const on = ((x >> 3) + (y >> 3)) % 2 === 0;
        out.set(on ? [150, 70, 52, 255] : [190, 185, 175, 255], o);
      }
  }
  return out;
}

// ── placements ──

function trs(t: [number, number, number], s: [number, number, number] = [1, 1, 1], yaw = 0): Float32Array {
  const c = Math.cos(yaw);
  const n = Math.sin(yaw);
  return Float32Array.from([
    c * s[0],
    n * s[0],
    0,
    0,
    -n * s[1],
    c * s[1],
    0,
    0,
    0,
    0,
    s[2],
    0,
    t[0],
    t[1],
    t[2],
    1,
  ]);
}

export interface SyntheticCalls {
  placements: number;
  mesh: Map<bigint, number>;
  material: Map<bigint, number>;
  texture: Map<bigint, number>;
  tierCaps: number[];
}

export interface SyntheticSource extends MapSceneSource {
  calls: SyntheticCalls;
  /** Mutable forge stats (bump an mtime to invalidate the cache). */
  stats: Map<string, ForgeStat>;
  instances: PlacementInstance[];
}

export interface SyntheticOptions {
  /** No instances at all. */
  empty?: boolean;
  /** Delay every mesh decode by N ms (cancellation tests). */
  meshDelayMs?: number;
  /**
   * Phase-4 source (unit 34): a `breakables` table with pre-fractured pieces (`fragment` instances),
   * authored surfaces and impact profiles — soft wall, stud frame, floor, hatch, window, crates, a glass
   * bottle, a pieceless prop and one object whose mesh is missing. Without it the source is legacy (no
   * table; the builder derives objects from `breakableGroup`).
   */
  breakables?: boolean;
}

/** Breakable keys (`breakableGroup` / `breakables` index) of the `breakables: true` source. */
export const BREAKABLE = {
  softWall: 0,
  legacyA: 1,
  legacyB: 2,
  studs: 3,
  floor: 4,
  hatch: 5,
  window: 6,
  crateA: 7,
  crateB: 8,
  bottle: 9,
  pieceless: 10,
  missing: 11,
} as const;

/** A surface frame (u, v, n columns + origin, entity-local) as `world/breakables.ts` decodes it. */
function surfaceInfo(
  u: [number, number, number],
  v: [number, number, number],
  origin: [number, number, number],
  bounds2d: [number, number, number, number],
  vertices = 4,
): BreakableSurfaceInfo {
  const n: [number, number, number] = [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
  return {
    frame: [...u, 0, ...v, 0, ...n, 0, ...origin, 1],
    bounds2d,
    vertices,
    triangles: vertices - 2,
    halfThickness: 0.01,
    group: 0x7000n,
  };
}

export function createSyntheticSource(opts: SyntheticOptions = {}): SyntheticSource {
  const meshes = new Map<bigint, DecodedMesh>([
    [MESH.box, boxMesh(MESH.box, { size: [1, 1, 1], uvScale: 1 })],
    [MESH.crate, boxMesh(MESH.crate, { size: [0.8, 0.8, 0.8], layout: 'lods', colors: true })],
    [MESH.crateDup, boxMesh(MESH.crateDup, { size: [0.8, 0.8, 0.8], layout: 'lods', colors: true })],
    [MESH.wall2, boxMesh(MESH.wall2, { size: [4, 0.3, 3.2], layout: 'twoSlots', uvScale: 0.1 })],
    [MESH.hill, hillMesh(MESH.hill)],
    [MESH.degenerate, degenerateMesh(MESH.degenerate)],
    [MESH.noNormals, boxMesh(MESH.noNormals, { size: [1, 1, 1], normals: false })],
    [BMESH.drywall, boxMesh(BMESH.drywall, { size: [4, 0.02, 3] })],
    [BMESH.studFrame, boxMesh(BMESH.studFrame, { size: [2, 0.17, 3] })],
    [BMESH.stud, boxMesh(BMESH.stud, { size: [0.1, 0.17, 3] })],
    [BMESH.floorTop, boxMesh(BMESH.floorTop, { size: [6, 4, 0.02] })],
    [BMESH.hatchFrame, boxMesh(BMESH.hatchFrame, { size: [2.18, 2.18, 0.44] })],
    [BMESH.hatchBoardTop, boxMesh(BMESH.hatchBoardTop, { size: [1.97, 1.97, 0.02], offset: [0, 0, 0.2] })],
    [
      BMESH.hatchBoardBottom,
      boxMesh(BMESH.hatchBoardBottom, { size: [1.97, 1.97, 0.02], offset: [0, 0, -0.2] }),
    ],
    [BMESH.hatchBit, boxMesh(BMESH.hatchBit, { size: [0.3, 0.3, 0.1], offset: [0.9, 0.9, 0] })],
    [BMESH.pane, boxMesh(BMESH.pane, { size: [1.4, 0.02, 1.1] })],
    [BMESH.crateBit, boxMesh(BMESH.crateBit, { size: [0.4, 0.4, 0.4] })],
    [BMESH.bottle, boxMesh(BMESH.bottle, { size: [0.08, 0.08, 0.25] })],
    [BMESH.shard, boxMesh(BMESH.shard, { size: [0.04, 0.04, 0.1] })],
    [BMESH.smallBox, boxMesh(BMESH.smallBox, { size: [0.3, 0.3, 0.3] })],
  ]);
  const materials = new Map<bigint, SyntheticMaterialDef>([
    [
      MAT.concrete,
      {
        uid: MAT.concrete,
        albedo: TEX.concreteAlbedo,
        normal: TEX.concreteNormal,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
      },
    ],
    [
      MAT.brick,
      {
        uid: MAT.brick,
        albedo: TEX.brickAlbedo,
        mask: TEX.brickMask,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
      },
    ],
    [
      MAT.crate,
      {
        uid: MAT.crate,
        albedo: TEX.crateAlbedo,
        spec: TEX.crateSpec,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
      },
    ],
    [
      MAT.glass,
      { uid: MAT.glass, color: [0.6, 0.75, 0.85, 0.3], alphaMode: 'blend', doubleSided: true, hint: 'glass' },
    ],
    [
      MAT.foliage,
      {
        uid: MAT.foliage,
        albedo: TEX.foliageMissing,
        spec: TEX.oddSize,
        color: [0.3, 0.5, 0.2, 1],
        alphaMode: 'mask',
        alphaCutoff: 0.4,
        doubleSided: true,
        hint: 'foliage',
      },
    ],
    // decal: → single-sided, no depth write, polygon offset, blended
    [
      MAT.decal,
      {
        uid: MAT.decal,
        albedo: TEX.decalAlbedo,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        doubleSided: true,
        hint: 'decal',
      },
    ],
    // emissive-only sign: the emissive map doubles as albedo; detail map
    [
      MAT.sign,
      {
        uid: MAT.sign,
        emissive: TEX.signEmissive,
        detail: TEX.signDetail,
        albedoFromEmissive: true,
        color: [1, 1, 1, 1],
        alphaMode: 'opaque',
        hint: 'emissive',
      },
    ],
    // glass without its own opacity → blended at 0.35
    [MAT.glassPlain, { uid: MAT.glassPlain, color: [0.8, 0.9, 1, 1], alphaMode: 'opaque', hint: 'glass' }],
  ]);
  const textures = new Map<bigint, TextureData>([
    [TEX.concreteAlbedo, texture(TEX.concreteAlbedo, 'bc1', 256, { srgb: true })],
    [TEX.concreteNormal, texture(TEX.concreteNormal, 'bc5', 256)],
    [TEX.brickAlbedo, texture(TEX.brickAlbedo, 'rgba8', 64, { srgb: true })],
    [TEX.brickMask, texture(TEX.brickMask, 'bc4', 64)],
    // ignores the tier cap: always tier 4 at 2048 px → the builder trims it
    [TEX.crateAlbedo, texture(TEX.crateAlbedo, 'bc7', 2048, { srgb: true, tier: 4 })],
    [TEX.crateSpec, texture(TEX.crateSpec, 'bc3', 128, { breakMip: 2 })],
    [TEX.oddSize, texture(TEX.oddSize, 'bc1', 6)],
    [TEX.decalAlbedo, texture(TEX.decalAlbedo, 'bc3', 64, { srgb: true })],
    [TEX.signEmissive, texture(TEX.signEmissive, 'bc1', 64, { srgb: true })],
    [TEX.signDetail, texture(TEX.signDetail, 'bc4', 64)],
  ]);

  const I: PlacementInstance[] = [];
  let entity = 5_000_000n;
  const add = (
    meshUid: bigint,
    matrix: Float32Array,
    materialUids: bigint[],
    kind: PlacementInstance['kind'] = 'static',
    breakableGroup?: number,
  ): number => {
    I.push({ entityUid: entity++, matrix, meshUid, materialUids, kind, breakableGroup });
    return I.length - 1;
  };
  const B: BreakableInfo[] = [];
  if (!opts.empty) {
    // slabs (merged, concrete)
    for (const z of [-0.15, 3.35, 6.85]) add(MESH.box, trs([0, 0, z], [24, 16, 0.3]), [MAT.concrete]);
    // outer walls, two storeys (merged per cell, brick)
    for (const z of [1.6, 5.1]) {
      add(MESH.box, trs([0, 7.85, z], [24, 0.3, 3.2]), [MAT.brick]);
      add(MESH.box, trs([0, -7.85, z], [24, 0.3, 3.2]), [MAT.brick]);
      add(MESH.box, trs([11.85, 0, z], [0.3, 15.4, 3.2]), [MAT.brick]);
      add(MESH.box, trs([-11.85, 0, z], [0.3, 15.4, 3.2]), [MAT.brick]);
    }
    // two-slot interior wall (split into a brick and a concrete chunk)
    add(MESH.wall2, trs([5, 3, 1.6]), [MAT.brick, MAT.concrete]);
    // breakable walls: group 1 (two pieces), group 2 (one piece)
    const legacyA = [
      add(MESH.box, trs([-6, -4, 1.6], [0.3, 6, 3.2]), [MAT.brick], 'breakable', 1),
      add(MESH.box, trs([-6, 4, 1.6], [0.3, 6, 3.2]), [MAT.brick], 'breakable', 1),
    ];
    const legacyB = add(MESH.box, trs([6, -4, 1.6], [0.3, 6, 3.2]), [MAT.brick], 'breakable', 2);
    if (opts.breakables) {
      const piece = (i: number) => Object.assign(I[i], { fragment: true });
      /** One entity: intact visuals + pieces under the entity matrix (unscaled, like the game). */
      const object = (
        key: number,
        at: [number, number, number],
        intact: [bigint, bigint[]][],
        pieces: [bigint, bigint[]][],
        extra: Partial<BreakableInfo> = {},
        yaw = 0,
      ) => {
        const m = trs(at, [1, 1, 1], yaw);
        const uid = entity;
        const idx = intact.map(([mesh, mats]) => add(mesh, m, mats, 'breakable', key));
        const frag = pieces.map(([mesh, mats]) => piece(add(mesh, m, mats, 'breakable', key)));
        for (const i of idx) I[i].entityUid = uid;
        for (const p of frag) p.entityUid = uid;
        B[key] = {
          entityUid: uid,
          groupUids: [0x7000n + BigInt(key)],
          intact: idx,
          fragments: frag.map((p) => I.indexOf(p)),
          ...extra,
        };
      };
      // soft wall face: a 4 × 3 m drywall sheet cut at runtime (no pieces)
      object(BREAKABLE.softWall, [2, -2, 1.5], [[BMESH.drywall, [MAT.brick]]], [], {
        surfaces: [surfaceInfo([1, 0, 0], [0, 0, 1], [0, 0, 0], [-2, -1.5, 2, 1.5])],
        surfaceTypes: [SURFACE_TYPE.drywall],
      });
      // the legacy breakable walls, now with a table entry (pieceless; surface from the visual); every
      // visual of an object belongs to its one entity
      I[legacyA[1]].entityUid = I[legacyA[0]].entityUid;
      B[BREAKABLE.legacyA] = {
        entityUid: I[legacyA[0]].entityUid,
        groupUids: [0x7101n],
        intact: legacyA,
        fragments: [],
      };
      B[BREAKABLE.legacyB] = {
        entityUid: I[legacyB].entityUid,
        groupUids: [0x7102n],
        intact: [legacyB],
        fragments: [],
      };
      // stud frame behind the drywall: three pre-fractured studs
      object(
        BREAKABLE.studs,
        [2, -2.2, 1.5],
        [[BMESH.studFrame, [MAT.crate]]],
        [0, 1, 2].map(() => [BMESH.stud, [MAT.crate]] as [bigint, bigint[]]),
        { surfaceTypes: [SURFACE_TYPE.wood] },
      );
      // floor top on the 2F slab: shaped outline (8 vertices)
      object(BREAKABLE.floor, [-4, -3, 3.51], [[BMESH.floorTop, [MAT.concrete]]], [], {
        surfaces: [surfaceInfo([1, 0, 0], [0, 1, 0], [0, 0, 0], [-3, -2, 3, 2], 8)],
      });
      // hatch: frame + two 1.97 m boards (pieces, authored surfaces) + one bit
      object(
        BREAKABLE.hatch,
        [4, 3, 3.35],
        [[BMESH.hatchFrame, [MAT.crate]]],
        [
          [BMESH.hatchBoardTop, [MAT.crate]],
          [BMESH.hatchBoardBottom, [MAT.crate]],
          [BMESH.hatchBit, [MAT.crate]],
        ],
        {
          surfaces: [
            surfaceInfo([1, 0, 0], [0, 1, 0], [0, 0, 0.2], [-0.985, -0.985, 0.985, 0.985]),
            surfaceInfo([1, 0, 0], [0, -1, 0], [0, 0, -0.2], [-0.985, -0.985, 0.985, 0.985]),
          ],
          surfaceTypes: [SURFACE_TYPE.wood],
        },
      );
      // window: glass pane (yawed 90°) with its pane as the only piece
      object(
        BREAKABLE.window,
        [-11.5, 3, 1.5],
        [[BMESH.pane, [MAT.glass]]],
        [[BMESH.pane, [MAT.glass]]],
        {
          surfaces: [surfaceInfo([1, 0, 0], [0, 0, 1], [0, 0, 0], [-0.7, -0.55, 0.7, 0.55])],
          surfaceTypes: [SURFACE_TYPE.glass],
        },
        Math.PI / 2,
      );
      // two crates sharing piece meshes (one fragment group spans both objects)
      for (const [key, x] of [
        [BREAKABLE.crateA, -9],
        [BREAKABLE.crateB, -7],
      ] as const)
        object(
          key,
          [x, 5, 0.4],
          [[MESH.crate, [MAT.crate]]],
          [0, 1, 2, 3].map(() => [BMESH.crateBit, [MAT.crate]] as [bigint, bigint[]]),
          { surfaceTypes: [SURFACE_TYPE.wood] },
        );
      // glass bottle with two shards
      object(
        BREAKABLE.bottle,
        [-9, 6.5, 0.2],
        [[BMESH.bottle, [MAT.glass]]],
        [
          [BMESH.shard, [MAT.glass]],
          [BMESH.shard, [MAT.glass]],
        ],
      );
      // small pieceless prop
      object(BREAKABLE.pieceless, [-7, 6.5, 0.15], [[BMESH.smallBox, [MAT.crate]]], []);
      // breakable whose only visual cannot be decoded → dropped from the table
      object(BREAKABLE.missing, [-5, 6.5, 0.15], [[MESH.missing, [MAT.crate]]], []);
    }
    // crates: 8 × 5 grid on 1F
    for (let i = 0; i < 8; i++)
      for (let j = 0; j < 5; j++)
        add(MESH.crate, trs([-10 + i * 2.5, -6 + j * 3, 0.4], [1, 1, 1], i * 0.3), [MAT.crate], 'prop');
    // same content under another uid on 2F
    for (let i = 0; i < 6; i++) add(MESH.crateDup, trs([-10 + i * 4, 2, 3.9]), [MAT.crate], 'prop');
    // mirrored crates
    for (let j = 0; j < 4; j++) add(MESH.crate, trs([9.5, -6 + j * 3, 3.9], [-1, 1, 1]), [MAT.crate], 'prop');
    // 100 thin pillars: too many to merge → instanced static group
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < 10; j++)
        add(MESH.box, trs([0.6 + i * 0.7, 0.6 + j * 0.7, 0.5], [0.1, 0.1, 1]), [MAT.concrete]);
    // glass pane
    add(MESH.box, trs([-2, 7.65, 5], [2, 0.05, 1.4]), [MAT.glass]);
    // foliage bush (prop, unresolved albedo, dropped spec)
    add(MESH.box, trs([-20, 0, 0.5]), [MAT.foliage], 'prop');
    // decal on the north wall, emissive sign, plain glass pane (props: stay instanced)
    add(MESH.box, trs([4, 7.68, 1.8], [1.2, 0.01, 0.8]), [MAT.decal], 'prop');
    add(MESH.box, trs([-8, 7.6, 2.6], [1.6, 0.05, 0.5]), [MAT.sign], 'prop');
    add(MESH.box, trs([2, -7.65, 5], [2, 0.05, 1.4]), [MAT.glassPlain], 'prop');
    // unresolved material and missing material slot → shared fallback
    add(MESH.crate, trs([0, -20, 0.4]), [MAT.missing], 'prop');
    add(MESH.crate, trs([2, -20, 0.4]), [], 'prop');
    // degenerate + no-normals meshes, merged with concrete
    add(MESH.degenerate, trs([-8, -4, 0.5]), [MAT.concrete]);
    add(MESH.noNormals, trs([2, 2, 0.5]), [MAT.concrete]);
    // hills: 300 m (backdrop, reduced LOD), 2 km (culled); a static hill 150 m out (→ backdrop)
    add(MESH.hill, trs([300, 0, 0]), [MAT.concrete], 'backdrop');
    add(MESH.hill, trs([2000, 0, 0]), [MAT.concrete], 'backdrop');
    add(MESH.hill, trs([0, 150, 0]), [MAT.concrete], 'static');
    // broken input
    add(MESH.missing, trs([1, 1, 0]), [MAT.concrete]);
    add(MESH.missing, trs([2, 1, 0]), [MAT.concrete]);
    const nan = trs([3, 1, 0]);
    nan[13] = Number.NaN;
    add(MESH.box, nan, [MAT.concrete]);
  }

  const calls: SyntheticCalls = {
    placements: 0,
    mesh: new Map(),
    material: new Map(),
    texture: new Map(),
    tierCaps: [],
  };
  const bump = (m: Map<bigint, number>, k: bigint) => m.set(k, (m.get(k) ?? 0) + 1);
  const stats = new Map<string, ForgeStat>([
    [FORGES.map, { size: 1000, mtimeMs: 1_700_000_000_000 }],
    [FORGES.mesh, { size: 2000, mtimeMs: 1_700_000_000_000 }],
    [FORGES.textures, { size: 3000, mtimeMs: 1_700_000_000_000 }],
  ]);
  const forgeOfUid = (uid: bigint): string | undefined => {
    if (([...Object.values(MESH), ...Object.values(BMESH)] as bigint[]).includes(uid)) return FORGES.mesh;
    if ((Object.values(MAT) as bigint[]).includes(uid)) return FORGES.map;
    if ((Object.values(TEX) as bigint[]).includes(uid)) return FORGES.textures;
    return undefined;
  };
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  return {
    calls,
    stats,
    instances: I,
    gameBuild: 'synthetic',
    async placements(worldId: string): Promise<MapPlacements> {
      calls.placements++;
      return {
        worldId,
        worldUid: BigInt(worldId),
        packageName: 'SYNTHETIC_HOUSE',
        forges: [FORGES.map],
        instances: I,
        bounds: { min: [-12, -8, -0.3], max: [12, 8, 7] },
        stats: {
          entities: I.length,
          placed: I.length,
          unresolved: 0,
          breakableGroups: opts.breakables ? B.length : 2,
        },
        ...(opts.breakables ? { breakables: B } : {}),
      };
    },
    async mesh(uid) {
      bump(calls.mesh, uid);
      if (opts.meshDelayMs) await delay(opts.meshDelayMs);
      return meshes.get(uid);
    },
    async material(uid) {
      bump(calls.material, uid);
      return materials.get(uid);
    },
    async texture(uid, tierCap) {
      bump(calls.texture, uid);
      calls.tierCaps.push(tierCap);
      return textures.get(uid);
    },
    forgeOf: forgeOfUid,
    forgeStat: (name) => stats.get(name),
    forgeNames: () => [...stats.keys()],
  };
}
