/**
 * Hole / visibility shader inputs: the patch finds its anchors in three's own shaders, the element and
 * object state records have the layout the GLSL reads, and variants keep the base material's patching.
 */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { pieceMotion, pieceSeed } from './debris';
import { JAG, SURFACE_CLASS } from './edges';
import { HoleAtlas, surfaceFrame } from './holes';
import { compileProxies, DestructionGpu, ELEM_MODE, OBJ_TEXELS, patchDestructionShader } from './shader';

const lib = (name: 'standard' | 'physical' | 'depth' | 'basic' | 'lambert') => ({
  vertexShader: THREE.ShaderLib[name].vertexShader,
  fragmentShader: THREE.ShaderLib[name].fragmentShader,
  uniforms: {} as Record<string, THREE.IUniform>,
});

describe('patchDestructionShader', () => {
  const gpu = new DestructionGpu(4, 2);

  it.each(['standard', 'physical', 'basic', 'lambert'] as const)('patches three %s shaders', (name) => {
    const sh = lib(name);
    const r = patchDestructionShader(sh, gpu.uniforms);
    expect(r).toEqual({ vertex: true, fragment: true });
    expect(sh.vertexShader).toContain('r6DSetup');
    expect(sh.vertexShader).toContain('attribute float r6Elem');
    expect(sh.fragmentShader).toContain('discard');
    // the hole test runs after clipping, the rim colour after the albedo is known
    expect(sh.fragmentShader.indexOf('vR6DSurf')).toBeGreaterThan(
      sh.fragmentShader.indexOf('#include <common>'),
    );
    expect(sh.uniforms.r6DElem.value).toBe(gpu.uniforms.r6DElem.value);
    expect(sh.uniforms.r6DTime).toBe(gpu.uniforms.r6DTime);
  });

  it('patches the depth shader (shadow pass) without the rim colour', () => {
    const sh = lib('depth');
    expect(patchDestructionShader(sh, gpu.uniforms)).toEqual({ vertex: true, fragment: true });
  });

  it('leaves shaders without its anchors untouched', () => {
    const sh = {
      vertexShader: 'void main() { gl_Position = vec4(0.0); }',
      fragmentShader: 'x',
      uniforms: {},
    };
    expect(patchDestructionShader(sh, gpu.uniforms)).toEqual({ vertex: false, fragment: false });
    expect(sh.vertexShader).toBe('void main() { gl_Position = vec4(0.0); }');
  });
});

