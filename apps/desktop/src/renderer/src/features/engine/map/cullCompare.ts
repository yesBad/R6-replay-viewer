/**
 * Unit 106 check: the incremental culler (`cullGrid` on, ./cullGrid.ts) against the full pass (off), on copies
 * of a culler's inputs driven through the same random camera walk. Used by the unit test (synthetic maps) and
 * the `engine.cullCheck` hook (the loaded real map). The copies own their instance buffers, mesh flags, chunk
 * indices and destruction state, so the live map is not touched.
 */
import * as THREE from 'three';
import { cullGridFlags, NO_SLACK } from './cullGrid';
import {
  type CellRt,
  type ChunkLodRt,
  type ChunkRt,
  type CullView,
  type InstancedGroupRt,
  LOD_TUNING,
  lodTuning,
  MapCuller,
} from './culling';

interface FakeMesh {
  count: number;
  visible: boolean;
}

/** Copies of `src`'s inputs with their own mutable state (mesh stand-ins, buffers, destruction flags). */
export function cloneCuller(src: MapCuller): MapCuller {
  const elemCopies = new Map<Uint8Array, Uint8Array>();
  const elems = (a?: Uint8Array) => {
    if (!a) return undefined;
    let c = elemCopies.get(a);
    if (!c) {
      c = a.slice();
      elemCopies.set(a, c);
    }
    return c;
  };
  const cells: CellRt[] = src.cells.map((c) => ({
    min: [...c.min] as CellRt['min'],
    max: [...c.max] as CellRt['max'],
    visible: c.visible,
  }));
  const groups: InstancedGroupRt[] = src.groups.map((g) => ({
    ...g,
    sphere: [...g.sphere] as InstancedGroupRt['sphere'],
    elemVisible: elems(g.elemVisible),
    lods: g.lods.map((l) => ({
      ...l,
      attr: new THREE.InstancedBufferAttribute((l.attr.array as Float32Array).slice(), 16),
      meshes: l.meshes.map((m) => ({
        count: m.count,
        visible: m.visible,
      })) as unknown as THREE.InstancedMesh[],
    })),
  }));
  const chunks: ChunkRt[] = src.chunks.map((c) => {
    const geo = new THREE.BufferGeometry();
    let lod: ChunkLodRt | undefined;
    if (c.lod) {
      const l = c.lod;
      // the static index's CPU copy is dropped once it is on the GPU (mapLoader `releaseArray`); the culler only
      // compares it by identity, so a stand-in will do
      const lod0 = new THREE.BufferAttribute((l.lod0.array as Uint16Array | null) ?? new Uint16Array(0), 1);
      const dyn = new THREE.BufferAttribute((l.dyn.array as Uint16Array | Uint32Array).slice(), 1);
      lod = { data: l.data, level: l.level.slice(), lod0, dyn, len: l.len, ...NO_SLACK } as ChunkLodRt;
      const cur = c.mesh.geometry.index;
      geo.setIndex(cur === l.dyn ? dyn : lod0);
    }
    geo.setDrawRange(c.mesh.geometry.drawRange.start, c.mesh.geometry.drawRange.count);
    const mesh = { visible: c.mesh.visible, geometry: geo } as unknown as THREE.Mesh;
    return { ...c, sphere: [...c.sphere] as ChunkRt['sphere'], mesh, lod };
  });
  return new MapCuller(cells, groups, chunks);
}

