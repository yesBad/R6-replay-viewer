import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChunkRt, InstancedGroupRt, LodRt } from './map/culling';
import {
  chunkDrawnInAll,
  packAllInstances,
  type ShadowCacheSource,
  StaticShadowCache,
  shadowCacheFlags,
  splitShadowLayers,
} from './shadowCache';

const geo = new THREE.BufferGeometry();
const mat = new THREE.MeshBasicMaterial();

function group(
  name: string,
  count: number,
  o: {
    elems?: number[];
    elemVisible?: Uint8Array;
    category?: InstancedGroupRt['category'];
    lods?: number;
  } = {},
): InstancedGroupRt {
  const matrices = new Float32Array(count * 16);
  for (let i = 0; i < count; i++) matrices[i * 16] = i + 1; // instance i: first element i + 1
  const lods: LodRt[] = Array.from({ length: o.lods ?? 2 }, (_, li) => {
    const attr = new THREE.InstancedBufferAttribute(new Float32Array(count * 16), 16);
    const m = new THREE.InstancedMesh(geo, mat, 0);
    m.instanceMatrix = attr;
    m.castShadow = true;
    m.name = `${name}:l${li}`;
    return { maxDistance: Infinity, attr, meshes: [m], count: 0, sig: 0 };
  });
  const g: InstancedGroupRt = {
    placement: 0,
    category: o.category ?? 'main',
    count,
    matrices,
    spheres: new Float32Array(count * 4),
    minZ: new Float32Array(count),
    sphere: [0, 0, 0, 1],
    groupMinZ: 0,
    lods,
    cell: -1,
  };
  if (o.elems) {
    g.elems = Int32Array.from(o.elems);
    g.elemVisible = o.elemVisible ?? new Uint8Array(8).fill(1);
  }
  return g;
}

function chunk(
  name: string,
  o: { elems?: boolean; category?: ChunkRt['category']; lod?: boolean } = {},
): ChunkRt {
  const g = new THREE.BufferGeometry();
  if (o.elems) g.setAttribute('r6Elem', new THREE.BufferAttribute(new Uint16Array(3), 1));
  const mesh = new THREE.Mesh(g, mat);
  mesh.castShadow = true;
  mesh.name = name;
  const c: ChunkRt = { mesh, category: o.category ?? 'main', cell: -1, sphere: [0, 0, 0, 1], minZ: 0 };
  if (o.lod) c.lod = {} as ChunkRt['lod'];
  return c;
}

describe('splitShadowLayers', () => {
  it('puts groups without elements and ordinary chunks in the static layer', () => {
    const gs = group('s', 2);
    const gb = group('b', 2, { elems: [0, -1] });
    const cs = chunk('cs');
    const cb = chunk('cb', { elems: true });
    const cd = chunk('cd'); // a destruction chunk without the attribute (pieces)
    const l = splitShadowLayers({ groups: [gs, gb], chunks: [cs, cb, cd], breakableChunks: [{ rt: cd }] });
    expect(l.statics).toEqual([...gs.lods.flatMap((x) => x.meshes), cs.mesh]);
    expect(l.groups).toEqual([gb]);
    expect(l.chunks).toEqual([cb, cd]);
    expect(l.ok).toBe(true);
  });

  it('gives up on a breakable chunk with per-item LODs', () => {
    const l = splitShadowLayers({
      groups: [],
      chunks: [chunk('x', { elems: true, lod: true })],
      breakableChunks: [],
    });
    expect(l.ok).toBe(false);
  });
});

describe('packAllInstances', () => {
  it('packs every instance but those of hidden elements', () => {
    const vis = new Uint8Array([1, 0, 1]);
    const g = group('g', 4, { elems: [0, 1, -1, 2], elemVisible: vis });
    const out = new Float32Array(4 * 16);
    expect(packAllInstances(g, true, out)).toBe(3);
    expect([out[0], out[16], out[32]]).toEqual([1, 3, 4]);
  });

  it('draws no breakable-category group while breakables are off', () => {
    const g = group('g', 2, { elems: [0, 1], category: 'breakable' });
    expect(packAllInstances(g, false, new Float32Array(32))).toBe(0);
    expect(packAllInstances(g, true, new Float32Array(32))).toBe(2);
  });

  it('chunks follow the all pass: state-hidden or toggled-off breakables are not drawn', () => {
    const c = chunk('c', { category: 'breakable' });
    expect(chunkDrawnInAll(c, true)).toBe(true);
    expect(chunkDrawnInAll(c, false)).toBe(false);
    c.stateHidden = true;
    expect(chunkDrawnInAll(c, true)).toBe(false);
  });
});

// ── the cache's passes against a stand-in renderer ──

