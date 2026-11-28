/**
 * TEST-ONLY synthetic breakables for frame-rate tests (unit 35). Never used for a real map or round.
 *
 * `addStressBreakables(scene)` turns a synthetic stress scene (engine/testing/stressScene.ts) into a
 * phase-4 scene: up to `objects` breakable instances get a `MapSceneManifest.breakables` entry (thin
 * slabs become procedural walls/floors, the rest props), and every prop gets `pieces` pre-fractured
 * box pieces (a grid split of its bounds, one fragment placement per material). Defaults match the
 * destruction budget: ~2.5k breakables, ~25k pieces.
 *
 * `stressEvents(index, t)` makes the matching synthetic destruction events (test hook
 * `destruction.stress`): breaks every `breakEvery`-th prop at `t` (pieces fly) and cuts holes in every
 * `holeEvery`-th procedural surface. They exist only to load the renderer; they are not replay data.
 */
import type {
  Box3,
  DestructionEvent,
  MapBreakable,
  MapPlacementGroup,
  MapSceneManifest,
  Vec3,
} from '@r6/shared';
import type { BreakableObjectInfo } from '../../engine/map/batchingBreakables';

export interface StressBreakableOptions {
  /** Breakable objects to create (default 2500). */
  objects?: number;
  /** Pieces per non-procedural object (default 11). */
  pieces?: number;
}

interface Scene {
  manifest: MapSceneManifest;
  files: Record<string, Uint8Array>;
}

