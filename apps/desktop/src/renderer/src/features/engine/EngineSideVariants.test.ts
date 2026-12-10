import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { installSideVariants, makeSideVariant, SideVariants, sideVariantFlags } from './EngineSideVariants';

const NO_GROUP = null as unknown as THREE.GeometryGroup;

/** three's `renderObject` for a transparent double-sided material: back pass, front pass, `needsUpdate` each. */
function drawPair(
  r: THREE.WebGLRenderer,
  scene: THREE.Scene,
  material: THREE.Material,
  object: THREE.Object3D,
) {
  const g = new THREE.BufferGeometry();
  const cam = new THREE.PerspectiveCamera();
  material.side = THREE.BackSide;
  material.needsUpdate = true;
  r.renderBufferDirect(cam, scene, g, material, object, NO_GROUP);
  material.side = THREE.FrontSide;
  material.needsUpdate = true;
  r.renderBufferDirect(cam, scene, g, material, object, NO_GROUP);
  material.side = THREE.DoubleSide;
}

function setup(transparent: THREE.Material[]) {
  const seen: { material: THREE.Material; side: THREE.Side; version: number }[] = [];
  const list = { transparent: transparent.map((material) => ({ material })), finish: () => {} };
  const r = {
    renderLists: { get: () => list },
    renderBufferDirect: (_c: unknown, _s: unknown, _g: unknown, m: THREE.Material) =>
      seen.push({ material: m, side: m.side, version: m.version }),
  } as unknown as THREE.WebGLRenderer;
  const sides = new SideVariants();
  const off = installSideVariants(r, sides);
  /** A new render: three finishes its list before any of its draws. */
  const render = () => r.renderLists.get(new THREE.Scene(), 0).finish();
  return { r, seen, sides, off, render, list };
}

afterEach(() => {
  sideVariantFlags.on = true;
});

describe('per-side variants', () => {
  it('draw the two passes through two stable variants, in the same order and sides', () => {
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide, name: 'lens' });
    const { r, seen, sides, render } = setup([glass]);
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh();
    for (let f = 0; f < 3; f++) {
      render();
      drawPair(r, scene, glass, mesh);
    }
    expect(seen.length).toBe(6);
    const back = seen[0].material;
    const front = seen[1].material;
    expect(back).not.toBe(glass);
    expect(front).not.toBe(back);
    expect(Object.getPrototypeOf(back)).toBe(glass);
    expect(seen.map((s) => s.side)).toEqual([1, 0, 1, 0, 1, 0]);
    // the same two variants every frame, each with a version that does not move (no program re-derivation)
    for (let i = 0; i < 6; i += 2) {
      expect(seen[i].material).toBe(back);
      expect(seen[i + 1].material).toBe(front);
    }
    expect(new Set(seen.map((s) => s.version)).size).toBe(1);
    expect(back.id).not.toBe(glass.id);
    expect(back.name).toBe('lens');
    expect(sides.stats.variants).toBe(2);
    expect(sides.stats.redirected).toBe(6);
    // a real needsUpdate still reaches the variants
    glass.needsUpdate = true;
    render();
    drawPair(r, scene, glass, mesh);
    expect(seen[6].version).toBe(seen[0].version + 1);
    expect(seen[7].version).toBe(seen[0].version + 1);
    // the original's side is restored by three, the variants keep theirs
    expect(glass.side).toBe(THREE.DoubleSide);
    expect(back.side).toBe(THREE.BackSide);
  });

  it('also in renders of a root object (the minimap tiles render the map root, not a scene)', () => {
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    const { r, seen, render } = setup([glass]);
    render();
    drawPair(r, new THREE.Group() as unknown as THREE.Scene, glass, new THREE.Mesh());
    expect(seen.map((s) => s.material === glass)).toEqual([false, false]);
  });

  it('one pair of variants per object kind', () => {
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    const { r, seen, render } = setup([glass]);
    const scene = new THREE.Scene();
    render();
    drawPair(r, scene, glass, new THREE.Mesh());
    drawPair(r, scene, glass, new THREE.InstancedMesh(new THREE.BufferGeometry(), glass, 1));
    expect(new Set(seen.map((s) => s.material)).size).toBe(4);
  });

  it('leaves alone: materials not in the transparent list as double-sided, single-pass, shader materials, the switch off', () => {
    const notListed = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    const single = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    single.forceSinglePass = true;
    const shader = new THREE.ShaderMaterial({ transparent: true, side: THREE.DoubleSide });
    const { r, seen, render, off } = setup([single, shader]);
    const scene = new THREE.Scene();
    render();
    drawPair(r, scene, notListed, new THREE.Mesh());
    drawPair(r, scene, shader, new THREE.Mesh());
    expect(seen.every((s) => s.material === notListed || s.material === shader)).toBe(true);
    // shadow passes (no scene) and the switch off
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    const two = setup([glass]);
    two.render();
    sideVariantFlags.on = false;
    drawPair(two.r, scene, glass, new THREE.Mesh());
    expect(two.seen.every((s) => s.material === glass)).toBe(true);
    sideVariantFlags.on = true;
    glass.side = THREE.BackSide;
    two.r.renderBufferDirect(
      new THREE.Camera(),
      null as unknown as THREE.Scene,
      new THREE.BufferGeometry(),
      glass,
      new THREE.Mesh(),
      NO_GROUP,
    );
    glass.side = THREE.DoubleSide;
    expect(two.seen[2].material).toBe(glass);
    off();
  });

  it('variant version arithmetic and disposal', () => {
    const m = new THREE.MeshStandardMaterial();
    const rec = { bumps: 0 };
    const v = makeSideVariant(m, THREE.BackSide, rec);
    const v0 = v.version;
    m.needsUpdate = true;
    rec.bumps++;
    expect(v.version).toBe(v0);
    v.needsUpdate = true; // three never writes a variant; ignored
    expect(v.version).toBe(v0);
    expect(v.forceSinglePass).toBe(true);
    expect(m.forceSinglePass).toBe(false);
    // the original's dispose disposes the variants made by redirect
    const glass = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide });
    const { r, seen, render } = setup([glass]);
    render();
    drawPair(r, new THREE.Scene(), glass, new THREE.Mesh());
    let disposed = 0;
    seen[0].material.addEventListener('dispose', () => disposed++);
    seen[1].material.addEventListener('dispose', () => disposed++);
    glass.dispose();
    expect(disposed).toBe(2);
  });
});
