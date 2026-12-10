import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ClipWarm } from './EngineClipWarm';
import { GATE_CLIP, ProgramGate } from './EngineProgramGate';
import { clearProgramIds, primeProgramIds, programSort } from './EngineSort';
import { canvasAttributes } from './renderWrapFlags';

describe('unit 121: program sort with primed ids', () => {
  it('sorts as the lookups do, with one lookup per item', () => {
    const programs = new Map<THREE.Material, number>();
    let gets = 0;
    const renderer = {
      properties: {
        get: (m: THREE.Material) => {
          gets++;
          return { currentProgram: { id: programs.get(m) ?? 0 } };
        },
      },
    } as unknown as THREE.WebGLRenderer;
    const mats = Array.from({ length: 12 }, () => new THREE.MeshStandardMaterial());
    for (const [i, m] of mats.entries()) programs.set(m, [7, 3, 9][i % 3]);
    const items = () =>
      Array.from({ length: 60 }, (_, i) => ({
        groupOrder: 0,
        renderOrder: i % 5 === 0 ? -1 : 0,
        material: mats[(i * 7) % mats.length],
        z: (i * 37) % 11,
        id: i,
      }));
    const sort = programSort(renderer);
    const plain = items().sort(sort);
    const looked = gets;
    expect(looked).toBeGreaterThan(60);
    gets = 0;
    const primed = items();
    primeProgramIds(renderer, primed);
    expect(gets).toBe(60);
    primed.sort(sort);
    expect(gets).toBe(60);
    expect(primed.map((i) => i.id)).toEqual(plain.map((i) => i.id));
    // an item that now holds another material is looked up again
    const moved = primed.find((i) => i.renderOrder === 0) as (typeof primed)[number];
    moved.material = moved.material === mats[1] ? mats[2] : mats[1];
    gets = 0;
    primed.sort(sort);
    expect(gets).toBeGreaterThan(0);
    // cleared: every comparison looks up again
    clearProgramIds(primed);
    gets = 0;
    primed.sort(sort);
    expect(gets).toBeGreaterThan(0);
  });
});

/** A gate whose compile never resolves (pending stays pending) and that gates every object. */
function gate() {
  const g = new ProgramGate(
    () => true,
    () => new Promise(() => undefined),
    () => new THREE.Object3D(),
  );
  return g;
}

describe('unit 121: program gate pass memo', () => {
  it('passes and holds exactly as without the memo, and follows changes at a position', () => {
    for (const memo of [false, true]) {
      const g = gate();
      const a = new THREE.MeshStandardMaterial();
      const b = new THREE.MeshStandardMaterial();
      const geo = new THREE.BufferGeometry();
      const ready = new THREE.Mesh(geo, a);
      const inst = new THREE.InstancedMesh(geo, a, 2);
      g.markReady(ready, 0);
      const list = {
        opaque: [] as { object: THREE.Object3D; material: THREE.Material }[],
        transmissive: [],
        transparent: [],
      };
      const fill = (...xs: [THREE.Object3D, THREE.Material][]) => {
        list.opaque = xs.map(([object, material]) => ({ object, material }));
      };
      fill([ready, a], [inst, a]);
      g.filter(list, 0, memo);
      expect(list.opaque.map((i) => i.object)).toEqual([ready]);
      // the same list again: same result (the memo hit for position 0)
      fill([ready, a], [inst, a]);
      g.filter(list, 0, memo);
      expect(list.opaque.map((i) => i.object)).toEqual([ready]);
      // the same position, another material / render state / geometry: checked again (not ready)
      fill([ready, b]);
      g.filter(list, 0, memo);
      expect(list.opaque).toEqual([]);
      fill([ready, a]);
      g.filter(list, GATE_CLIP, memo);
      expect(list.opaque).toEqual([]);
      ready.geometry = new THREE.BufferGeometry();
      fill([ready, a]);
      g.filter(list, 0, memo);
      expect(list.opaque.map((i) => i.object)).toEqual([ready]);
      // instance colours added: another kind (not ready)
      g.markReady(inst, 0);
      fill([inst, a]);
      g.filter(list, 0, memo);
      expect(list.opaque.length).toBe(1);
      inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(6), 3);
      fill([inst, a]);
      g.filter(list, 0, memo);
      expect(list.opaque).toEqual([]);
      // morph targets added in place to the same geometry: another kind (not ready)
      fill([ready, a]);
      g.filter(list, 0, memo);
      expect(list.opaque.length).toBe(1);
      ready.geometry.morphAttributes.position = [new THREE.BufferAttribute(new Float32Array(3), 3)];
      fill([ready, a]);
      g.filter(list, 0, memo);
      expect(list.opaque).toEqual([]);
    }
  });
});

describe('unit 121: clip warm-up memo', () => {
  it('hands over the same new objects with and without the memo', () => {
    const run = (memo: boolean) => {
      const handed: THREE.Object3D[][] = [];
      const w = new ClipWarm({} as THREE.WebGLRenderer, new THREE.Scene(), (objs) => {
        handed.push(objs);
        return true;
      });
      w.memo = memo;
      const world = new THREE.Group();
      const m1 = new THREE.MeshStandardMaterial();
      const m2 = new THREE.MeshStandardMaterial();
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      const a = new THREE.Mesh(geo, m1);
      const b = new THREE.Mesh(geo, m1);
      const c = new THREE.Mesh(geo, [m1, m2]);
      world.add(a, b, c);
      const cam = new THREE.PerspectiveCamera();
      let t = 0;
      const tick = () => {
        t += 1000;
        w.tick(t, world, null, cam);
      };
      tick();
      tick(); // nothing new
      a.material = m2; // a new key
      tick();
      const inst = new THREE.InstancedMesh(geo, m1, 2);
      world.add(inst);
      tick();
      inst.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(6), 3);
      tick();
      w.reset();
      tick(); // everything again
      return handed.map((objs) => objs.map((o) => world.children.indexOf(o)));
    };
    const off = run(false);
    expect(run(true)).toEqual(off);
    expect(off).toEqual([[0, 2], [0], [3], [3], [0, 1, 2, 3]]);
  });
});

describe('unit 121: canvas attributes', () => {
  it('lean: no MSAA, depth or alpha; otherwise the previous context', () => {
    expect(canvasAttributes(true)).toEqual({ antialias: false, depth: false, alpha: false });
    expect(canvasAttributes(false)).toEqual({ antialias: true, depth: true, alpha: true });
  });
});
