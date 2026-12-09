import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineHost, type HostedEngine } from './EngineHost';
import { KEEP_RECHECK_MS, type KeepLoadedMode, type MemoryFacts } from './engineKeep';

const GIB = 1024 ** 3;

class FakeEngine implements HostedEngine {
  static made: FakeEngine[] = [];
  readonly id = FakeEngine.made.length + 1;
  suspended = false;
  disposed = false;
  lost = false;
  failResume = false;
  calls: string[] = [];
  constructor(readonly canvas: HTMLCanvasElement) {
    FakeEngine.made.push(this);
  }
  suspend() {
    this.suspended = true;
    this.calls.push('suspend');
  }
  resume() {
    if (this.failResume) throw new Error('resume failed');
    this.suspended = false;
    this.calls.push('resume');
  }
  dispose() {
    this.disposed = true;
    this.calls.push('dispose');
  }
  isContextLost() {
    return this.lost;
  }
}

let mode: KeepLoadedMode = 'auto';
let facts: MemoryFacts = { totalBytes: 32 * GIB, freeBytes: 16 * GIB };
let failCreate = false;
let lostContexts: FakeEngine[] = [];
let factCalls = 0;

function makeHost() {
  return new EngineHost<FakeEngine>({
    create: (canvas) => {
      if (failCreate) throw new Error('no WebGL');
      return new FakeEngine(canvas);
    },
    createCanvas: () => {
      const c = document.createElement('canvas');
      c.dataset.testid = 'engine-canvas';
      return c;
    },
    mode: () => mode,
    facts: async () => {
      factCalls++;
      return { ...facts };
    },
    loseContext: (e) => lostContexts.push(e),
  });
}

function container(): HTMLElement {
  const d = document.createElement('div');
  document.body.appendChild(d);
  return d;
}