describe('DestructionGpu state records', () => {
  it('element record: [mode, tBreak, obj, fadeAt] [pivot, tLand] [v0, omega] [axis, fadeDur]', () => {
    const gpu = new DestructionGpu(3, 2);
    gpu.setElem(1, ELEM_MODE.rest, 1);
    expect([...gpu.elemRecord(1)]).toEqual([1, 0, 1, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
    const motion = pieceMotion({
      pivot: [1, 2, 3],
      half: [0.1, 0.1, 0.1],
      floorZ: 0,
      kind: 'glass',
      cause: 'bullet',
      dir: [1, 0, 0],
      seed: pieceSeed(1, 0),
    });
    gpu.setElem(2, ELEM_MODE.flying, 1, { tBreak: 42, pivot: [1, 2, 3], motion });
    const r = [...gpu.elemRecord(2)];
    expect(r.slice(0, 4)).toEqual([2, 42, 1, Math.fround(motion.fadeAt)]);
    expect(r.slice(4, 8)).toEqual([1, 2, 3, Math.fround(motion.tLand)]);
    expect(r.slice(8, 12)).toEqual([...motion.v0, motion.omega].map(Math.fround));
    expect(r.slice(12, 16)).toEqual([...motion.axis, motion.fadeDur].map(Math.fround));
    gpu.setElem(0, ELEM_MODE.hidden, 0);
    expect(gpu.elemRecord(0)[0]).toBe(0);
    gpu.setElem(99, ELEM_MODE.rest, 0); // out of range: ignored
  });

  it('object record: tile size / band / thickness, frame origin + 1/texel, u + tileX+1, v + tileY+1', () => {
    const gpu = new DestructionGpu(1, 2);
    const atlas = new HoleAtlas(256);
    const frame = surfaceFrame({ min: [-0.15, 4, 0], max: [0.15, 9.7, 3.1] });
    atlas.ensure(0, frame); // pushes the second tile off the origin
    const tile = atlas.ensure(1, frame);
    if (!tile) throw new Error('no tile');
    gpu.setObjTile(1, tile);
    const d = (gpu.uniforms.r6DObj.value as THREE.DataTexture).image.data as Float32Array;
    const rec = [...d.subarray(OBJ_TEXELS * 4, OBJ_TEXELS * 8)];
    const f32 = (xs: number[]) => xs.map(Math.fround);
    expect(rec.slice(0, 4)).toEqual(f32([tile.w, tile.h, tile.band, frame.thickness]));
    expect(rec.slice(4, 8)).toEqual(f32([...frame.origin, 1 / tile.texel]));
    expect(rec.slice(8, 12)).toEqual(f32([...frame.u, tile.x + 1]));
    expect(rec.slice(12, 16)).toEqual(f32([...frame.v, tile.y + 1]));
    expect(tile.x + tile.y).toBeGreaterThan(0);
    // unit 134: no blast, class 0 (wall); the spare texels stay zero
    expect(rec.slice(16, 32).every((x) => x === 0)).toBe(true);
    gpu.setObjTile(1, tile, { blast: [1.5, 2, 0.5, 1], cls: SURFACE_CLASS.ceiling });
    expect([...gpu.objRecord(1)].slice(16, 24)).toEqual([1.5, 2, 0.5, 1, 2, 0, 0, 0]);
    expect([...gpu.objRecord(1)].slice(0, 16)).toEqual(rec.slice(0, 16)); // the tile part is unchanged
    gpu.setObjTile(1, null);
    expect([...gpu.objRecord(1)].every((x) => x === 0)).toBe(true);
    expect(gpu.objRecord(1).byteOffset).toBe(OBJ_TEXELS * 16);
  });

  it('the hole edges switch is a uniform of the same programs (unit 134)', () => {
    const gpu = new DestructionGpu(1, 1);
    const base = new THREE.MeshStandardMaterial();
    const v = gpu.variant(base, 'holes', true);
    const key = (v.customProgramCacheKey as () => string)();
    expect(gpu.uniforms.r6DEdges.value).toBe(1);
    gpu.setEdges(false);
    expect(gpu.uniforms.r6DEdges.value).toBe(0);
    expect(gpu.variant(base, 'holes', true)).toBe(v);
    expect((v.customProgramCacheKey as () => string)()).toBe(key);
    const sh = lib('standard');
    patchDestructionShader(sh, gpu.uniforms);
    expect(sh.uniforms.r6DEdges).toBe(gpu.uniforms.r6DEdges);
    // both paths are compiled in: the jagged outline and the unit 35 noise
    expect(sh.fragmentShader).toContain('r6DJag( vR6DSurf');
    expect(sh.fragmentShader).toContain('vec2( 7.0, 2.5 )');
    // the constants come from ./edges.ts
    expect(sh.fragmentShader).toContain(`mix( ${JAG.ampMin}, ${JAG.ampMax}, g )`);
    expect(sh.vertexShader).toContain('vR6DBlast = r6DFetch( r6DObj, o * 8 + 4 )');
    // the depth pass cuts the same jagged outline, without the colours
    const depth = lib('depth');
    patchDestructionShader(depth, gpu.uniforms);
    expect(depth.fragmentShader).toContain('r6DJag( vR6DSurf');
    expect(depth.fragmentShader).not.toContain('r6face');
    gpu.dispose();
  });

  it('time uniform, atlas binding', () => {
    const gpu = new DestructionGpu(1, 1);
    gpu.setTime(12.5);
    expect(gpu.uniforms.r6DTime.value).toBe(12.5);
    const data = new Uint8Array(64 * 64 * 2);
    gpu.bindAtlas(data, 64);
    const tex = gpu.uniforms.r6DAtlas.value as THREE.DataTexture;
    expect(tex.image.data).toBe(data);
    expect(gpu.uniforms.r6DAtlasSize.value.toArray()).toEqual([64, 64]);
    gpu.bindAtlas(data, 64);
    expect(gpu.uniforms.r6DAtlas.value).toBe(tex); // same bytes: same texture
    gpu.dispose();
  });
});

describe('compileProxies', () => {
  it('one stand-in per material and program-relevant mesh shape, sharing the geometry', () => {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshStandardMaterial();
    const inst = new THREE.InstancedMesh(geom, a, 4);
    const shadowed = new THREE.Mesh(geom, a);
    shadowed.receiveShadow = true;
    const g = compileProxies([
      new THREE.Mesh(geom, a),
      new THREE.Mesh(geom, a),
      new THREE.Mesh(geom, b),
      inst,
      shadowed,
    ]);
    expect(g.children).toHaveLength(4);
    const p = g.children as THREE.Mesh[];
    expect(p.every((m) => m.geometry === geom)).toBe(true);
    expect(p.filter((m) => (m as THREE.InstancedMesh).isInstancedMesh)).toHaveLength(1);
    expect(p.filter((m) => m.receiveShadow)).toHaveLength(1);
  });
});

describe('DestructionGpu.variant', () => {
  it('holes variant: base defines and patching kept; procedural front-faced surfaces become double-sided', () => {
    const gpu = new DestructionGpu(1, 1);
    const base = new THREE.MeshStandardMaterial({ name: 'wall' });
    base.defines = { MAP_FOO: '' };
    const calls: string[] = [];
    base.onBeforeCompile = () => {
      calls.push('base');
    };
    base.customProgramCacheKey = () => 'unit37';
    const p = gpu.variant(base, 'holes', true) as THREE.MeshStandardMaterial;
    expect(gpu.variant(base, 'holes', true)).toBe(p);
    expect(p.side).toBe(THREE.DoubleSide);
    expect(p.defines).toEqual({ MAP_FOO: '', R6D_FRONT_ONLY: '' });
    expect(base.defines).toEqual({ MAP_FOO: '' });
    expect(p.customProgramCacheKey()).toBe('unit37|r6d-2HF');
    const sh = { ...lib('standard') };
    p.onBeforeCompile(sh as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(calls).toEqual(['base']);
    expect(sh.vertexShader).toContain('r6DSetup');
    expect(gpu.patchResult).toEqual({ vertex: true, fragment: true });

    // solid: vertex stage only — the hole test (and its discard) is compiled out, the side is kept
    const solid = gpu.variant(base, 'solid', true) as THREE.MeshStandardMaterial;
    expect(solid).not.toBe(p);
    expect(solid.side).toBe(THREE.FrontSide);
    expect(solid.defines).toEqual({ MAP_FOO: '', R6D_NO_HOLES: '' });
    expect(solid.customProgramCacheKey()).toBe('unit37|r6d-2S');
    const fs = { ...lib('standard') };
    solid.onBeforeCompile(
      fs as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    const holeBlock = fs.fragmentShader.slice(fs.fragmentShader.indexOf('#ifndef R6D_NO_HOLES'));
    expect(holeBlock.indexOf('discard')).toBeLessThan(holeBlock.indexOf('#endif'));

    // a map material at its sampler budget gives up one extra in the hole variant (the atlas), not when solid
    const full = new THREE.MeshStandardMaterial({ name: 'full' });
    full.defines = { R6_DETAIL: '', R6_HEIGHT_A_MAP: '' };
    full.userData.r6Samplers = {
      units: 9,
      keep: { heightA: true, heightB: false, emissiveMask: false, detailNormal: false, detail: true },
      sharedHeight: false,
    };
    expect(gpu.variant(full, 'holes').defines).toEqual({ R6_HEIGHT_A_MAP: '' });
    expect(gpu.variant(full, 'solid').defines).toEqual({
      R6_DETAIL: '',
      R6_HEIGHT_A_MAP: '',
      R6D_NO_HOLES: '',
    });
    expect(full.defines).toEqual({ R6_DETAIL: '', R6_HEIGHT_A_MAP: '' });

    const depthH = gpu.depthMaterial('holes');
    expect(depthH.defines).toMatchObject({ R6D_DEPTH: '' });
    expect(depthH.customProgramCacheKey()).toBe('|r6d-2-depthH');
    expect(gpu.depthMaterial('solid').defines).toMatchObject({ R6D_DEPTH: '', R6D_NO_HOLES: '' });
    gpu.dispose();
  });
});
