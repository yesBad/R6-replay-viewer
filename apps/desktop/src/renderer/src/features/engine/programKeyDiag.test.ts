import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { applyLightingHook } from './lightingShader';
import { countKeysOf, guarded, programKeyCalls, startKeyDiag, stopKeyDiag } from './programKeyDiag';

afterEach(() => {
  stopKeyDiag();
  programKeyCalls.names = null;
});

/** A renderer stand-in: per-material properties, and a draw that derives the key when three would. */
function fakeRenderer() {
  const props = new WeakMap<object, Record<string, unknown>>();
  const r = {
    properties: {
      get(o: object) {
        let p = props.get(o);
        if (!p) {
          p = {};
          props.set(o, p);
        }
        return p;
      },
    },
    clippingPlanes: [] as THREE.Plane[],
    localClippingEnabled: false,
    outputColorSpace: THREE.SRGBColorSpace,
    toneMapping: THREE.ACESFilmicToneMapping,
    getRenderTarget: (): object | null => null,
    renderBufferDirect(_c: unknown, _s: unknown, _g: unknown, m: THREE.Material, o: THREE.Object3D) {
      // three's getProgram: the key, then the state it was derived for
      m.customProgramCacheKey();
      const p = r.properties.get(m);
      p.programs = new Map();
      p.instancing = (o as THREE.InstancedMesh).isInstancedMesh === true;
      p.skinning = false;
      p.batching = false;
      p.numClippingPlanes = r.clippingPlanes.length;
      const t = r.getRenderTarget();
      p.outputColorSpace = t ? THREE.LinearSRGBColorSpace : r.outputColorSpace;
      p.toneMapping = m.toneMapped && !t ? r.toneMapping : THREE.NoToneMapping;
    },
  };
  return r;
}

const draw = (r: ReturnType<typeof fakeRenderer>, m: THREE.Material, o: THREE.Object3D) =>
  (r as unknown as THREE.WebGLRenderer).renderBufferDirect(
    new THREE.PerspectiveCamera(),
    new THREE.Scene(),
    new THREE.BufferGeometry(),
    m,
    o,
    null as unknown as THREE.GeometryGroup,
  );

describe('program-key counter', () => {
  it('counts every material once per derivation, overrides and the lighting hook included', () => {
    const basic = new THREE.MeshBasicMaterial();
    const lit = new THREE.MeshStandardMaterial();
    lit.customProgramCacheKey = () => 'own';
    applyLightingHook(lit);
    const n0 = programKeyCalls.n;
    basic.customProgramCacheKey();
    expect(programKeyCalls.n - n0).toBe(1);
    // the hook wraps an override: one derivation, one count
    expect(lit.customProgramCacheKey()).toContain('own|');
    expect(programKeyCalls.n - n0).toBe(2);
    // a hooked material without an override reaches the prototype's counted method: still one
    const plain = new THREE.MeshStandardMaterial();
    applyLightingHook(plain);
    plain.customProgramCacheKey();
    expect(programKeyCalls.n - n0).toBe(3);
  });

  it('wraps an unlit override once (countKeysOf), nested calls count once', () => {
    const m = new THREE.MeshBasicMaterial();
    m.customProgramCacheKey = () => 'cap';
    const n0 = programKeyCalls.n;
    m.customProgramCacheKey();
    expect(programKeyCalls.n).toBe(n0);
    countKeysOf(m);
    const wrapped = m.customProgramCacheKey;
    countKeysOf(m);
    expect(m.customProgramCacheKey).toBe(wrapped);
    expect(m.customProgramCacheKey()).toBe('cap');
    expect(programKeyCalls.n - n0).toBe(1);
    const outer = guarded(function (this: THREE.Material) {
      return `${m.customProgramCacheKey()}+`;
    });
    expect(outer.call(m)).toBe('cap+');
    expect(programKeyCalls.n - n0).toBe(2);
  });

  it('records why: new, version, object kind, clipping, output, compile', () => {
    const r = fakeRenderer();
    const scene = new THREE.Scene();
    const m = new THREE.MeshStandardMaterial({ name: 'wall' });
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), m);
    const inst = new THREE.InstancedMesh(new THREE.BufferGeometry(), m, 2);
    scene.add(mesh, inst);
    programKeyCalls.names = new Map();
    startKeyDiag(r as unknown as THREE.WebGLRenderer, scene);
    draw(r, m, mesh); // new
    draw(r, m, inst); // inst
    m.needsUpdate = true;
    draw(r, m, inst); // version
    r.getRenderTarget = () => ({});
    draw(r, m, inst); // out (linear target, no tone mapping)
    r.getRenderTarget = () => null;
    r.clippingPlanes = [new THREE.Plane()];
    draw(r, m, inst); // clip
    m.customProgramCacheKey(); // outside a draw: renderer.compile
    const reasons = [...(programKeyCalls.names?.keys() ?? [])].map((k) => k.split('|')[3].split('@')[0]);
    expect(reasons).toEqual(['new', 'inst', 'version', 'out', 'clip', 'compile']);
    stopKeyDiag();
    // the renderer's own draw is back
    expect(Object.hasOwn(r, 'renderBufferDirect')).toBe(true);
    expect(r.renderBufferDirect.name).toBe('renderBufferDirect');
  });
});
