/** Unit 146: the renderer's `dispose` listeners on objects that outlive it are removed with it. */
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { LEDGER_METHODS, trackDisposeListeners, untracked } from './disposeLedger';

/** Like WebGLRenderer: methods defined in the constructor, one listener closure per renderer. */
class FakeRenderer {
  uploads = 0;
  render: (objs: THREE.EventDispatcher<object>[]) => void;
  compile: (objs: THREE.EventDispatcher<object>[]) => void;
  dispose: () => void;
  constructor() {
    const onDispose = (e: { target: THREE.EventDispatcher<object> }) => {
      (e.target as THREE.EventDispatcher<{ dispose: object }>).removeEventListener(
        'dispose',
        onDispose as never,
      );
    };
    const upload = (o: THREE.EventDispatcher<object>) => {
      const d = o as THREE.EventDispatcher<{ dispose: object }>;
      if (d.hasEventListener('dispose', onDispose as never)) return;
      d.addEventListener('dispose', onDispose as never);
      this.uploads++;
    };
    this.render = (objs) => {
      for (const o of objs) upload(o);
    };
    // nested: one renderer method calling another
    this.compile = (objs) => this.render(objs);
    this.dispose = () => undefined;
  }
}

const listeners = (o: THREE.EventDispatcher<object>): number =>
  (o as unknown as { _listeners?: Record<string, unknown[]> })._listeners?.dispose?.length ?? 0;

describe('trackDisposeListeners', () => {
  it('removes the listeners a renderer added to objects that outlive it', () => {
    const shared = new THREE.MeshBasicMaterial();
    const geo = new THREE.BufferGeometry();
    const r1 = new FakeRenderer();
    const l1 = trackDisposeListeners(r1);
    r1.render([shared, geo]);
    const tex = new THREE.Texture();
    r1.compile([tex]);
    expect(listeners(shared)).toBe(1);
    expect(l1.stats().targets).toBe(3);
    // a second renderer (the next open) after the first is disposed
    r1.dispose();
    expect(l1.release()).toBe(3);
    expect(listeners(tex)).toBe(0);
    expect(listeners(shared)).toBe(0);
    expect(listeners(geo)).toBe(0);
    const r2 = new FakeRenderer();
    const l2 = trackDisposeListeners(r2);
    r2.render([shared]);
    expect(listeners(shared)).toBe(1);
    expect(r2.uploads).toBe(1);
    l2.release();
    expect(listeners(shared)).toBe(0);
  });

  it('leaves listeners added outside the renderer alone', () => {
    const m = new THREE.MeshBasicMaterial();
    const app = () => undefined;
    m.addEventListener('dispose', app);
    const r = new FakeRenderer();
    const l = trackDisposeListeners(r);
    r.render([m]);
    // other event types inside a renderer call are not noted
    r.render = ((render) => (objs: THREE.EventDispatcher<object>[]) => {
      render(objs);
      m.addEventListener('change' as never, app);
    })(r.render);
    r.render([m]);
    expect(listeners(m)).toBe(2);
    l.release();
    expect(listeners(m)).toBe(1);
    expect(m.hasEventListener('dispose', app)).toBe(true);
    expect(m.hasEventListener('change' as never, app)).toBe(true);
  });

  it('notes engine code run under the ledger (draw-time caches) and nothing after release', () => {
    const m = new THREE.MeshBasicMaterial();
    const r = new FakeRenderer();
    const l = trackDisposeListeners(r);
    const cache = () => undefined;
    l.run(() => m.addEventListener('dispose', cache));
    expect(l.stats().targets).toBe(1);
    l.release();
    expect(m.hasEventListener('dispose', cache)).toBe(false);
    // a released ledger notes nothing more (a late call into a disposed renderer)
    r.render([m]);
    expect(l.stats()).toMatchObject({ targets: 0 });
    expect(l.release()).toBe(0);
  });

  it('a disposed object (three removed its own listener) is no longer held', () => {
    const r = new FakeRenderer();
    const l = trackDisposeListeners(r);
    const objs = Array.from({ length: 5000 }, () => new THREE.BufferGeometry());
    r.render(objs);
    for (const o of objs) o.dispose();
    // the prune at 4096 dropped the disposed ones
    expect(l.stats().targets).toBeLessThan(5000);
    expect(l.release()).toBe(0);
  });

  it('a method that throws leaves the ledger', () => {
    const r = new FakeRenderer();
    r.render = () => {
      throw new Error('boom');
    };
    const l = trackDisposeListeners(r);
    expect(() => r.render([])).toThrow('boom');
    const m = new THREE.MeshBasicMaterial();
    m.addEventListener('dispose', () => undefined);
    expect(l.stats().targets).toBe(0);
  });

  it("keeps listeners added under untracked() inside a renderer call (the object's own)", () => {
    const tex = new THREE.Texture() as unknown as THREE.EventDispatcher<{ dispose: object }>;
    const own = () => undefined;
    const r = new FakeRenderer();
    const l = trackDisposeListeners(r);
    // the renderer's upload listener (noted), then the texture's own one added during the same call (not noted)
    l.run(() => {
      r.render([tex]);
      untracked(() => tex.addEventListener('dispose', own));
    });
    expect(listeners(tex)).toBe(2);
    l.release();
    expect(tex.hasEventListener('dispose', own)).toBe(true);
    expect(listeners(tex)).toBe(1);
  });

  it('wraps only the upload paths, never the per-draw renderBufferDirect or getters', () => {
    const fake = { render: () => 1, getSize: () => 2, renderBufferDirect: () => 3 };
    const before = { ...fake };
    trackDisposeListeners(fake);
    expect(fake.render).not.toBe(before.render);
    expect(fake.getSize).toBe(before.getSize);
    expect(fake.renderBufferDirect).toBe(before.renderBufferDirect);
    expect(fake.render()).toBe(1);
    expect(LEDGER_METHODS).toContain('compileAsync');
  });
});
