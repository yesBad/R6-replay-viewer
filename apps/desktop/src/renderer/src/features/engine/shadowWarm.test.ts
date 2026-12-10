import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { castsInto, depthInputs, depthInputsKey, ShadowWarm } from './shadowWarm';

interface Seen {
  materials: THREE.Material[][];
  /** Side and map of each material as the compile saw them. */
  state: { side: THREE.Side; map: THREE.Texture | null }[][];
  target: unknown;
  clipping: number;
  fog: unknown;
}

/** A renderer as far as ShadowWarm uses it: `compile` records what it saw and "builds" one program per call. */
function fakeRenderer(enabled = true, type: THREE.ShadowMapType = THREE.PCFShadowMap) {
  const programs: { isReady(): boolean; program: object }[] = [];
  const props = new Map<object, { currentProgram?: unknown }>();
  let target: unknown = null;
  const calls: Seen[] = [];
  const r = {
    shadowMap: { enabled, type },
    info: { programs },
    clippingPlanes: [new THREE.Plane()] as THREE.Plane[],
    properties: { get: (m: object) => props.get(m) ?? {} },
    getRenderTarget: () => target,
    setRenderTarget: (t: unknown) => {
      target = t;
    },
    compile(root: THREE.Object3D, _cam: THREE.Camera, scene: THREE.Scene) {
      const seen: Seen = {
        materials: [],
        state: [],
        target,
        clipping: r.clippingPlanes.length,
        fog: scene.fog,
      };
      root.traverse((o) => {
        const m = (o as THREE.Mesh).material;
        const list = Array.isArray(m) ? m : [m];
        seen.materials.push(list);
        seen.state.push(list.map((x) => ({ side: x.side, map: (x as THREE.MeshDepthMaterial).map ?? null })));
        for (const x of list) {
          const p = { isReady: () => true, program: {} };
          programs.push(p);
          props.set(x, { currentProgram: p });
        }
      });
      calls.push(seen);
      return new Set();
    },
  };
  return { r: r as unknown as THREE.WebGLRenderer, calls, programs };
}

const cam = new THREE.PerspectiveCamera();

function caster(mat: THREE.Material | THREE.Material[], geo = new THREE.BoxGeometry()): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = true;
  return m;
}