interface Draw {
  scene: THREE.Object3D;
  /** Visible shadow casters reached the way three's shadow render walks the graph. */
  drawn: string[];
  counts: Record<string, number>;
}

function setup() {
  const blits: string[] = [];
  const gl = {
    READ_FRAMEBUFFER: 1,
    DRAW_FRAMEBUFFER: 2,
    RENDERBUFFER: 3,
    DEPTH_ATTACHMENT: 4,
    DEPTH_COMPONENT24: 5,
    DEPTH_BUFFER_BIT: 6,
    NEAREST: 7,
    FRAMEBUFFER: 8,
    /** Raw binds: three's state cache does not track the read binding through its own `FRAMEBUFFER` binds. */
    bindFramebuffer: (t: number, f: { fb: string }) => {
      if (t === 8) {
        bound[1] = f.fb;
        bound[2] = f.fb;
      } else bound[t] = f.fb;
    },
    createRenderbuffer: () => ({ rb: true }),
    createFramebuffer: () => ({ fb: 'base' }),
    bindRenderbuffer: () => {},
    renderbufferStorage: () => {},
    framebufferRenderbuffer: () => {},
    deleteFramebuffer: () => {},
    deleteRenderbuffer: () => {},
    blitFramebuffer: () => blits.push(`${bound[1]}→${bound[2]}`),
  };
  const shadowFb = { fb: 'shadow' };
  const bound: Record<number, string> = {};
  let target: unknown = null;
  let clears = 0;
  const sm = { needsUpdate: false };
  const renderer = {
    shadowMap: sm,
    getContext: () => gl,
    getRenderTarget: () => target,
    properties: { get: () => ({ __webglFramebuffer: shadowFb }) },
    state: {
      bindFramebuffer: () => {
        throw new Error('the copy binds through raw GL');
      },
    },
    clear: () => {
      clears++;
    },
  } as unknown as THREE.WebGLRenderer;
  const sun = new THREE.DirectionalLight();
  const map = {
    width: 64,
    height: 64,
    depthTexture: new THREE.Texture(),
  } as unknown as THREE.WebGLRenderTarget;
  sun.shadow.map = map;
  const draws: Draw[] = [];
  /** three's shadow render: bind the map, clear it, draw the visible casters. */
  const render = (_l: THREE.Light[], scene: THREE.Object3D) => {
    target = map;
    renderer.clear();
    const d: Draw = { scene, drawn: [], counts: {} };
    const walk = (o: THREE.Object3D) => {
      if (!o.visible) return;
      if ((o as THREE.Mesh).isMesh && o.castShadow) {
        d.drawn.push(o.name);
        if ((o as THREE.InstancedMesh).isInstancedMesh) d.counts[o.name] = (o as THREE.InstancedMesh).count;
      }
      for (const c of o.children) walk(c);
    };
    walk(scene);
    draws.push(d);
    sm.needsUpdate = false;
    target = null;
  };
  // a map: one static group, one breakable group, a static chunk and a breakable chunk; a character outside it
  const root = new THREE.Group();
  const gs = group('gs', 2);
  const vis = new Uint8Array([1, 1]);
  const gb = group('gb', 3, { elems: [0, 1, -1], elemVisible: vis });
  const cs = chunk('cs');
  const cb = chunk('cb', { elems: true, category: 'breakable' });
  for (const g of [gs, gb]) for (const l of g.lods) for (const m of l.meshes) root.add(m);
  root.add(cs.mesh, cb.mesh);
  // the culler's camera state: LOD1 of the breakable group, the breakable chunk out of view
  for (const g of [gs, gb]) {
    g.lods[0].meshes[0].visible = false;
    g.lods[1].meshes[0].visible = true;
    g.lods[1].meshes[0].count = 1;
  }
  cb.mesh.visible = false;
  const scene = new THREE.Scene();
  const world = new THREE.Group();
  const pawn = new THREE.Mesh(geo, mat);
  pawn.name = 'pawn';
  pawn.castShadow = true;
  world.add(root, pawn);
  scene.add(world);
  const src: ShadowCacheSource = { root, groups: [gs, gb], chunks: [cs, cb], breakableChunks: [{ rt: cb }] };
  const cache = new StaticShadowCache(renderer);
  cache.bind(src);
  /** The culler's `all` pass state (every instance at LOD0, every chunk). */
  const allPass = () => {
    for (const g of [gs, gb]) {
      g.lods[0].meshes[0].visible = true;
      g.lods[0].meshes[0].count = g.count;
      g.lods[1].meshes[0].visible = false;
    }
    cb.mesh.visible = true;
  };
  const visibility = () => root.children.map((o) => `${o.name}:${o.visible}`);
  return {
    cache,
    render,
    renderer,
    sun,
    scene,
    root,
    draws,
    blits,
    vis,
    gb,
    cb,
    allPass,
    visibility,
    bound,
    clears: () => clears,
  };
}