/** Differences between two cullers' visible state (empty = identical). */
export function cullDiff(a: MapCuller, b: MapCuller, max = 20): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    if (out.length < max) out.push(s);
  };
  const sa = a.stats;
  const sb = b.stats;
  for (const k of ['visibleInstances', 'visibleGroups', 'visibleChunks', 'visibleCells'] as const)
    if (sa[k] !== sb[k]) push(`stats.${k} ${sa[k]} vs ${sb[k]}`);
  if (sa.lodCounts.join() !== sb.lodCounts.join())
    push(`stats.lodCounts ${sa.lodCounts.join()} vs ${sb.lodCounts.join()}`);
  a.cells.forEach((c, i) => {
    if (c.visible !== b.cells[i].visible) push(`cell ${i} visible ${c.visible}`);
  });
  a.groups.forEach((g, i) => {
    const h = b.groups[i];
    g.lods.forEach((l, li) => {
      const m = h.lods[li];
      if (l.count !== m.count) {
        push(`group ${i} lod ${li} count ${l.count} vs ${m.count}`);
        return;
      }
      if (l.uploaded !== m.uploaded) push(`group ${i} lod ${li} uploaded sig`);
      const x = l.attr.array as Float32Array;
      const y = m.attr.array as Float32Array;
      for (let k = 0; k < l.count * 16; k++) {
        if (x[k] !== y[k]) {
          push(`group ${i} lod ${li} matrix ${k >> 4}`);
          break;
        }
      }
      l.meshes.forEach((mm, mi) => {
        const p = mm as unknown as FakeMesh;
        const q = m.meshes[mi] as unknown as FakeMesh;
        if (p.count !== q.count || p.visible !== q.visible) push(`group ${i} lod ${li} mesh ${mi} state`);
      });
    });
  });
  a.chunks.forEach((c, i) => {
    const d = b.chunks[i];
    if (c.mesh.visible !== d.mesh.visible) push(`chunk ${i} visible ${c.mesh.visible} vs ${d.mesh.visible}`);
    const cl = c.lod;
    const dl = d.lod;
    if (!cl || !dl) return;
    if (cl.level.join() !== dl.level.join()) push(`chunk ${i} levels`);
    // what a drawn chunk draws: its index (LOD0 or the per-item one) and range
    if (!c.mesh.visible) return;
    const ia = c.mesh.geometry.index === cl.dyn ? 'dyn' : c.mesh.geometry.index === cl.lod0 ? 'lod0' : '?';
    const ib = d.mesh.geometry.index === dl.dyn ? 'dyn' : d.mesh.geometry.index === dl.lod0 ? 'lod0' : '?';
    if (ia !== ib) push(`chunk ${i} index ${ia} vs ${ib}`);
    if (c.mesh.geometry.drawRange.count !== d.mesh.geometry.drawRange.count) push(`chunk ${i} draw range`);
    if (ia === 'dyn' && ib === 'dyn') {
      const x = cl.dyn.array;
      const y = dl.dyn.array;
      for (let k = 0; k < cl.len; k++) {
        if (x[k] !== y[k]) {
          push(`chunk ${i} index content`);
          break;
        }
      }
    }
  });
  return out;
}

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CullCheckResult {
  steps: number;
  mismatches: string[];
  /** Steps where the grid pass ran incrementally; groups / chunks it visited (mean); LOD picks it skipped. */
  incremental: number;
  meanGroupsVisited: number;
  meanChunksVisited: number;
  slackSkips: number;
  groups: number;
  chunks: number;
  cells: number;
  /** ms per step: grid pass / full pass (mean). */
  gridMs: number;
  fullMs: number;
}

/**
 * Drive copies of `src` with `cullGrid` on and off through `steps` random camera poses inside `bounds`
 * (root-local, replay frame), compare after every pass. Mostly a walk (small moves and turns, as while
 * playing), with jumps, FOV changes, ortho top-down views, floor clips, the `all` pass, `invalidate()`,
 * destruction flags, breakables / backdrop toggles and LOD scale changes mixed in.
 */
