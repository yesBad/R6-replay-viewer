import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BIND_TIMEOUT_MS, BindCompile, freshItems, type PaceKey } from './bindWarm';

const geo = () => new THREE.BoxGeometry();

describe('freshItems', () => {
  it('keeps one item per (material, mesh shape) among materials without a program', () => {
    const a = new THREE.MeshStandardMaterial();
    const b = new THREE.MeshStandardMaterial();
    const c = new THREE.MeshStandardMaterial();
    const g = geo();
    const items = [
      { mesh: new THREE.Mesh(g, a), material: a },
      { mesh: new THREE.Mesh(g, a), material: a }, // same shape: dropped
      { mesh: new THREE.InstancedMesh(g, a, 2), material: a }, // another shape: kept
      { mesh: new THREE.Mesh(g, b), material: b }, // compiled before: dropped
      { mesh: new THREE.Mesh(g, c), material: c },
    ];
    const asked: THREE.Material[] = [];
    const out = freshItems(items, (m) => {
      asked.push(m);
      return m === b;
    });
    expect(out.map((it) => [it.material, (it.mesh as THREE.InstancedMesh).isInstancedMesh === true])).toEqual(
      [
        [a, false],
        [a, true],
        [c, false],
      ],
    );
    // asked once per material
    expect(asked).toEqual([a, b, c]);
  });
});

/** A bind compile whose compiles resolve when the test says so. */
function binder() {
  const calls: { items: readonly unknown[]; key: PaceKey; done: () => void }[] = [];
  const holds: { objects: readonly THREE.Object3D[]; released: number }[] = [];
  const p = new BindCompile({
    compile: (items, key) =>
      new Promise<void>((resolve) => {
        calls.push({ items, key, done: resolve });
      }),
    hold: (objects) => {
      const h = { objects, released: 0 };
      holds.push(h);
      return () => {
        h.released++;
      };
    },
  });
  return { p, calls, holds };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('BindCompile', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds the chunks, compiles the main-view key, then the clipped key, then releases', async () => {
    const { p, calls, holds } = binder();
    const m = new THREE.MeshStandardMaterial();
    const items = [
      { mesh: new THREE.Mesh(geo(), m), material: m },
      { mesh: new THREE.InstancedMesh(geo(), m, 2), material: m },
    ];
    const chunk = new THREE.Mesh(geo(), m);
    let done = false;
    void p.start(items, [chunk], true).then(() => {
      done = true;
    });
    expect(holds).toHaveLength(1);
    expect(holds[0].objects).toEqual([chunk]);
    expect(p.running).toBe(true);
    expect(calls.map((c) => [c.items, c.key])).toEqual([[items, 'plain']]);
    calls[0].done();
    await flush();
    expect(calls.map((c) => c.key)).toEqual(['plain', 'clip']);
    expect(holds[0].released).toBe(0);
    calls[1].done();
    await flush();
    expect(holds[0].released).toBe(1);
    expect(done).toBe(true);
    expect(p.running).toBe(false);
    expect(p.stats).toMatchObject({ items: 2, keys: 2, timeouts: 0 });
    expect(p.stats.ms).toBeGreaterThanOrEqual(0);
  });

  it('without clipped keys, only the main view', async () => {
    const { p, calls, holds } = binder();
    const m = new THREE.MeshStandardMaterial();
    const done = p.start([{ mesh: new THREE.Mesh(geo(), m), material: m }], [], false);
    calls[0].done();
    await done;
    expect(calls.map((c) => c.key)).toEqual(['plain']);
    expect(holds[0].released).toBe(1);
  });

  it('a new start or a cancel ends the last one: holds released, a late link ignored', async () => {
    const { p, calls, holds } = binder();
    const m = new THREE.MeshStandardMaterial();
    const item = { mesh: new THREE.Mesh(geo(), m), material: m };
    let first = false;
    void p.start([item], [], true).then(() => {
      first = true;
    });
    void p.start([item], [], false);
    await flush();
    expect(first).toBe(true);
    expect(holds[0].released).toBe(1);
    expect(holds[1].released).toBe(0);
    calls[0].done(); // the old start's compile links late: no clipped key for it
    await flush();
    expect(calls).toHaveLength(2);
    expect(p.stats.keys).toBe(0);
    p.cancel();
    expect(holds[1].released).toBe(1);
    calls[1].done();
    await flush();
    expect(calls).toHaveLength(2);
    expect(holds[1].released).toBe(1);
  });

  it('nothing to compile: no hold, resolved at once', async () => {
    const { p, holds } = binder();
    await p.start([], [new THREE.Mesh(geo())], true);
    expect(holds).toHaveLength(0);
  });

  it('a compile that never links stops holding after the timeout (the gate compiles the rest)', async () => {
    vi.useFakeTimers();
    const { p, calls, holds } = binder();
    const m = new THREE.MeshStandardMaterial();
    let done = false;
    void p.start([{ mesh: new THREE.Mesh(geo(), m), material: m }], [], true).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(BIND_TIMEOUT_MS + 1);
    expect(done).toBe(true);
    expect(holds[0].released).toBe(1);
    expect(p.stats.timeouts).toBe(1);
    expect(calls).toHaveLength(1);
  });

  it('a compile that throws counts as settled', async () => {
    const released: number[] = [];
    let n = 0;
    const p = new BindCompile({
      compile: () => {
        n++;
        throw new Error('lost context');
      },
      hold: () => () => {
        released.push(1);
      },
    });
    const m = new THREE.MeshStandardMaterial();
    await p.start([{ mesh: new THREE.Mesh(geo(), m), material: m }], [], true);
    expect(n).toBe(2);
    expect(released).toHaveLength(1);
  });
});