describe('StaticShadowCache', () => {
  afterEach(() => {
    shadowCacheFlags.on = true;
  });

  it('a full refresh draws the static layer, saves it, then draws the rest on top', () => {
    const t = setup();
    t.allPass();
    expect(t.cache.ready(t.sun.shadow)).toBe(false);
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'full');
    expect(t.draws.length).toBe(2);
    expect(t.draws[0].scene).toBe(t.root);
    expect(t.draws[0].drawn).toEqual(['gs:l0', 'cs']);
    expect(t.draws[1].scene).toBe(t.scene);
    expect(t.draws[1].drawn).toEqual(['gb:l0', 'cb', 'pawn']);
    expect(t.clears()).toBe(1); // only the static layer's pass clears
    expect(t.blits).toEqual(['shadow→base']);
    expect(t.cache.ready(t.sun.shadow)).toBe(true);
    expect(t.cache.stats.full).toBe(1);
  });

  it('a destruction refresh restores the static layer and redraws only the breakables and the rest', () => {
    const t = setup();
    t.allPass();
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'full');
    // back to the camera's cull; one breakable element goes
    for (const g of [t.gb]) {
      g.lods[0].meshes[0].visible = false;
      g.lods[1].meshes[0].visible = true;
    }
    t.cb.mesh.visible = false;
    t.vis[1] = 0;
    const before = t.visibility();
    t.draws.length = 0;
    t.blits.length = 0;
    expect(t.cache.ready(t.sun.shadow)).toBe(true);
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'partial');
    expect(t.blits).toEqual(['base→shadow']);
    expect(t.clears()).toBe(1); // still the full refresh's only
    expect(t.draws.length).toBe(2);
    // the breakable chunk as the all pass shows it; the static layer and the group's own meshes hidden
    expect(t.draws[0].drawn).toEqual(['cb', 'pawn']);
    // the group through its stand-ins: LOD0, the instances whose element stands (2 of 3)
    expect(t.draws[1].drawn).toEqual(['gb:l0:shadow']);
    expect(t.draws[1].counts['gb:l0:shadow']).toBe(2);
    expect(t.visibility()).toEqual(before);
    expect(t.cache.stats.partial).toBe(1);
    // the map is bound for read and draw again, and a second overlay restores again
    expect([t.bound[1], t.bound[2]]).toEqual(['shadow', 'shadow']);
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'partial');
    expect(t.blits).toEqual(['base→shadow', 'base→shadow']);
    expect(t.cache.stats.partial).toBe(2);
  });

  it('a destruction refresh without a static layer draws nothing and asks for a full one', () => {
    const t = setup();
    t.renderer.shadowMap.needsUpdate = true;
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'partial');
    expect(t.draws.length).toBe(0);
    expect(t.renderer.shadowMap.needsUpdate).toBe(false);
    expect(t.cache.takeFailed()).toBe(true);
    expect(t.cache.takeFailed()).toBe(false);
  });

  it('switched off: plain full refreshes and never ready', () => {
    const t = setup();
    shadowCacheFlags.on = false;
    t.allPass();
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'full');
    expect(t.draws.length).toBe(1);
    expect(t.draws[0].scene).toBe(t.scene);
    expect(t.cache.ready(t.sun.shadow)).toBe(false);
    shadowCacheFlags.on = true;
    expect(t.cache.ready(t.sun.shadow)).toBe(false); // the plain refresh left no static layer
  });

  it('a new shadow map texture or a new map drops the static layer', () => {
    const t = setup();
    t.allPass();
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'full');
    expect(t.cache.ready(t.sun.shadow)).toBe(true);
    const map = t.sun.shadow.map as unknown as { depthTexture: THREE.Texture };
    const old = map.depthTexture;
    map.depthTexture = new THREE.Texture();
    expect(t.cache.ready(t.sun.shadow)).toBe(false);
    map.depthTexture = old;
    expect(t.cache.ready(t.sun.shadow)).toBe(true);
    t.cache.bind(null);
    expect(t.cache.ready(t.sun.shadow)).toBe(false);
  });

  it('a plain render (someone else set needsUpdate) leaves no static layer', () => {
    const t = setup();
    t.allPass();
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, 'full');
    t.cache.render(t.render, [t.sun], t.scene, new THREE.Camera(), t.sun.shadow, null);
    expect(t.cache.ready(t.sun.shadow)).toBe(false);
    expect(t.cache.stats.plain).toBe(1);
  });
});