describe('shadow warm (unit 114)', () => {
  it('copies what the shadow pass copies: maps by channel, alpha test, the flipped side', () => {
    const map = new THREE.Texture();
    map.channel = 1;
    const m = new THREE.MeshStandardMaterial({ map, alphaTest: 0.3 });
    expect(depthInputs(m, THREE.PCFShadowMap)).toEqual({
      map: 1,
      alphaMap: -1,
      displacementMap: -1,
      alphaTest: true,
      side: THREE.BackSide,
    });
    const d = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
    expect(depthInputs(d, THREE.PCFShadowMap).side).toBe(THREE.DoubleSide);
    expect(depthInputs(new THREE.MeshStandardMaterial(), THREE.VSMShadowMap).side).toBe(THREE.FrontSide);
    const s = new THREE.MeshStandardMaterial();
    s.shadowSide = THREE.FrontSide;
    expect(depthInputs(s, THREE.PCFShadowMap).side).toBe(THREE.FrontSide);
    const a = new THREE.MeshStandardMaterial({ alphaToCoverage: true });
    expect(depthInputs(a, THREE.PCFShadowMap).alphaTest).toBe(true);
    expect(depthInputsKey(depthInputs(new THREE.MeshStandardMaterial(), THREE.PCFShadowMap))).toBe(
      `-1|-1|-1|0|${THREE.BackSide}`,
    );
  });

  it('knows which objects the shadow pass draws', () => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    expect(castsInto(m, THREE.PCFShadowMap)).toBe(false);
    m.receiveShadow = true;
    expect(castsInto(m, THREE.PCFShadowMap)).toBe(false);
    expect(castsInto(m, THREE.VSMShadowMap)).toBe(true);
    m.castShadow = true;
    expect(castsInto(m, THREE.PCFShadowMap)).toBe(true);
    const g = new THREE.Group();
    g.castShadow = true;
    expect(castsInto(g, THREE.PCFShadowMap)).toBe(false);
  });

  it('compiles depth materials in the shadow pass state and restores everything', () => {
    const { r, calls } = fakeRenderer();
    const w = new ShadowWarm(r);
    const scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xffffff);
    const fog = scene.fog;
    const plain = new THREE.MeshStandardMaterial();
    const a = caster(plain);
    const b = caster(new THREE.MeshStandardMaterial()); // same inputs and kind as `a`: compiled once
    const notCasting = new THREE.Mesh(new THREE.BoxGeometry(), plain);
    const root = new THREE.Group();
    root.add(a, b, notCasting);
    const progs = w.compile(root, cam, scene);
    expect(calls).toHaveLength(1);
    const seen = calls[0];
    expect(seen.target).toBeInstanceOf(THREE.WebGLRenderTarget);
    expect(seen.clipping).toBe(0);
    expect(seen.fog).toBeNull();
    expect(seen.materials).toHaveLength(1);
    expect(seen.materials[0][0]).toBeInstanceOf(THREE.MeshDepthMaterial);
    expect(seen.materials[0][0].side).toBe(THREE.BackSide);
    // restored
    expect(a.material).toBe(plain);
    expect(scene.fog).toBe(fog);
    expect(r.getRenderTarget()).toBeNull();
    expect(r.clippingPlanes).toHaveLength(1);
    expect(progs).toHaveLength(1);
    expect(w.stats).toEqual({ calls: 1, objects: 1, programs: 1 });
    // the stand-in is kept for these inputs (its programs stay alive)
    expect(w.standIn(depthInputs(plain, THREE.PCFShadowMap))).toBe(seen.materials[0][0]);
    w.dispose();
  });

  it('compiles a custom depth material once per input set the shadow pass writes onto it, then puts it back', () => {
    const { r, calls } = fakeRenderer();
    const w = new ShadowWarm(r);
    const custom = new THREE.MeshDepthMaterial();
    const map = new THREE.Texture();
    const textured = new THREE.MeshStandardMaterial({ map });
    textured.shadowSide = THREE.BackSide;
    const untextured = new THREE.MeshStandardMaterial();
    const c1 = caster(textured);
    const c2 = caster(untextured);
    const c3 = caster(new THREE.MeshStandardMaterial({ map: new THREE.Texture() })); // like c1: skipped
    c3.material = textured;
    for (const c of [c1, c2, c3]) c.customDepthMaterial = custom;
    const root = new THREE.Group();
    root.add(c1, c2, c3);
    const progs = w.compile(root, cam, new THREE.Scene());
    expect(calls).toHaveLength(2);
    expect(calls[0].materials[0][0]).toBe(custom);
    expect(calls[0].state[0][0].side).toBe(THREE.BackSide);
    expect(calls[0].state[0][0].map).not.toBeNull();
    expect(calls[0].state[0][0].map).not.toBe(map);
    expect(calls[1].state[0][0]).toEqual({ side: THREE.BackSide, map: null });
    expect(progs).toHaveLength(2);
    // the custom material and the casters as they were
    expect(custom.side).toBe(THREE.FrontSide);
    expect(custom.map).toBeNull();
    expect(c1.material).toBe(textured);
    expect(c2.material).toBe(untextured);
    w.dispose();
  });

  it('swaps an object listed twice only once', () => {
    const { r } = fakeRenderer();
    const w = new ShadowWarm(r);
    const plain = new THREE.MeshStandardMaterial();
    const a = caster(plain);
    const root = new THREE.Object3D();
    root.traverse = (cb) => {
      cb(a);
      cb(a);
    };
    w.compile(root, cam, new THREE.Scene());
    expect(a.material).toBe(plain);
    w.dispose();
  });

  it('uses placeholder maps of the same channel, never the caster textures', () => {
    const { r, calls } = fakeRenderer();
    const w = new ShadowWarm(r);
    const map = new THREE.Texture();
    const mesh = caster(new THREE.MeshStandardMaterial({ map, alphaTest: 0.5 }));
    w.compile(mesh, cam, new THREE.Scene());
    const d = calls[0].materials[0][0] as THREE.MeshDepthMaterial;
    expect(d.map).not.toBeNull();
    expect(d.map).not.toBe(map);
    expect(d.map?.channel).toBe(0);
    expect(d.alphaTest).toBeGreaterThan(0);
    w.dispose();
  });

  it('compiles a depth material per visible group material', () => {
    const { r, calls } = fakeRenderer();
    const w = new ShadowWarm(r);
    const map = new THREE.Texture();
    const hidden = new THREE.MeshStandardMaterial();
    hidden.visible = false;
    const mesh = caster([new THREE.MeshStandardMaterial({ map }), new THREE.MeshStandardMaterial(), hidden]);
    const before = mesh.material;
    w.compile(mesh, cam, new THREE.Scene());
    const list = calls[0].materials[0];
    expect(list).toHaveLength(2); // the invisible one is not drawn by the shadow pass
    expect((list[0] as THREE.MeshDepthMaterial).map).not.toBeNull();
    expect((list[1] as THREE.MeshDepthMaterial).map).toBeNull();
    expect(mesh.material).toBe(before);
    w.dispose();
  });

  it('does nothing with shadows off or without casters', () => {
    const off = fakeRenderer(false);
    expect(
      new ShadowWarm(off.r).compile(caster(new THREE.MeshStandardMaterial()), cam, new THREE.Scene()),
    ).toEqual([]);
    expect(off.calls).toHaveLength(0);
    const on = fakeRenderer();
    const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
    expect(new ShadowWarm(on.r).compile(m, cam, new THREE.Scene())).toEqual([]);
    expect(on.calls).toHaveLength(0);
  });

  it('restores the materials when the compile throws, and does not throw itself', () => {
    const { r } = fakeRenderer();
    (r as unknown as { compile: () => void }).compile = () => {
      throw new Error('lost context');
    };
    const w = new ShadowWarm(r);
    const mat = new THREE.MeshStandardMaterial();
    const mesh = caster(mat);
    const scene = new THREE.Scene();
    const fog = new THREE.Fog(0);
    scene.fog = fog;
    expect(w.compile(mesh, cam, scene)).toEqual([]);
    expect(mesh.material).toBe(mat);
    expect(scene.fog).toBe(fog);
  });
});
