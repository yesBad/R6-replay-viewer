import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { type ChunkRt, MapCuller } from './culling';

function chunk(category: ChunkRt['category']): ChunkRt {
  return { mesh: new THREE.Mesh(), category, cell: -1, sphere: [0, 0, 0, 5], minZ: -1 };
}

describe('MapCuller backdrop', () => {
  it('hides the backdrop category under the overhead (hideBackdrop), not otherwise or in the all pass', () => {
    const main = chunk('main');
    const back = chunk('backdrop');
    const culler = new MapCuller([], [], [main, back]);
    const camera = new THREE.OrthographicCamera(-20, 20, 20, -20, 0.1, 500);
    camera.position.set(0, 0, 50);
    camera.lookAt(0, 0, 0);
    const root = new THREE.Group();
    const view = { camera, root, clipZ: 1.6, maxDrawDistance: 600, lodBias: 1, showBreakables: true };
    culler.update(view);
    expect(back.mesh.visible).toBe(true);
    // the flag alone changes the view: re-culled
    expect(culler.update({ ...view, hideBackdrop: true })).toBe(true);
    expect(back.mesh.visible).toBe(false);
    expect(main.mesh.visible).toBe(true);
    culler.update({ ...view, hideBackdrop: true, all: true });
    expect(back.mesh.visible).toBe(true);
  });
});

describe('MapCuller draw distance', () => {
  it('is horizontal for an ortho (top-down) camera: a high overhead eye keeps the map', () => {
    const near = chunk('main');
    const far = chunk('main');
    far.sphere = [700, 0, 0, 5];
    const culler = new MapCuller([], [], [near, far]);
    const ortho = new THREE.OrthographicCamera(-800, 800, 800, -800, 0.1, 2000);
    ortho.position.set(0, 0, 900);
    ortho.lookAt(0, 0, 0);
    const root = new THREE.Group();
    const view = {
      camera: ortho,
      root,
      clipZ: Infinity,
      maxDrawDistance: 600,
      lodBias: 1,
      showBreakables: true,
    };
    culler.update(view);
    expect(near.mesh.visible).toBe(true);
    expect(far.mesh.visible).toBe(false);
    // a perspective camera as high keeps the 3D distance
    const persp = new THREE.PerspectiveCamera(60, 1, 0.1, 2000);
    persp.position.set(0, 0, 900);
    persp.lookAt(0, 0, 0);
    culler.update({ ...view, camera: persp });
    expect(near.mesh.visible).toBe(false);
  });
});
