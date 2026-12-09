/**
 * Draw attribution (unit 46 follow-up, test hook `engine.drawStats`): over a few real frames, every draw
 * three issues (`renderBufferDirect`) is tallied by render target and scene subtree: draws, triangles
 * (three's own count, so instanced draws count every instance) and, optionally, GPU ms from one
 * TIME_ELAPSED query per run of consecutive draws with the same key (queries cannot nest, so this does not
 * run together with `engine.profile`; the many queries add a little overhead of their own).
 *
 * Keys: `<target>|<subtree>`; target = canvas / hdr (the post chain's scene target) / shadow (three's shadow
 * pass draws with a null scene) / prepass (EngineDepthPrepass.ts) / pass (other non-scene renders: post-chain
 * quads) / rt:<w>x<h> (other targets: minimap, picks, world depth); `+tr` marks transparent draws. Subtree = the
 * world child (`world/mapscene`, `world/characters`, …) or scene child (`viewmodel`, `lighting`), refined
 * for the map (inst:l<lod> / chunk / pieces, `+destr` for destruction variants) and characters (pawn).
 */
import type * as THREE from 'three';

interface TimerExt {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

export interface DrawRow {
  draws: number;
  triangles: number;
  gpuMs?: number;
  /** 10th percentile over frames of the per-frame GPU ms (robust to other GPU clients). */
  gpuP10?: number;
}

export interface DrawStatsResult {
  frames: number;
  gpuTimer: boolean;
  /** Per frame (mean). */
  byKey: Record<string, DrawRow>;
  /** Per target (mean per frame). */
  byTarget: Record<string, DrawRow>;
  total: DrawRow;
}

type RBD = THREE.WebGLRenderer['renderBufferDirect'];

/** True while `drawStats` runs its timer queries (other timer-query users stand aside: DynamicResolution). */
export const drawStatsActive = { on: false };

const keyCache = new WeakMap<THREE.Object3D, string>();

function subtreeKey(o: THREE.Object3D, scene: THREE.Scene | null): string {
  const c = keyCache.get(o);
  if (c !== undefined) return c;
  let top: THREE.Object3D = o;
  const path: THREE.Object3D[] = []; // o … child of `top`
  for (let p: THREE.Object3D | null = o; p?.parent; p = p.parent) {
    if (p.parent.name === 'world' || p.parent === scene || p.parent.type === 'Scene') {
      top = p;
      break;
    }
    path.push(p);
    top = p.parent;
  }
  const under = path[path.length - 1] ?? null;
  let k = top.parent?.name === 'world' ? `world/${top.name || top.type}` : top.name || top.type;
  const n = o.name;
  if (top.name === 'mapscene') {
    if (n.startsWith('inst:')) k += `/inst:${n.split(':')[2] ?? '?'}`;
    else if (n.startsWith('chunk:')) k += `/chunk${n.split(':')[2] ? `:${n.split(':')[2]}` : ''}`;
    else if (n.startsWith('pieces:')) k += '/pieces';
    else k += `/${n.split(':')[0] || o.type}`;
  } else if (top.name === 'characters' && under) {
    const pawn = /^pawn\d+$/.test(under.name);
    k += `/${pawn ? 'pawn' : under.name || under.type}`;
    // the pawn's part (rig / weapon / …)
    const part = path[path.length - 2];
    if (pawn && part) k += `/${part.name || part.type}`;
  }
  keyCache.set(o, k);
  return k;
}

function targetKey(
  r: THREE.WebGLRenderer,
  scene: THREE.Scene | null,
  material: THREE.Material,
  hdr: THREE.WebGLRenderTarget | null,
): string {
  if (!scene) return 'shadow';
  // a render of something other than a scene: post-chain quads, the depth pre-pass (map root)
  if ((scene as unknown as { isScene?: boolean }).isScene !== true)
    return material.name.startsWith('depth-prepass') ? 'prepass' : 'pass';
  const t = r.getRenderTarget();
  if (!t) return 'canvas';
  if (t === hdr) return 'hdr';
  return `rt:${t.width}x${t.height}`;
}

/**
 * `detail`: the material too (name, and the features that change what a fragment costs: alpha test / alpha to
 * coverage, double-sided, instanced).
 */
function materialKey(m: THREE.Material, o: THREE.Object3D): string {
  const f = [
    m.alphaTest > 0 ? 'at' : '',
    m.alphaToCoverage ? 'a2c' : '',
    m.side === 2 ? '2s' : '',
    (o as THREE.InstancedMesh).isInstancedMesh ? 'inst' : '',
  ].filter(Boolean);
  return `${m.name || m.type}${f.length ? `[${f.join(',')}]` : ''}`;
}

/**
 * Tally draws over `frames` animation frames. `hdr()` returns the main scene target (post chain).
 */
export async function drawStats(
  renderer: THREE.WebGLRenderer,
  hdr: () => THREE.WebGLRenderTarget | null,
  opts: { frames?: number; gpu?: boolean; detail?: boolean } = {},
): Promise<DrawStatsResult> {
  const frames = Math.max(1, Math.min(120, opts.frames ?? 20));
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const ext =
    opts.gpu !== false ? (gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExt | null) : null;
  const rows = new Map<string, DrawRow>();
  const perFrame = new Map<string, number[]>();
  const pending: { q: WebGLQuery; key: string; frame: number }[] = [];
  let open: { q: WebGLQuery; key: string; frame: number } | null = null;
  const closeQ = () => {
    if (!open || !ext) return;
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    pending.push(open);
    open = null;
  };
  let n = 0;
  const orig: RBD = renderer.renderBufferDirect;
  drawStatsActive.on = !!ext;
  const info = renderer.info.render;
  renderer.renderBufferDirect = function (
    this: THREE.WebGLRenderer,
    camera,
    scene,
    geometry,
    material,
    object,
    group,
  ) {
    const key = `${targetKey(renderer, scene as THREE.Scene | null, material, hdr())}|${subtreeKey(object, scene as THREE.Scene | null)}${
      material.name.includes('+destr') ? '+destr' : ''
    }${material.transparent && scene ? '+tr' : ''}${opts.detail ? `|${materialKey(material, object)}` : ''}`;
    if (ext && open?.key !== key) {
      closeQ();
      const q = gl.createQuery();
      if (q) {
        gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
        open = { q, key, frame: n };
      }
    }
    const c0 = info.calls;
    const t0 = info.triangles;
    orig.call(renderer, camera, scene, geometry, material, object, group);
    let r = rows.get(key);
    if (!r) {
      r = { draws: 0, triangles: 0 };
      rows.set(key, r);
    }
    r.draws += info.calls - c0;
    r.triangles += info.triangles - t0;
  } as RBD;
  try {
    while (n < frames) {
      await new Promise((res) => requestAnimationFrame(res));
      // this callback runs before the engine's frame callback of the same rAF tick only if registered
      // first; either way the open query is closed once per frame here
      closeQ();
      n++;
    }
  } finally {
    renderer.renderBufferDirect = orig;
    closeQ();
    drawStatsActive.on = false;
  }
  let disjoint = false;
  if (ext) {
    const t0 = performance.now();
    while (pending.length && performance.now() - t0 < 2000) {
      await new Promise((res) => requestAnimationFrame(res));
      if (gl.getParameter(ext.GPU_DISJOINT_EXT)) disjoint = true;
      while (pending.length) {
        const p = pending[0];
        if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
        const ns = gl.getQueryParameter(p.q, gl.QUERY_RESULT) as number;
        const r = rows.get(p.key);
        if (r) r.gpuMs = (r.gpuMs ?? 0) + ns / 1e6;
        let f = perFrame.get(p.key);
        if (!f) {
          f = new Array(frames).fill(0);
          perFrame.set(p.key, f);
        }
        if (p.frame < frames) f[p.frame] += ns / 1e6;
        gl.deleteQuery(p.q);
        pending.shift();
      }
    }
    for (const p of pending) gl.deleteQuery(p.q);
  }
  const r3 = (v: number) => Math.round(v * 1000) / 1000;
  const p10 = (f: number[] | undefined) => {
    if (!f) return undefined;
    const s = [...f].sort((a, b) => a - b);
    return r3(s[Math.floor(s.length * 0.1)]);
  };
  const per = (r: DrawRow, f?: number[]): DrawRow => ({
    draws: r3(r.draws / n),
    triangles: Math.round(r.triangles / n),
    ...(r.gpuMs !== undefined && !disjoint ? { gpuMs: r3(r.gpuMs / n), gpuP10: p10(f) } : {}),
  });
  const sumFrames = (keys: string[]) => {
    const out = new Array(frames).fill(0);
    for (const k of keys) {
      const f = perFrame.get(k);
      if (f) for (let i = 0; i < frames; i++) out[i] += f[i];
    }
    return out;
  };
  let byKey: Record<string, DrawRow> = {};
  const byTarget: Record<string, DrawRow> = {};
  const total: DrawRow = { draws: 0, triangles: 0, gpuMs: 0 };
  for (const [k, r] of [...rows.entries()].sort((a, b) => b[1].triangles - a[1].triangles)) {
    byKey[k] = per(r, perFrame.get(k));
    const t = k.split('|')[0];
    if (!byTarget[t]) byTarget[t] = { draws: 0, triangles: 0, gpuMs: 0 };
    const tr = byTarget[t];
    tr.draws += r.draws;
    tr.triangles += r.triangles;
    tr.gpuMs = (tr.gpuMs ?? 0) + (r.gpuMs ?? 0);
    total.draws += r.draws;
    total.triangles += r.triangles;
    total.gpuMs = (total.gpuMs ?? 0) + (r.gpuMs ?? 0);
  }
  // detail: the 80 costliest keys (by GPU ms, else triangles)
  if (opts.detail)
    byKey = Object.fromEntries(
      Object.entries(byKey)
        .sort((a, b) => (b[1].gpuMs ?? 0) - (a[1].gpuMs ?? 0) || b[1].triangles - a[1].triangles)
        .slice(0, 80),
    );
  const keys = [...rows.keys()];
  for (const t of Object.keys(byTarget))
    byTarget[t] = per(byTarget[t], sumFrames(keys.filter((k) => k.split('|')[0] === t)));
  return { frames: n, gpuTimer: !!ext && !disjoint, byKey, byTarget, total: per(total, sumFrames(keys)) };
}