export function runCullCheck(
  src: MapCuller,
  root: THREE.Object3D,
  bounds: { min: [number, number, number]; max: [number, number, number] },
  opts: { steps?: number; seed?: number } = {},
): CullCheckResult {
  const steps = opts.steps ?? 300;
  const rand = rng(opts.seed ?? 1);
  const A = cloneCuller(src);
  const B = cloneCuller(src);
  const flag = cullGridFlags.on;
  const lt = { ...lodTuning };
  const persp = new THREE.PerspectiveCamera(70, 16 / 9, 0.05, 2000);
  const ortho = new THREE.OrthographicCamera(-30, 30, 17, -17, 0.1, 2000);
  const parent = new THREE.Object3D();
  parent.add(persp);
  parent.add(ortho);
  root.updateWorldMatrix(true, false);
  const toWorld = root.matrixWorld;
  const [x0, y0, z0] = bounds.min;
  const [x1, y1, z1] = bounds.max;
  const pos = new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, z0 + 1.7);
  let yaw = 0;
  let pitch = 0;
  let clipZ = Number.POSITIVE_INFINITY;
  let showBreakables = true;
  let hideBackdrop = false;
  let isOrtho = false;
  const mismatches: string[] = [];
  let incremental = 0;
  let gv = 0;
  let cv = 0;
  let slack = 0;
  let gridMs = 0;
  let fullMs = 0;
  const elemArrays = (c: MapCuller) => [...new Set(c.groups.map((g) => g.elemVisible).filter((x) => !!x))];
  try {
    for (let s = 0; s < steps; s++) {
      const r = rand();
      if (r < 0.05) {
        pos.set(x0 + rand() * (x1 - x0), y0 + rand() * (y1 - y0), z0 + rand() * (z1 - z0) + 1);
        yaw = rand() * Math.PI * 2;
      } else {
        // as while playing: a few cm to a metre, a few degrees
        pos.x += (rand() - 0.5) * (rand() < 0.8 ? 0.2 : 2);
        pos.y += (rand() - 0.5) * (rand() < 0.8 ? 0.2 : 2);
        pos.z += (rand() - 0.5) * 0.05;
        yaw += (rand() - 0.5) * 0.15;
        pitch = Math.max(-1.2, Math.min(1.2, pitch + (rand() - 0.5) * 0.1));
      }
      if (rand() < 0.03) persp.fov = 40 + rand() * 60;
      if (rand() < 0.03) isOrtho = !isOrtho;
      if (rand() < 0.03) clipZ = rand() < 0.5 ? Number.POSITIVE_INFINITY : z0 + rand() * (z1 - z0);
      if (rand() < 0.02) showBreakables = !showBreakables;
      if (rand() < 0.02) hideBackdrop = !hideBackdrop;
      if (rand() < 0.02) lodTuning.game = rand() < 0.2 ? 0 : 0.5 + rand();
      if (rand() < 0.02) lodTuning.ortho = rand() < 0.5 ? 0 : 1 + rand() * 4;
      const all = rand() < 0.02;
      const inval = rand() < 0.03;
      // destruction: flip a few elements and a chunk's state, the same in both copies (then invalidate, as
      // the destruction system does)
      let destr = false;
      if (rand() < 0.03) {
        destr = true;
        const ea = elemArrays(A);
        const eb = elemArrays(B);
        for (let k = 0; k < ea.length; k++) {
          for (let j = 0; j < 8 && ea[k]?.length; j++) {
            const e = Math.floor(rand() * (ea[k] as Uint8Array).length);
            const v = (ea[k] as Uint8Array)[e] ? 0 : 1;
            (ea[k] as Uint8Array)[e] = v;
            (eb[k] as Uint8Array)[e] = v;
          }
        }
        if (A.chunks.length) {
          const ci = Math.floor(rand() * A.chunks.length);
          const h = !A.chunks[ci].stateHidden;
          A.chunks[ci].stateHidden = h;
          B.chunks[ci].stateHidden = h;
        }
      }
      // camera in world space: replay-frame pose (Z up) through the map root
      const cam = isOrtho ? ortho : persp;
      const eye = isOrtho ? new THREE.Vector3(pos.x, pos.y, z1 + 50) : pos.clone();
      const fwd = isOrtho
        ? new THREE.Vector3(0, 0, -1)
        : new THREE.Vector3(
            Math.cos(yaw) * Math.cos(pitch),
            Math.sin(yaw) * Math.cos(pitch),
            Math.sin(pitch),
          );
      const up = isOrtho ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
      const m = new THREE.Matrix4().lookAt(eye, eye.clone().add(fwd), up).setPosition(eye);
      m.premultiply(toWorld);
      cam.matrixAutoUpdate = false;
      cam.matrix.copy(m);
      cam.matrixWorldNeedsUpdate = true;
      if (isOrtho) ortho.updateProjectionMatrix();
      else persp.updateProjectionMatrix();
      const view: CullView = {
        camera: cam,
        root,
        clipZ,
        maxDrawDistance: 600,
        lodBias: 1,
        showBreakables,
        hideBackdrop,
        all,
      };
      if (inval || destr) {
        A.invalidate();
        B.invalidate();
      }
      cullGridFlags.on = true;
      let t = performance.now();
      A.update(view);
      gridMs += performance.now() - t;
      cullGridFlags.on = false;
      t = performance.now();
      B.update(view);
      fullMs += performance.now() - t;
      const g = A.gridStats;
      if (g.incremental) incremental++;
      gv += g.groupsVisited;
      cv += g.chunksVisited;
      slack += g.slackSkips;
      const d = cullDiff(A, B, 5);
      for (const x of d) if (mismatches.length < 40) mismatches.push(`step ${s}: ${x}`);
    }
  } finally {
    cullGridFlags.on = flag;
    Object.assign(lodTuning, lt);
  }
  return {
    steps,
    mismatches,
    incremental,
    meanGroupsVisited: Math.round(gv / steps),
    meanChunksVisited: Math.round(cv / steps),
    slackSkips: slack,
    groups: src.groups.length,
    chunks: src.chunks.length,
    cells: src.cells.length,
    gridMs: gridMs / steps,
    fullMs: fullMs / steps,
  };
}

/** The defaults the check restores (re-exported for tests). */
export const CULL_CHECK_LOD_DEFAULTS = LOD_TUNING;

/** Root-local bounds of what a culler holds: its cells, else its groups' and chunks' spheres. */
export function cullerBounds(c: MapCuller): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  const grow = (lo: ArrayLike<number>, hi: ArrayLike<number>) => {
    for (let a = 0; a < 3; a++) {
      min[a] = Math.min(min[a], lo[a]);
      max[a] = Math.max(max[a], hi[a]);
    }
  };
  for (const cell of c.cells) grow(cell.min, cell.max);
  if (!c.cells.length) {
    for (const s of [...c.groups.map((g) => g.sphere), ...c.chunks.map((k) => k.sphere)])
      grow([s[0] - s[3], s[1] - s[3], s[2] - s[3]], [s[0] + s[3], s[1] + s[3], s[2] + s[3]]);
  }
  if (!Number.isFinite(min[0])) return { min: [-50, -50, -5], max: [50, 50, 20] };
  return { min, max };
}

/** `engine.cullCheck`: the check on the loaded map's culler (`root.userData.culler`); null without a map. */
export function cullCheckHook(
  root: THREE.Object3D | null | undefined,
  o?: { steps?: number; seed?: number },
): CullCheckResult | null {
  const culler = root?.userData.culler as MapCuller | undefined;
  if (!root || !culler) return null;
  return runCullCheck(culler, root, cullerBounds(culler), o);
}