/** Let the async policy check (facts promise) settle. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  FakeEngine.made = [];
  mode = 'auto';
  facts = { totalBytes: 32 * GIB, freeBytes: 16 * GIB };
  failCreate = false;
  lostContexts = [];
  factCalls = 0;
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('EngineHost', () => {
  it('creates one engine, keeps it across opens and moves its canvas into each viewport', async () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    expect(host.current).toBe(e1);
    expect(a.querySelector('canvas')).toBe(e1.canvas);

    host.release(a);
    expect(e1.suspended).toBe(true);
    expect(e1.canvas.isConnected).toBe(false);
    expect(host.current).toBeNull();
    await flush();
    expect(host.state()).toMatchObject({ kept: true, attached: false, releases: 0 });
    expect(host.state().lastDecision).toMatchObject({ keep: true, reason: 'ok' });

    const b = container();
    const e2 = host.acquire(b);
    expect(e2).toBe(e1);
    expect(e1.suspended).toBe(false);
    expect(b.querySelector('canvas')).toBe(e1.canvas);
    expect(host.state()).toMatchObject({ engines: 1, opens: 2, reuses: 1, serial: 1, attached: true });
    expect(e1.calls).toEqual(['suspend', 'resume']);
  });

  it('gives the memory back on leave when the policy says so (low RAM)', async () => {
    const host = makeHost();
    facts = { totalBytes: 7.8 * GIB, freeBytes: 3 * GIB };
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    expect(e1.disposed).toBe(false); // the decision waits for the facts
    await flush();
    expect(e1.disposed).toBe(true);
    expect(lostContexts).toEqual([e1]);
    expect(host.state()).toMatchObject({ kept: false, releases: 1, lastRelease: 'low-ram' });

    const e2 = host.acquire(container());
    expect(e2).not.toBe(e1);
    expect(host.state()).toMatchObject({ engines: 2, reuses: 0, serial: 2 });
  });

  it('setting off: disposed on leave at once, like a viewport-owned engine', () => {
    const host = makeHost();
    mode = 'off';
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    expect(e1.disposed).toBe(true);
    expect(e1.calls).toEqual(['dispose']);
    expect(a.querySelector('canvas')).toBeNull();
    expect(host.state()).toMatchObject({ releases: 1, lastRelease: 'setting-off' });
  });

  it('a re-open before the policy answered cancels the pending release', async () => {
    const host = makeHost();
    facts = { totalBytes: 4 * GIB, freeBytes: 1 * GIB };
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    const e2 = host.acquire(a); // StrictMode re-mount / quick back-and-forth
    await flush();
    expect(e2).toBe(e1);
    expect(e1.disposed).toBe(false);
    expect(host.state().releases).toBe(0);
  });

  it('a kept engine re-checks the memory while the library is shown', async () => {
    vi.useFakeTimers();
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    await vi.advanceTimersByTimeAsync(0);
    expect(e1.disposed).toBe(false);
    facts = { totalBytes: 32 * GIB, freeBytes: 0.5 * GIB };
    await vi.advanceTimersByTimeAsync(KEEP_RECHECK_MS + 1);
    expect(e1.disposed).toBe(true);
    expect(host.state().lastRelease).toBe('low-free');
    // no timer left behind
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unknown memory facts keep the engine', async () => {
    const host = new EngineHost<FakeEngine>({
      create: (c) => new FakeEngine(c),
      createCanvas: () => document.createElement('canvas'),
      mode: () => 'auto',
      facts: () => Promise.reject(new Error('no IPC')),
    });
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    await flush();
    expect(e1.disposed).toBe(false);
    expect(host.state().lastDecision).toMatchObject({ keep: true, reason: 'ok' });
  });

  it('releaseKept frees a kept engine but never the one on screen', async () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    expect(host.releaseKept('test')).toBe(false);
    expect(e1.disposed).toBe(false);
    host.release(a);
    expect(host.releaseKept('test')).toBe(true);
    expect(e1.disposed).toBe(true);
    expect(host.state()).toMatchObject({ kept: false, lastRelease: 'test' });
  });

  it('a context lost while kept frees the engine; the next open builds a new one', () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    e1.lost = true;
    e1.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(e1.disposed).toBe(true);
    expect(host.state().lastRelease).toBe('context-lost');
    const e2 = host.acquire(a);
    expect(e2).not.toBe(e1);
    expect(a.querySelectorAll('canvas').length).toBe(1);
  });

  it('a kept engine whose context is lost (event missed) is rebuilt on open', () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    e1.lost = true;
    const e2 = host.acquire(a);
    expect(e1.disposed).toBe(true);
    expect(e2).not.toBe(e1);
    expect(e2.suspended).toBe(false);
  });

  it('a context lost on screen is rebuilt on a new canvas when restored', async () => {
    const host = makeHost();
    const seen: (FakeEngine | null)[] = [];
    host.onChange((e) => seen.push(e));
    const a = container();
    const e1 = host.acquire(a);
    e1.lost = true;
    e1.canvas.dispatchEvent(new Event('webglcontextlost'));
    expect(e1.disposed).toBe(false); // waits for the restore
    e1.canvas.dispatchEvent(new Event('webglcontextrestored'));
    await flush();
    expect(e1.disposed).toBe(true);
    const e2 = host.current;
    expect(e2).not.toBeNull();
    expect(e2).not.toBe(e1);
    expect(seen).toEqual([e2]);
    expect(a.querySelectorAll('canvas').length).toBe(1);
    expect(a.querySelector('canvas')).toBe(e2?.canvas);
    expect(host.state()).toMatchObject({ rebuilds: 1, engines: 2, attached: true });
  });

  it('a context lost on screen and the player closed before the restore: not kept', async () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    e1.canvas.dispatchEvent(new Event('webglcontextlost'));
    host.release(a);
    expect(e1.disposed).toBe(true);
    expect(host.state()).toMatchObject({ kept: false, lastRelease: 'context-lost' });
    const e2 = host.acquire(a);
    expect(e2).not.toBe(e1);
  });

  it('a context restored after the player closed (restore scheduled on screen) is not reused', async () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    // restored on screen, the rebuild is queued; the player closes before it runs
    e1.canvas.dispatchEvent(new Event('webglcontextrestored'));
    host.release(a);
    await flush();
    expect(e1.disposed).toBe(true);
    expect(host.state().kept).toBe(false);
    expect(host.acquire(a)).not.toBe(e1);
  });

  it('a lost on-screen context waits for the restore (no rebuild on its own)', async () => {
    vi.useFakeTimers();
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    e1.canvas.dispatchEvent(new Event('webglcontextlost'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(e1.disposed).toBe(false);
    expect(host.current).toBe(e1);
    e1.canvas.dispatchEvent(new Event('webglcontextrestored'));
    await vi.advanceTimersByTimeAsync(1);
    expect(e1.disposed).toBe(true);
    expect(host.state().rebuilds).toBe(1);
  });

  it('DOM systems mounted next to the canvas moves with it and leaves the old viewport', () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    const overlay = document.createElement('div');
    overlay.dataset.testid = 'tactical-overlay';
    a.appendChild(overlay);
    host.release(a);
    expect(a.children.length).toBe(0);
    expect(overlay.isConnected).toBe(false);
    const b = container();
    host.acquire(b);
    expect([...b.children]).toEqual([e1.canvas, overlay]);
    // a release that disposes carries nothing on (the disposed systems remove their own DOM)
    mode = 'off';
    host.release(b);
    expect(b.querySelector('canvas')).toBeNull();
    host.acquire(a);
    expect(a.querySelector('[data-testid="tactical-overlay"]')).toBeNull();
  });

  it('a kept engine that fails to resume is replaced by a new one', () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    host.release(a);
    e1.failResume = true;
    const e2 = host.acquire(a);
    expect(e2).not.toBe(e1);
    expect(e1.disposed).toBe(true);
    expect(host.current).toBe(e2);
    expect(a.querySelectorAll('canvas').length).toBe(1);
    expect(host.state()).toMatchObject({ engines: 2, reuses: 0, lastRelease: 'resume-failed' });
  });

  it('only auto reads the memory facts', async () => {
    vi.useFakeTimers();
    const host = makeHost();
    mode = 'on';
    const a = container();
    host.acquire(a);
    host.release(a);
    await vi.advanceTimersByTimeAsync(KEEP_RECHECK_MS * 3 + 1);
    expect(factCalls).toBe(0);
    expect(host.state()).toMatchObject({ kept: true, lastDecision: { reason: 'setting-on' } });
    // switching to off while kept: the next check releases it
    mode = 'off';
    await host.checkNow();
    expect(host.state()).toMatchObject({ kept: false, lastRelease: 'setting-off' });
  });

  it('a failed rebuild reports no engine', async () => {
    const host = makeHost();
    const seen: (FakeEngine | null)[] = [];
    host.onChange((e) => seen.push(e));
    const a = container();
    const e1 = host.acquire(a);
    failCreate = true;
    e1.canvas.dispatchEvent(new Event('webglcontextrestored'));
    await flush();
    expect(seen).toEqual([null]);
    expect(host.current).toBeNull();
    expect(a.querySelector('canvas')).toBeNull();
    // the unmount that follows is a no-op
    host.release(a);
    expect(host.state()).toMatchObject({ attached: false, kept: false });
  });

  it('WebGL unavailable: acquire throws and leaves nothing behind', () => {
    const host = makeHost();
    failCreate = true;
    const a = container();
    expect(() => host.acquire(a)).toThrow('no WebGL');
    expect(a.querySelector('canvas')).toBeNull();
    expect(host.current).toBeNull();
    failCreate = false;
    expect(host.acquire(a)).toBeInstanceOf(FakeEngine);
  });

  it('release from a viewport that does not hold the engine is ignored', () => {
    const host = makeHost();
    const a = container();
    const e1 = host.acquire(a);
    host.release(container());
    expect(e1.suspended).toBe(false);
    expect(host.current).toBe(e1);
  });
});
