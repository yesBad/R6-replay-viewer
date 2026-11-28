import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MaterialDef, TextureData } from '../contracts';
import '../material';
import { KIND_TEXTURE_SPEC } from '../material/layout';
import { effectLuts, effectTextureRefs, type FxSubFile, KIND_EFFECT, sampleLut } from './effect';
import {
  KIND_EFFECT_SET,
  KIND_ENTITY,
  KIND_MATERIAL,
  KIND_MESH_BINDING,
  KIND_RESPONSE_TABLE,
  KIND_SURFACE_RESPONSE,
} from './effectSet';
import {
  effectSetPayload,
  lightEntityPayload,
  refsPayload,
  responsePayload,
  responseTablePayload,
} from './fixture';
import {
  buildFxLibrary,
  FX_ATLAS_CELL,
  FX_ATLAS_GRID,
  FX_ATLAS_RESERVED,
  type FxBuildSource,
  playOrder,
  readFxLibrary,
  writeFxLibraryDir,
} from './library';
import { coverageSource, cutFrame, detectGrid, type Rgba, subsample } from './sheet';
import { FX_IMPACT_EFFECTS, type FxSpriteSpec } from './sprites';

/** A sheet of cols × rows frames; frame k is a disk whose colour encodes k (R = 10 + 10k). */
function sheet(
  cols: number,
  rows: number,
  fw = 64,
  fh = 64,
  opts: { opaque?: boolean; fill?: number } = {},
): Rgba {
  const width = cols * fw;
  const height = rows * fh;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const c = Math.floor(x / fw);
      const r = Math.floor(y / fh);
      const k = r * cols + c;
      const u = ((x % fw) + 0.5) / fw - 0.5;
      const v = ((y % fh) + 0.5) / fh - 0.5;
      const inside = Math.hypot(u, v) < (opts.fill ?? 0.38);
      const o = (y * width + x) * 4;
      if (opts.opaque) {
        const b = inside ? 60 + 40 * k : 0;
        rgba.set([b, b, b, 255], o);
      } else rgba.set(inside ? [10 + 10 * k, 100, 200, 255] : [0, 0, 0, 0], o);
    }
  return { rgba, width, height };
}

function tex(uid: bigint, img: Rgba): TextureData {
  return {
    uid,
    tier: 2,
    format: 'rgba8',
    width: img.width,
    height: img.height,
    srgb: true,
    data: img.rgba,
    mips: [{ byteOffset: 0, byteLength: img.rgba.length, width: img.width, height: img.height }],
  };
}

function specPayload(role: number, map: bigint): Uint8Array {
  const p = new Uint8Array(24);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_TEXTURE_SPEC, true);
  dv.setUint32(4, role, true);
  dv.setBigUint64(11, map, true);
  return p;
}

/** An effect payload referencing `specs` (u64 each, at 16 + 12i) plus one colour table. */
function effectPayload(specs: bigint[], lut?: [number, number, number, number][]): Uint8Array {
  const lutBytes = lut ? 8 + lut.length * 16 : 0;
  const p = new Uint8Array(16 + specs.length * 12 + 8 + lutBytes);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_EFFECT, true);
  for (const [i, s] of specs.entries()) dv.setBigUint64(16 + i * 12, s, true);
  if (lut) {
    const o = 16 + specs.length * 12 + 8;
    p[o] = 4;
    p[o + 1] = 4;
    dv.setUint16(o + 2, lut.length, true);
    dv.setUint32(o + 4, lut.length * 4, true);
    lut.forEach((e, i) => {
      for (let k = 0; k < 4; k++) dv.setFloat32(o + 8 + i * 16 + k * 4, e[k], true);
    });
  }
  return p;
}

function source(
  records: Map<bigint, FxSubFile>,
  textures: Map<bigint, TextureData>,
  responses?: [bigint, Uint8Array][],
): FxBuildSource {
  return {
    has: (u) => records.has(u),
    read: (u, kind) => {
      const r = records.get(u);
      return r && (kind === undefined || r.kind === kind) ? r : undefined;
    },
    texture: async (u) => textures.get(u),
    ...(responses ? { responses: () => responses } : {}),
  };
}