/** 24-vertex unit cube (−0.5…0.5), flat normals, f32 positions / uvs, snorm8 normals, u16 indices. */
function cubeGeometry(): { pos: Float32Array; nrm: Int8Array; uv: Float32Array; idx: Uint16Array } {
  const faces: [Vec3, Vec3, Vec3][] = [
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    [
      [-1, 0, 0],
      [0, -1, 0],
      [0, 0, 1],
    ],
    [
      [0, 1, 0],
      [-1, 0, 0],
      [0, 0, 1],
    ],
    [
      [0, -1, 0],
      [1, 0, 0],
      [0, 0, 1],
    ],
    [
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [
      [0, 0, -1],
      [-1, 0, 0],
      [0, 1, 0],
    ],
  ];
  const pos = new Float32Array(24 * 3);
  const nrm = new Int8Array(24 * 4);
  const uv = new Float32Array(24 * 2);
  const idx = new Uint16Array(36);
  faces.forEach(([n, u, v], f) => {
    for (let k = 0; k < 4; k++) {
      const su = k === 1 || k === 2 ? 0.5 : -0.5;
      const sv = k >= 2 ? 0.5 : -0.5;
      const i = f * 4 + k;
      for (let a = 0; a < 3; a++) {
        pos[i * 3 + a] = n[a] * 0.5 + u[a] * su + v[a] * sv;
        nrm[i * 4 + a] = Math.round(n[a] * 127);
      }
      uv[i * 2] = su + 0.5;
      uv[i * 2 + 1] = sv + 0.5;
    }
    idx.set([f * 4, f * 4 + 1, f * 4 + 2, f * 4, f * 4 + 2, f * 4 + 3], f * 6);
  });
  return { pos, nrm, uv, idx };
}

class Writer {
  private parts: Uint8Array[] = [];
  length = 0;
  push(a: ArrayBufferView): number {
    const pad = (4 - (this.length % 4)) % 4;
    if (pad) {
      this.parts.push(new Uint8Array(pad));
      this.length += pad;
    }
    const at = this.length;
    this.parts.push(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    this.length += a.byteLength;
    return at;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

/** World AABB of a mesh-space box under a column-major matrix. */
function worldBox(b: Box3, m: Float32Array, o: number): Box3 {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? b.max[0] : b.min[0];
    const y = c & 2 ? b.max[1] : b.min[1];
    const z = c & 4 ? b.max[2] : b.min[2];
    for (let a = 0; a < 3; a++) {
      const v = m[o + a] * x + m[o + 4 + a] * y + m[o + 8 + a] * z + m[o + 12 + a];
      lo[a] = Math.min(lo[a], v);
      hi[a] = Math.max(hi[a], v);
    }
  }
  return { min: lo, max: hi };
}

/** Adds the breakables table and fragment placements in place; returns what was added. */
export function addStressBreakables(
  scene: Scene,
  opts: StressBreakableOptions = {},
): { objects: number; procedural: number; pieces: number } {
  const target = opts.objects ?? 2500;
  const perObject = Math.max(0, opts.pieces ?? 11);
  const m = scene.manifest;
  const bufOf = (i: number) => scene.files[m.buffers[i].uri];
  // candidates: existing breakable instances first, then small static / prop groups in scene order (a
  // mix of thin walls → procedural, and props → pre-fractured)
  const order = [
    ...m.placements.map((p, pg) => ({ p, pg })).filter(({ p }) => p.kind === 'breakable'),
    ...m.placements
      .map((p, pg) => ({ p, pg }))
      .filter(({ p }) => (p.kind === 'static' || p.kind === 'prop') && p.count < 64),
  ];
  const w = new Writer();
  const cube = cubeGeometry();
  const geo = {
    pos: w.push(cube.pos),
    nrm: w.push(cube.nrm),
    uv: w.push(cube.uv),
    idx: w.push(cube.idx),
  };
  const bufIndex = m.buffers.length;
  const view = (byteOffset: number, byteLength: number) => ({ buffer: bufIndex, byteOffset, byteLength });
  const cubeMesh = m.meshes.length;
  m.meshes.push({
    id: cubeMesh,
    vertexCount: 24,
    attributes: {
      position: { view: view(geo.pos, cube.pos.byteLength), format: 'f32x3' },
      normal: { view: view(geo.nrm, cube.nrm.byteLength), format: 'snorm8x4' },
      uv0: { view: view(geo.uv, cube.uv.byteLength), format: 'f32x2' },
    },
    index: { view: view(geo.idx, cube.idx.byteLength), type: 'u16' },
    lods: [{ submeshes: [{ start: 0, count: 36, slot: 0 }] }],
    bounds: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
  } as MapSceneManifest['meshes'][number]);

  const breakables: MapBreakable[] = [];
  /** Per material: piece matrices + the (object, piece) they belong to. */
  const pieceGroups = new Map<number, { mats: number[]; owners: [number, number][] }>();
  let procedural = 0;
  let pieces = 0;
  for (const { p, pg } of order) {
    if (breakables.length >= target) break;
    const mesh = m.meshes[p.mesh];
    const src = bufOf(p.instances.buffer);
    const mats = new Float32Array(src.buffer, src.byteOffset + p.instances.byteOffset, p.count * 16);
    p.kind = 'breakable';
    for (let i = 0; i < p.count && breakables.length < target; i++) {
      const b = worldBox(mesh.bounds, mats, i * 16);
      const ext = [0, 1, 2].map((a) => b.max[a] - b.min[a]);
      const thin = Math.min(...ext);
      const wall = thin < 0.45 && Math.max(ext[0], ext[1]) > 1.5 && ext[2] > 1.5;
      const floor = !wall && ext[2] < 0.45 && ext[0] > 1.5 && ext[1] > 1.5;
      const id = breakables.length;
      const brk: MapBreakable = {
        id,
        entityUid: String(9_800_000_000 + id),
        kind: wall ? 'wall' : floor ? 'floor' : 'prop',
        procedural: wall || floor,
        intact: [pg, i],
        bounds: b,
      };
      if (!brk.procedural && perObject > 0) {
        // grid split of the bounds into ≥ perObject cells
        const n = [1, 1, 1];
        while (n[0] * n[1] * n[2] < perObject) {
          let a = 0;
          for (let k = 1; k < 3; k++) if (ext[k] / n[k] > ext[a] / n[a]) a = k;
          n[a]++;
        }
        const mat = p.materials[0] ?? 0;
        let g = pieceGroups.get(mat);
        if (!g) {
          g = { mats: [], owners: [] };
          pieceGroups.set(mat, g);
        }
        let k = 0;
        for (let x = 0; x < n[0] && k < perObject; x++)
          for (let y = 0; y < n[1] && k < perObject; y++)
            for (let z = 0; z < n[2] && k < perObject; z++, k++) {
              const s = [ext[0] / n[0], ext[1] / n[1], ext[2] / n[2]].map((v) => Math.max(0.02, v * 0.96));
              const c = [
                b.min[0] + (x + 0.5) * (ext[0] / n[0]),
                b.min[1] + (y + 0.5) * (ext[1] / n[1]),
                b.min[2] + (z + 0.5) * (ext[2] / n[2]),
              ];
              g.mats.push(s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, c[0], c[1], c[2], 1);
              g.owners.push([id, k]);
            }
        brk.fragments = [];
        pieces += k;
      } else if (brk.procedural) {
        procedural++;
        const axis = wall ? (ext[0] < ext[1] ? 0 : 1) : 2;
        const normal: Vec3 = [0, 0, 0];
        normal[axis] = 1;
        const along = [0, 1, 2].filter((a) => a !== axis);
        brk.surface = {
          center: [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2],
          normal,
          size: wall ? [Math.max(ext[0], ext[1]), ext[2]] : [ext[along[0]], ext[along[1]]],
          thickness: thin,
        };
      }
      breakables.push(brk);
    }
  }
  // fragment placements (one per material), filling each object's `fragments` in piece order
  for (const [mat, g] of pieceGroups) {
    const arr = Float32Array.from(g.mats);
    const off = w.push(arr);
    const pg = m.placements.length;
    const lo: Vec3 = [Infinity, Infinity, Infinity];
    const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < arr.length / 16; i++)
      for (let a = 0; a < 3; a++) {
        lo[a] = Math.min(lo[a], arr[i * 16 + 12 + a] - 1);
        hi[a] = Math.max(hi[a], arr[i * 16 + 12 + a] + 1);
      }
    const placement: MapPlacementGroup = {
      mesh: cubeMesh,
      materials: [mat],
      instances: view(off, arr.byteLength),
      count: arr.length / 16,
      kind: 'breakable',
      fragment: true,
      bounds: { min: lo, max: hi },
    };
    m.placements.push(placement);
    g.owners.forEach(([obj], i) => {
      breakables[obj].fragments?.push(pg, i);
    });
  }
  const bytes = w.bytes();
  const uri = `stress-breakables-${bufIndex}.bin`;
  m.buffers.push({ uri, byteLength: bytes.byteLength });
  scene.files[uri] = bytes;
  m.breakables = breakables;
  return { objects: breakables.length, procedural, pieces };
}

/** Synthetic destruction for a stress scene (see header). Deterministic in the object order. */
export function stressEvents(
  objects: BreakableObjectInfo[],
  t: number,
  opts: { breakEvery?: number; holeEvery?: number } = {},
): DestructionEvent[] {
  const breakEvery = Math.max(1, opts.breakEvery ?? 1);
  const holeEvery = Math.max(1, opts.holeEvery ?? 2);
  const out: DestructionEvent[] = [];
  objects.forEach((o, i) => {
    const c: Vec3 = [
      (o.bounds.min[0] + o.bounds.max[0]) / 2,
      (o.bounds.min[1] + o.bounds.max[1]) / 2,
      (o.bounds.min[2] + o.bounds.max[2]) / 2,
    ];
    if (o.procedural) {
      if (i % holeEvery) return;
      for (let k = 0; k < 3; k++) {
        const r = 0.15 + 0.1 * k;
        const pos: Vec3 = [c[0], c[1], c[2] + (k - 1) * 0.4];
        out.push({
          kind: 'destruction',
          t: t + k * 0.05,
          action: 'hole',
          target: o.uid,
          pos,
          radius: r,
          cause: 'melee',
        });
      }
    } else if (o.pieces.length && i % breakEvery === 0) {
      out.push({
        kind: 'destruction',
        t,
        action: 'break',
        target: o.uid,
        pos: [c[0] - 0.8, c[1] - 0.5, c[2] - 0.3],
        radius: 3,
        cause: 'explosion',
      });
    }
  });
  return out;
}
