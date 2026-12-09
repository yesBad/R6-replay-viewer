import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SceneWarm } from './EngineSceneWarm';
import { resetWarmups, setWarmupLoading } from './warmups';

/** A scene with a world (map + one more root) and a viewmodel; every mesh has its own material. */
function setup(fail?: 'throw' | 'reject') {
  const scene = new THREE.Scene();
  const world = new THREE.Group();
  scene.add(world);
  const map = new THREE.Group();
  const ops = new THREE.Group();
  ops.name = 'characters';
  world.add(map, ops);
  const vm = new THREE.Group();
  vm.name = 'viewmodel';
  scene.add(vm);
  const mesh = (parent: THREE.Object3D) => {
    const m = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    parent.add(m);
    return m;
  };
  for (let i = 0; i < 20; i++) mesh(map);
  for (let i = 0; i < 3; i++) mesh(ops);
  mesh(vm);
  const calls: { which: string; n: number; pending: number }[] = [];
  let self: SceneWarm | undefined;
  const compile = vi.fn((root: THREE.Object3D, which: 'both' | 'plain' | 'clip') => {
    let n = 0;
    root.traverse(() => {
      n++;
    });
    calls.push({ which, n, pending: self?.pending ?? -1 });
    if (fail === 'throw') throw new Error('lost context');
    return fail === 'reject' ? Promise.reject(new Error('link')) : Promise.resolve();
  });
  const renderer = {
    info: { programs: [] },
    properties: { get: () => ({}) },
    initTexture: vi.fn(),
  } as unknown as THREE.WebGLRenderer;
  const handOff = vi.fn();
  const warm = new SceneWarm(renderer, scene, world, () => map, compile, handOff);
  self = warm;
  const sum = (which: string) => calls.filter((c) => c.which === which).reduce((a, c) => a + c.n, 0);
  return { warm, map, ops, mesh, calls, sum, handOff };
}

describe('SceneWarm (unit 94)', () => {
  beforeEach(() => setWarmupLoading(true));
  afterEach(() => resetWarmups());

  it('compiles the whole world and the viewmodel for the main view, the map counted on its own', async () => {
    const { warm, sum } = setup();
    await warm.sweep();
    expect(sum('plain')).toBe(24);
    expect(warm.stats).toMatchObject({ sweeps: 1, map: 20, world: 3, viewmodel: 1 });
    expect(warm.stats.byRoot).toEqual({ map: 20, characters: 3 });
  });

  it('holds the clipped queue until the sweep, then compiles it with the whole world, once each', async () => {
    const { warm, map, sum, calls } = setup();
    warm.queueClip(map.children);
    warm.queueClip(map.children.slice(0, 5));
    await Promise.resolve();
    expect(sum('clip')).toBe(0);
    expect(warm.clipPending).toBe(20);
    await warm.sweep();
    // the map's 20 (queued and swept: once) and the 3 operators; not the viewmodel
    expect(sum('clip')).toBe(23);
    // 16 per batch
    expect(calls.filter((c) => c.which === 'clip').map((c) => c.n)).toEqual([16, 7]);
    expect(warm.clipPending).toBe(0);
    expect(warm.stats.clip).toBe(23);
  });

  it('compiles clipped work queued after the sweep at once, and counts it until linked', async () => {
    const { warm, ops, sum } = setup();
    await warm.sweep();
    const before = sum('clip');
    warm.queueClip(ops.children);
    expect(warm.clipPending).toBe(3);
    await new Promise((r) => setTimeout(r, 5));
    expect(sum('clip')).toBe(before + 3);
    expect(warm.clipPending).toBe(0);
  });

  it('hands what is left to the program gate when the loading screen goes, without disposed objects', async () => {
    const { warm, map, ops, handOff, sum } = setup();
    warm.queueClip([...map.children.slice(0, 2), ...ops.children]);
    ops.remove(ops.children[0]);
    warm.close();
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(handOff.mock.calls[0][0]).toHaveLength(4);
    expect(warm.clipPending).toBe(0);
    expect(warm.stats.handedOff).toBe(4);
    // closed: the next load's work waits for its sweep again
    await warm.sweep();
    warm.close();
    const before = sum('clip');
    warm.queueClip(map.children.slice(0, 1));
    await new Promise((r) => setTimeout(r, 5));
    expect(sum('clip')).toBe(before);
    expect(warm.clipPending).toBe(1);
  });

  it('without a loading screen, or with no sweep coming, hands clipped work over at once', async () => {
    const { warm, map, ops, handOff, sum } = setup();
    setWarmupLoading(false);
    warm.queueClip(map.children.slice(0, 2));
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(warm.clipPending).toBe(0);
    setWarmupLoading(true);
    warm.queueClip(ops.children);
    expect(warm.clipPending).toBe(3);
    warm.release(); // lost context: no sweep this load
    expect(handOff).toHaveBeenCalledTimes(2);
    warm.queueClip(map.children.slice(2, 3));
    expect(handOff).toHaveBeenCalledTimes(3);
    expect(warm.clipPending).toBe(0);
    expect(sum('clip')).toBe(0);
  });

  it('stops a sweep for good when disposed, without handing anything over', async () => {
    const { warm, map, handOff, calls } = setup();
    warm.queueClip(map.children);
    const p = warm.sweep();
    warm.dispose();
    await p;
    expect(calls.filter((c) => c.which === 'clip')).toHaveLength(0);
    expect(handOff).not.toHaveBeenCalled();
    expect(warm.clipPending).toBe(0);
  });

  it('counts what the sweep has left before its clipped step as batches link, nothing once done', async () => {
    const { warm, calls } = setup();
    expect(warm.pending).toBe(0);
    const p = warm.sweep();
    // the world's 3, the viewmodel's 1 and the map's 20 (no textures to upload): the first batch is out
    expect(warm.pending).toBe(24);
    await p;
    expect(calls.map((c) => [c.which, c.pending])).toEqual([
      ['plain', 24],
      ['plain', 20],
      ['plain', 20],
      // the clipped step counts as the `clip` warm-up: the sweep is one item until it ends
      ['clip', 1],
      ['clip', 1],
    ]);
    expect(warm.pending).toBe(0);
  });

  it('a sweep asked for while one runs runs once more after it', async () => {
    const { warm } = setup();
    const a = warm.sweep();
    const b = warm.sweep();
    expect(b).toBe(a);
    await a;
    expect(warm.stats.sweeps).toBe(2);
  });

  it('stops a sweep when the loading screen goes, and a sweep asked for after that still runs', async () => {
    const { warm, map, calls, handOff } = setup();
    warm.queueClip(map.children);
    const first = warm.sweep();
    warm.close();
    expect(warm.pending).toBe(0);
    await first;
    // stopped before the clipped step: the queue went to the program gate instead
    expect(calls.filter((c) => c.which === 'clip')).toHaveLength(0);
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(warm.stats.programsPlain).toBe(0);
    const before = warm.stats.sweeps;
    const again = warm.sweep();
    expect(again).not.toBe(first);
    await again;
    expect(warm.stats.sweeps).toBe(before + 1);
  });

  it('a compile that throws or rejects does not stop the sweep (built on first draw instead)', async () => {
    for (const fail of ['throw', 'reject'] as const) {
      const { warm, map } = setup(fail);
      warm.queueClip(map.children);
      await expect(warm.sweep()).resolves.toBeUndefined();
      expect(warm.clipPending).toBe(0);
    }
  });
});
