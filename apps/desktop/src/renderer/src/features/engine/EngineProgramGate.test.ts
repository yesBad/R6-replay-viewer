import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GATE_CLIP, ProgramGate } from './EngineProgramGate';

type Item = { object: THREE.Object3D; material: THREE.Material };

/** A gate that gates every object and records what it compiles (never resolved). */
function gate() {
  const compiled: THREE.Object3D[][] = [];
  const g = new ProgramGate(
    () => true,
    (root) => {
      const objs: THREE.Object3D[] = [];
      root.traverse((o) => {
        objs.push(o);
      });
      compiled.push(objs);
      return new Promise(() => undefined);
    },
    () => new THREE.Object3D(),
  );
  const drawn = (items: Item[], bits = 0) => {
    const list = { opaque: [...items], transmissive: [] as Item[], transparent: [] as Item[] };
    g.filter(list, bits);
    g.flush();
    return list.opaque.map((i) => i.object);
  };
  return { g, compiled, drawn };
}

describe('unit 130: ProgramGate.hold', () => {
  it('held objects wait without a compile of the gate, and draw once a compile marks them linked', () => {
    const { g, compiled, drawn } = gate();
    const m = new THREE.MeshStandardMaterial();
    const geo = new THREE.BufferGeometry();
    const chunk = new THREE.Mesh(geo, m);
    const proxy = new THREE.Mesh(geo, m); // a compile stand-in of the same program
    g.hold([chunk], [0, GATE_CLIP]);
    expect(g.pending).toBe(1);
    expect(g.stats.pendingClip).toBe(1);
    expect(drawn([{ object: chunk, material: m }])).toEqual([]);
    expect(drawn([{ object: chunk, material: m }], GATE_CLIP)).toEqual([]);
    expect(compiled).toEqual([]);
    // the paced compile of the main key links: drawn in the main view, still held clipped
    g.markReady(proxy, 0);
    expect(g.pending).toBe(0);
    expect(drawn([{ object: chunk, material: m }])).toEqual([chunk]);
    expect(drawn([{ object: chunk, material: m }], GATE_CLIP)).toEqual([]);
    g.markReady(proxy, GATE_CLIP);
    expect(g.stats.pendingClip).toBe(0);
    expect(drawn([{ object: chunk, material: m }], GATE_CLIP)).toEqual([chunk]);
    expect(compiled).toEqual([]);
  });

  it('release hands what is still held back to the gate; linked and other kinds are untouched', () => {
    const { g, compiled, drawn } = gate();
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshStandardMaterial();
    const geo = new THREE.BufferGeometry();
    const ca = new THREE.Mesh(geo, a);
    const cb = new THREE.Mesh(geo, b);
    const inst = new THREE.InstancedMesh(geo, a, 2);
    g.markReady(cb, 0); // linked before: not held
    const release = g.hold([ca, cb], [0]);
    expect(g.pending).toBe(1);
    expect(drawn([{ object: cb, material: b }])).toEqual([cb]);
    // the same material as another kind is its own program: not held, compiled by the gate as before
    expect(drawn([{ object: inst, material: a }])).toEqual([]);
    expect(compiled).toEqual([[inst]]);
    expect(g.pending).toBe(2);
    release();
    release(); // once
    expect(g.pending).toBe(1);
    // back with the gate: compiled on its next draw
    expect(drawn([{ object: ca, material: a }])).toEqual([]);
    expect(compiled).toEqual([[inst], [ca]]);
  });

  it('a release after the link leaves it linked', () => {
    const { g, drawn } = gate();
    const m = new THREE.MeshStandardMaterial();
    const c = new THREE.Mesh(new THREE.BufferGeometry(), m);
    const release = g.hold([c], [0]);
    g.markReady(c, 0);
    release();
    expect(g.pending).toBe(0);
    expect(drawn([{ object: c, material: m }])).toEqual([c]);
  });

  it('holds nothing while the gate is off', () => {
    const { g } = gate();
    g.enabled = false;
    g.hold([new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial())], [0]);
    expect(g.stats.pending).toBe(0);
  });
});
