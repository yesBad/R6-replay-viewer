import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ProgramKeep } from './EngineProgramKeep';

interface P {
  id: number;
  cacheKey: string;
  usedTimes: number;
  destroyed?: boolean;
}

/** The parts of WebGLRenderer ProgramKeep touches: a program list, material properties, dispose release. */
function fakeRenderer() {
  const programs: P[] = [];
  const props = new WeakMap<object, { programs?: Map<string, P> }>();
  const get = (m: object) => {
    let p = props.get(m);
    if (!p) {
      p = {};
      props.set(m, p);
    }
    return p;
  };
  const release = (e: { target: THREE.Material }) => {
    const m = e.target;
    m.removeEventListener('dispose', release as never);
    for (const p of get(m).programs?.values() ?? []) {
      if (--p.usedTimes === 0) {
        programs.splice(programs.indexOf(p), 1);
        p.destroyed = true;
      }
    }
    props.delete(m);
  };
  let nextId = 0;
  /** A material compiled with key `k` (reuses the program like three's acquireProgram). */
  const use = (k: string) => {
    let p = programs.find((x) => x.cacheKey === k);
    if (p) p.usedTimes++;
    else {
      p = { id: nextId++, cacheKey: k, usedTimes: 1 };
      programs.push(p);
    }
    const m = new THREE.Material();
    get(m).programs = new Map([[k, p]]);
    m.addEventListener('dispose', release as never);
    return { m, p };
  };
  const renderer = {
    info: { programs },
    properties: { get },
    compile(o: THREE.Object3D) {
      const m = (o as THREE.Mesh).material as THREE.Material;
      get(m).programs = new Map();
      m.addEventListener('dispose', release as never);
    },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, programs, use };
}

describe('ProgramKeep', () => {
  it('keeps a program alive after its last material is disposed and hands it to the next one', () => {
    const f = fakeRenderer();
    const keep = new ProgramKeep(f.renderer, 2);
    const a = f.use('weapon');
    keep.tick();
    a.m.dispose();
    expect(a.p.destroyed).toBeUndefined();
    expect(f.programs).toContain(a.p);
    const b = f.use('weapon');
    expect(b.p).toBe(a.p);
  });

  it('releases the oldest idle programs beyond maxIdle, and everything when switched off', () => {
    const f = fakeRenderer();
    const keep = new ProgramKeep(f.renderer, 1);
    const ms = ['a', 'b', 'c'].map((k) => f.use(k));
    keep.tick();
    for (const x of ms) x.m.dispose();
    for (let i = 0; i < 30; i++) keep.tick();
    expect(keep.stats.released).toBe(2);
    expect(f.programs.length).toBe(1);
    const live = f.use('x');
    keep.tick();
    keep.setEnabled(false);
    expect(f.programs).toEqual([live.p]);
    expect(live.p.usedTimes).toBe(1);
  });
});