describe('sprite sheets', () => {
  it('detects the frame grid, including non-power-of-two grids', () => {
    expect(detectGrid(sheet(4, 2))).toMatchObject({ cols: 4, rows: 2 });
    expect(detectGrid(sheet(8, 4, 32, 32))).toMatchObject({ cols: 8, rows: 4 });
    expect(detectGrid(sheet(3, 6, 64, 32))).toMatchObject({ cols: 3, rows: 6 });
    expect(detectGrid(sheet(1, 1, 128, 128))).toMatchObject({ cols: 1, rows: 1 });
    // opaque sheet on black (BC1 additive): brightness is the coverage
    const opaque = sheet(2, 2, 64, 64, { opaque: true });
    expect(coverageSource(opaque)).toBe('luma');
    expect(detectGrid(opaque)).toMatchObject({ cols: 2, rows: 2 });
  });

  it('accepts dense frames that touch their borders a little (valley test)', () => {
    // disks reaching 0.49 of the frame: the border lines are faint but not empty
    expect(detectGrid(sheet(4, 4, 64, 64, { fill: 0.505 }))).toMatchObject({ cols: 4, rows: 4 });
  });

  it('plays frames from the bottom row up, left to right', () => {
    expect(playOrder(3, 2)).toEqual([3, 4, 5, 0, 1, 2]);
    expect(subsample([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
  });

  it('cuts a frame bottom-up into a padded cell; grey / white / rotate', () => {
    const img = sheet(2, 1, 64, 64);
    const cell = cutFrame(img, 2, 1, 1, 0, 32, 2, { src: 'alpha', rgb: 'color', gain: 1 });
    const at = (x: number, y: number) => [...cell.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 4)];
    expect(at(16, 16)).toEqual([20, 100, 200, 255]); // frame 1 colour
    expect(at(0, 0)[3]).toBe(0); // padding
    const grey = cutFrame(img, 2, 1, 0, 0, 32, 2, { src: 'alpha', rgb: 'grey', gain: 1 });
    const g = grey.subarray((16 * 32 + 16) * 4);
    expect(g[0]).toBe(g[1]);
    expect(g[1]).toBe(g[2]);
    const white = cutFrame(img, 2, 1, 0, 0, 32, 2, { src: 'alpha', rgb: 'white', gain: 1 });
    expect(white[(16 * 32 + 16) * 4]).toBe(255);
    // a horizontal bar becomes vertical when rotated
    const bar: Rgba = { rgba: new Uint8Array(64 * 16 * 4), width: 64, height: 16 };
    for (let x = 0; x < 64; x++)
      for (let y = 6; y < 10; y++) bar.rgba.set([255, 255, 255, 255], (y * 64 + x) * 4);
    const rot = cutFrame(bar, 1, 1, 0, 0, 32, 2, { src: 'alpha', rgb: 'white', gain: 1, rotate: true });
    const a = (x: number, y: number) => rot[(y * 32 + x) * 4 + 3];
    expect(a(16, 4)).toBeGreaterThan(0); // along the vertical axis
    expect(a(16, 27)).toBeGreaterThan(0);
    expect(a(4, 16)).toBe(0);
  });
});

describe('particle effects', () => {
  it('finds TextureMapSpec references including uids below 2^32', () => {
    const small = 0x12345678n; // high dword 0: ForgeReader.scanRefs skips these
    const big = 0x05_00000010n;
    const records = new Map<bigint, FxSubFile>([
      [small, { kind: KIND_TEXTURE_SPEC, payload: specPayload(3, 777n) }],
      [big, { kind: KIND_TEXTURE_SPEC, payload: specPayload(0, 888n) }],
      [0x0a_0000_0001n, { kind: 0x12345, payload: new Uint8Array(8) }], // not a spec
    ]);
    const payload = effectPayload([small, big, 0x0a_0000_0001n]);
    const refs = effectTextureRefs(source(records, new Map()), payload, 1n);
    expect(refs.map((r) => [r.spec, r.role, r.map])).toEqual([
      [small, 3, 777n],
      [big, 0, 888n],
    ]);
  });

  it('reads colour-over-life tables ([A, R, G, B] × n)', () => {
    const lut: [number, number, number, number][] = [
      [1, 1, 0.5, 0.25],
      [0.5, 0.5, 0.25, 0],
      [0, 0, 0, 0],
    ];
    const ls = effectLuts(effectPayload([], lut));
    expect(ls).toHaveLength(1);
    expect(ls[0].n).toBe(3);
    expect(sampleLut(ls[0], 2)).toEqual([lut[0], lut[2]]);
  });
});

describe('fx library build', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const SPEC_A = 0x2000_0001n;
  const MAP_A = 0x77_0000_0001n;
  const MAP_B = 0x77_0000_0002n;
  const EFFECT = 0x99_0000_0001n;
  const table: FxSpriteSpec[] = [
    { key: 'smoke', map: MAP_A, effect: EFFECT, mode: 'flipbook', rgb: 'color', note: '' },
    { key: 'debris', map: MAP_B, effect: EFFECT, mode: 'variants', rgb: 'white', note: '' },
    { key: 'ring', map: 0x77_0000_0099n, effect: EFFECT, mode: 'variants', rgb: 'white', note: '' },
  ];
  const fixture = () => {
    const records = new Map<bigint, FxSubFile>([
      [EFFECT, { kind: KIND_EFFECT, payload: effectPayload([SPEC_A]) }],
      [SPEC_A, { kind: KIND_TEXTURE_SPEC, payload: specPayload(3, MAP_A) }],
    ]);
    // A: 2 × 2 flipbook; B: 3 variants in a 2 × 2 sheet (one empty cell)
    const b = sheet(2, 2);
    for (let y = 0; y < 64; y++) b.rgba.fill(0, (y * 128 + 64) * 4, (y * 128 + 128) * 4); // frame 1 empty
    const textures = new Map([
      [MAP_A, tex(MAP_A, sheet(2, 2))],
      [MAP_B, tex(MAP_B, b)],
    ]);
    return source(records, textures);
  };

  it('packs frames after the reserved cells, in play order, and records provenance', async () => {
    const { lib, atlas } = await buildFxLibrary(fixture(), { table, fingerprint: 'fp' });
    expect(lib.format).toBe('r6-fx');
    expect(lib.fingerprint).toBe('fp');
    expect(lib.stats.missing).toEqual(['ring']);
    expect(lib.stats.unverified).toEqual(['debris']); // the effect references only MAP_A
    const smoke = lib.sprites.find((s) => s.key === 'smoke');
    expect(smoke).toMatchObject({ cell: FX_ATLAS_RESERVED, count: 4, grid: [2, 2], verified: true });
    const debris = lib.sprites.find((s) => s.key === 'debris');
    expect(debris).toMatchObject({ cell: FX_ATLAS_RESERVED + 4, count: 3, verified: false });
    // first smoke cell = the sheet's bottom-left frame (k = 2: R = 30); cells are bottom-up in the atlas
    const W = FX_ATLAS_GRID * FX_ATLAS_CELL;
    const centre = (k: number) => {
      const x = (k % FX_ATLAS_GRID) * FX_ATLAS_CELL + 64;
      const y = Math.floor(k / FX_ATLAS_GRID) * FX_ATLAS_CELL + 64;
      return [...atlas.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
    };
    expect(centre(16)).toEqual([30, 100, 200, 255]);
    expect(centre(17)).toEqual([40, 100, 200, 255]);
    expect(centre(18)).toEqual([10, 100, 200, 255]);
    expect(centre(20)).toEqual([255, 255, 255, 255]); // white variant
    expect(centre(0)[3]).toBe(0); // reserved cells stay empty
    expect(lib.effects[0].textures).toEqual([{ map: MAP_A.toString(), role: 3, at: 16 }]);
  });

  it('grows the atlas by rows so no sheet is dropped, and keeps only the rows in use (unit 52)', async () => {
    // 31 flipbooks of 8 frames: 248 cells, more than a square atlas holds after its 16 reserved cells
    const records = new Map<bigint, FxSubFile>([[EFFECT, { kind: KIND_EFFECT, payload: effectPayload([]) }]]);
    const textures = new Map<bigint, TextureData>();
    const many: FxSpriteSpec[] = [];
    for (let i = 0; i < 31; i++) {
      const map = 0x78_0000_0000n + BigInt(i);
      textures.set(map, tex(map, sheet(4, 2)));
      many.push({
        key: `fx.s${i}`,
        map,
        effect: EFFECT,
        mode: 'flipbook',
        rgb: 'color',
        grid: [4, 2],
        note: '',
      });
    }
    const square = await buildFxLibrary(source(records, textures), { table: many, maxRows: FX_ATLAS_GRID });
    expect(square.lib.stats.missing).toEqual(['fx.s30']);
    expect(square.lib.atlas.rows).toBe(FX_ATLAS_GRID);
    const { lib, atlas } = await buildFxLibrary(source(records, textures), { table: many });
    expect(lib.stats.missing).toEqual([]);
    expect(lib.stats.cells).toBe(248);
    // 264 cells in use = 17 rows → 20 (a multiple of 4)
    expect(lib.atlas.rows).toBe(20);
    expect(lib.atlas.height).toBe(20 * FX_ATLAS_CELL);
    expect(atlas.length).toBe(lib.atlas.width * lib.atlas.height * 4);
    expect(lib.sprites.at(-1)).toMatchObject({ key: 'fx.s30', cell: FX_ATLAS_RESERVED + 240, count: 8 });
  });

  it('cuts a sheet from its crop of the texture (unit 52)', async () => {
    const MAP = 0x78_0000_0100n;
    const records = new Map<bigint, FxSubFile>([[EFFECT, { kind: KIND_EFFECT, payload: effectPayload([]) }]]);
    const textures = new Map([[MAP, tex(MAP, sheet(2, 1))]]);
    const crop: FxSpriteSpec = {
      key: 'fx.muzzleStar',
      map: MAP,
      effect: EFFECT,
      mode: 'variants',
      rgb: 'color',
      grid: [1, 1],
      crop: [0.5, 0, 1, 1],
      note: '',
    };
    const { lib, atlas } = await buildFxLibrary(source(records, textures), { table: [crop] });
    expect(lib.sprites[0]).toMatchObject({ key: 'fx.muzzleStar', count: 1, grid: [1, 1] });
    const W = lib.atlas.width;
    const k = FX_ATLAS_RESERVED;
    const x = (k % FX_ATLAS_GRID) * FX_ATLAS_CELL + 64;
    const y = Math.floor(k / FX_ATLAS_GRID) * FX_ATLAS_CELL + 64;
    // the right half of the sheet: frame 1 (R = 20)
    expect([...atlas.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)]).toEqual([20, 100, 200, 255]);
  });

  it('records the effect-set lights and the surface families, and verifies mesh sheets (unit 52)', async () => {
    const SET = 0x50_0000_0001n;
    const LIGHT = 0x3a_0000_0001n;
    const RESP = 0x2f_0000_0001n;
    const TABLE = 0x37_0000_0001n;
    const FX_SET = 0x50_0000_0010n;
    const FX_ENT = 0x3a_0000_0010n;
    const MSET = 0x50_0000_0020n;
    const BINDING = 0x7d_0000_0001n;
    const MAT = 0x50_5a00_0001n;
    const SPEC_M = 0x2000_0002n;
    const WOOD = FX_IMPACT_EFFECTS.wood;
    const records = new Map<bigint, FxSubFile>([
      [EFFECT, { kind: KIND_EFFECT, payload: effectPayload([]) }],
      [
        SET,
        {
          kind: KIND_EFFECT_SET,
          payload: effectSetPayload({ params: [{ name: 'Light Radius', value: [5] }], refs: [LIGHT] }),
        },
      ],
      [
        LIGHT,
        { kind: KIND_ENTITY, payload: lightEntityPayload({ color: [1, 0.5, 0.25], lumens: 100, range: 8 }) },
      ],
      [TABLE, { kind: KIND_RESPONSE_TABLE, payload: responseTablePayload(FX_SET) }],
      [FX_SET, { kind: KIND_EFFECT_SET, payload: refsPayload(KIND_EFFECT_SET, [FX_ENT]) }],
      [FX_ENT, { kind: KIND_ENTITY, payload: refsPayload(KIND_ENTITY, [WOOD]) }],
      [WOOD, { kind: KIND_EFFECT, payload: effectPayload([]) }],
      [MSET, { kind: KIND_EFFECT_SET, payload: refsPayload(KIND_EFFECT_SET, [BINDING]) }],
      [BINDING, { kind: KIND_MESH_BINDING, payload: refsPayload(KIND_MESH_BINDING, [MAT]) }],
      [MAT, { kind: KIND_MATERIAL, payload: refsPayload(KIND_MATERIAL, [SPEC_M]) }],
      [SPEC_M, { kind: KIND_TEXTURE_SPEC, payload: specPayload(0, MAP_B) }],
    ]);
    const textures = new Map([[MAP_B, tex(MAP_B, sheet(2, 2))]]);
    const responses: [bigint, Uint8Array][] = [
      [RESP, responsePayload(TABLE)],
      [0x2f_0000_0002n, responsePayload(0x37_0000_0099n)], // unresolved: left out
    ];
    const mesh: FxSpriteSpec = {
      key: 'fx.muzzleSide',
      map: MAP_B,
      effect: EFFECT,
      set: MSET,
      mode: 'variants',
      rgb: 'color',
      grid: [2, 2],
      note: '',
    };
    const opts = { table: [mesh], sets: { frag: SET, smoke: 0x50_0000_0099n } };
    const { lib } = await buildFxLibrary(source(records, textures, responses), opts);
    expect(lib.stats.unverified).toEqual([]); // the set's mesh material maps the sheet
    expect(lib.lights?.map((l) => [l.role, l.radius, l.color])).toEqual([['frag', 5, [1, 0.5, 0.25]]]);
    expect(lib.surfaces).toEqual({ [RESP.toString()]: 'wood' });
    expect(KIND_SURFACE_RESPONSE).toBe(0x2fde1a62);
    const off = await buildFxLibrary(source(records, textures, responses), { ...opts, responses: false });
    expect(off.lib.surfaces).toEqual({});
  });

  it('records the emissive material of a set mesh, read with the material parser (unit 52)', async () => {
    const MSET = 0x50_0000_0020n;
    const BINDING = 0x7d_0000_0001n;
    const MAT = 0x50_5a00_0001n;
    const records = new Map<bigint, FxSubFile>([
      [EFFECT, { kind: KIND_EFFECT, payload: effectPayload([]) }],
      [MSET, { kind: KIND_EFFECT_SET, payload: refsPayload(KIND_EFFECT_SET, [BINDING]) }],
      [BINDING, { kind: KIND_MESH_BINDING, payload: refsPayload(KIND_MESH_BINDING, [MAT]) }],
      [MAT, { kind: KIND_MATERIAL, payload: refsPayload(KIND_MATERIAL, []) }],
    ]);
    const def: MaterialDef = {
      uid: MAT,
      color: [1, 1, 1, 15 / 255],
      alphaMode: 'opaque',
      emissive: MAP_B,
      emissiveColor: [0.98, 0.8745, 0.4902],
      emissiveStrength: 0.9229,
    };
    const src = { ...source(records, new Map()), material: (u: bigint) => (u === MAT ? def : undefined) };
    const opts = { table: [], sets: { muzzle: MSET } };
    const { lib } = await buildFxLibrary(src, opts);
    expect(lib.meshes).toEqual([
      {
        role: 'muzzle',
        set: MSET.toString(),
        material: MAT.toString(),
        map: MAP_B.toString(),
        emissiveColor: [0.98, 0.8745, 0.4902],
        color: [0.9551, 0.7379, 0.2051],
        emissiveStrength: 0.9229,
        intensity: 16, // 0.9229 / (24 / 1024) = 39.4, capped as map materials are
        opacity: 0.0588,
      },
    ]);
    // no material parser, or a material without emission: nothing recorded
    expect((await buildFxLibrary(source(records, new Map()), opts)).lib.meshes).toEqual([]);
    const plain = { ...src, material: () => ({ ...def, emissiveColor: undefined }) };
    expect((await buildFxLibrary(plain, opts)).lib.meshes).toEqual([]);
  });

  it('writes fx/ atomically with the manifest and the atlas', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-fx-lib-'));
    dirs.push(dir);
    const lib = await writeFxLibraryDir(fixture(), dir, { table });
    expect(readFxLibrary(dir)?.sprites.length).toBe(lib.sprites.length);
    expect(fs.statSync(path.join(dir, 'fx', 'atlas.bin')).size).toBe(lib.atlas.width * lib.atlas.height * 4);
    // a rebuild replaces the directory (no temp dirs left behind)
    await writeFxLibraryDir(fixture(), dir, { table });
    expect(fs.readdirSync(dir)).toEqual(['fx']);
  });
});
