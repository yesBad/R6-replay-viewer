import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  addPrepass,
  foliagePrepassFlags,
  PREPASS_ALPHA_MARGIN,
  PREPASS_CHUNKS,
  PREPASS_CUTOUT,
  PREPASS_INSTANCED,
  PREPASS_LAYER,
  prepassMaterial,
  setFoliagePrepass,
} from './foliagePrepass';

function cutout(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ map: new THREE.Texture(), side: THREE.DoubleSide });
  m.alphaTest = 0.5;
  m.alphaToCoverage = true;
  m.userData.r6UvA = { value: [2, 2, 0.5, 0] };
  return m;
}

describe('foliage depth pre-pass', () => {
  it('only for opaque cut-outs with a map', () => {
    expect(prepassMaterial(new THREE.MeshStandardMaterial({ map: new THREE.Texture() }))).toBeNull();
    const noMap = new THREE.MeshStandardMaterial();
    noMap.alphaTest = 0.5;
    expect(prepassMaterial(noMap)).toBeNull();
    const glass = cutout();
    glass.transparent = true;
    expect(prepassMaterial(glass)).toBeNull();
    const src = cutout();
    const pm = prepassMaterial(src);
    expect(pm).not.toBeNull();
    expect(prepassMaterial(src)).toBe(pm);
    expect(pm?.colorWrite).toBe(false);
    expect(pm?.alphaToCoverage).toBe(false);
    expect(pm?.side).toBe(THREE.DoubleSide);
    expect(pm?.alphaTest).toBe(0.5);
    // pushed back, so the real draw of the same surface passes its depth test
    expect(pm?.polygonOffset).toBe(true);
    expect(pm?.polygonOffsetFactor).toBeGreaterThan(0);
  });

  it('writes depth only past the full-coverage alpha, with the real UV transform', () => {
    const src = cutout();
    const pm = prepassMaterial(src) as THREE.MeshBasicMaterial;
    const sh = {
      vertexShader: '#include <common>\nvoid main() {\n#include <uv_vertex>\n}',
      fragmentShader: 'void main() {\n#include <alphatest_fragment>\n}',
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    pm.onBeforeCompile(sh as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(sh.uniforms.r6UvA).toBe(src.userData.r6UvA);
    expect(sh.vertexShader).toContain('vMapUv = vMapUv * r6UvA.xy + r6UvA.zw;');
    expect(sh.fragmentShader).toContain(
      `alphaTest + fwidth( diffuseColor.a ) + ${PREPASS_ALPHA_MARGIN.toFixed(3)}`,
    );
    expect(sh.fragmentShader).not.toContain('alphatest_fragment');
  });

  it('a child that shares the instance buffer, draws the parent count first, and follows the switch', () => {
    const im = new THREE.InstancedMesh(new THREE.PlaneGeometry(), cutout(), 4);
    im.name = 'inst:p1:l0:s0';
    const kid = addPrepass(im) as THREE.InstancedMesh;
    expect(kid.parent).toBe(im);
    expect(kid.instanceMatrix).toBe(im.instanceMatrix);
    expect(kid.geometry).toBe(im.geometry);
    expect(kid.renderOrder).toBe(im.renderOrder - 1);
    expect(kid.castShadow).toBe(false);
    expect(kid.layers.mask).toBe(1 << PREPASS_LAYER); // the main camera's alone
    im.count = 3;
    kid.onBeforeRender(
      {} as THREE.WebGLRenderer,
      {} as THREE.Scene,
      {} as THREE.Camera,
      kid.geometry,
      kid.material as THREE.Material,
      null as unknown as THREE.Group,
    );
    expect(kid.count).toBe(3);
    const was = foliagePrepassFlags.mode;
    setFoliagePrepass(1);
    expect(kid.visible).toBe(true);
    setFoliagePrepass(0);
    expect(kid.visible).toBe(false);
    // plain opaque surfaces get a shared depth-only child too, shown with their own bit
    const solid = addPrepass(
      new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial()),
    ) as THREE.Mesh;
    expect(solid.material).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect((solid.material as THREE.MeshBasicMaterial).colorWrite).toBe(false);
    expect(solid.visible).toBe(false);
    setFoliagePrepass(PREPASS_CUTOUT | PREPASS_INSTANCED);
    expect(solid.visible).toBe(false);
    expect(kid.visible).toBe(true);
    setFoliagePrepass(PREPASS_CHUNKS);
    expect(solid.visible).toBe(true);
    expect(kid.visible).toBe(false);
    setFoliagePrepass(was);
    const glass = new THREE.MeshStandardMaterial({ transparent: true });
    expect(addPrepass(new THREE.Mesh(new THREE.PlaneGeometry(), glass))).toBeNull();
  });
});
