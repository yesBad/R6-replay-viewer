/**
 * Unit 99: one 3D engine (WebGL context, shader programs, map, operators) for the app session, owned outside
 * React. `<Viewport3D/>` acquires it on mount (the canvas moves into the viewport, the loop starts) and releases
 * it on unmount (the canvas leaves the page, the loop stops: no frames, no audio). The released engine is kept
 * for the next open unless the keep policy (engineKeep.ts) says to give its memory back; a kept engine re-checks
 * the memory every KEEP_RECHECK_MS while the library is shown.
 *
 * Every open of a round still goes through the loading screen: a kept map of the same world shows its stages as
 * already done (loading/stages.ts "Already loaded"), another world's open disposes the kept map before loading
 * its own (mapSystem.ts), so peak memory never holds two maps.
 *
 * DOM that systems mount next to the canvas (the overhead's floor list) moves with it, so a released viewport
 * keeps nothing of the old page alive and the next one gets it back.
 *
 * Context loss: a context lost while the engine is kept (or lost on screen and not rebuilt before the player
 * closed) frees it (the next open builds a new one). Lost while a round is shown, the engine is rebuilt on a new
 * canvas when the browser restores the context, so map, operators and textures are all built again on the new
 * context (released CPU copies cannot be uploaded to a restored one).
 *
 * Test hook (appEngine.ts `installEngineHost`): `engineHost` → `state()`.
 */
import {
  KEEP_RECHECK_MS,
  type KeepDecision,
  type KeepLoadedMode,
  keepDecision,
  type MemoryFacts,
} from './engineKeep';

/** What the host needs from an engine (Engine implements it). */
export interface HostedEngine {
  /** Stop the loop and detach from the page (the scene and its GPU resources stay). */
  suspend(): void;
  /** Start the loop again in the canvas's (new) container. */
  resume(): void;
  dispose(): void;
  isContextLost(): boolean;
}

export interface EngineHostDeps<E extends HostedEngine> {
  /** A new engine on `canvas` (already in its container); throws when WebGL is unavailable. */
  create(canvas: HTMLCanvasElement): E;
  createCanvas(): HTMLCanvasElement;
  mode(): KeepLoadedMode;
  facts(): Promise<MemoryFacts>;
  /** After a dispose: free the GL context now instead of when the canvas is collected. */
  loseContext?(engine: E): void;
}

export type ReleaseReason =
  | KeepDecision['reason']
  | 'context-lost'
  | 'resume-failed'
  | 'suspend-failed'
  | 'test'
  | 'page-hide';

export interface EngineHostState {
  /** Engines created this app session (1 when every open reused the first). */
  engines: number;
  /** Serial of the current engine (0: none). */
  serial: number;
  opens: number;
  /** Opens that found a kept engine. */
  reuses: number;
  /** Engines whose memory was given back (policy, setting, context loss). */
  releases: number;
  /** Engines rebuilt on a new canvas after a context loss while a round was shown. */
  rebuilds: number;
  attached: boolean;
  /** An engine is kept while no viewport shows it. */
  kept: boolean;
  mode: KeepLoadedMode;
  lastDecision: (KeepDecision & { facts: MemoryFacts; at: number }) | null;
  lastRelease: ReleaseReason | null;
  /**
   * Unit 146: disposed engines (and their canvases) still reachable from the page. Read after a forced garbage
   * collection (the e2e's CDP `HeapProfiler.collectGarbage`); anything above 0 then is a leak.
   */
  disposedAlive: number;
}

export class EngineHost<E extends HostedEngine> {
  private engine: E | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private container: HTMLElement | null = null;
  /** Bumped by every acquire / release / dispose: a policy check that resolves later is stale. */
  private token = 0;
  private recheck: ReturnType<typeof setInterval> | undefined;
  /** The context was lost and the engine not rebuilt since. */
  private lost = false;
  /** Nodes systems mounted next to the canvas, carried out of a released viewport into the next one. */
  private carried: Element[] = [];
  private offCanvas: (() => void) | null = null;
  private readonly listeners = new Set<(engine: E | null) => void>();
  private s = { engines: 0, serial: 0, opens: 0, reuses: 0, releases: 0, rebuilds: 0 };
  private lastDecision: EngineHostState['lastDecision'] = null;
  private lastRelease: ReleaseReason | null = null;
  /** Unit 146: weak references to disposed engines and their canvases (leak probe, `disposedAlive`). */
  private disposed: WeakRef<object>[] = [];

  constructor(private readonly deps: EngineHostDeps<E>) {}

  /** The engine a viewport shows (null while none is mounted, even when one is kept). */
  get current(): E | null {
    return this.container ? this.engine : null;
  }

  state(): EngineHostState {
    return {
      ...this.s,
      attached: !!this.container && !!this.engine,
      kept: !!this.engine && !this.container,
      mode: this.deps.mode(),
      lastDecision: this.lastDecision,
      lastRelease: this.lastRelease,
      disposedAlive: this.disposedAlive(),
    };
  }

  private disposedAlive(): number {
    this.disposed = this.disposed.filter((r) => r.deref() !== undefined);
    return this.disposed.length;
  }

  /** Called with the new engine when a context loss replaced it (or null when no new one could be made). */
  onChange(cb: (engine: E | null) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Show the engine in `container` (creating it, or reusing the kept one). Throws when WebGL is unavailable. */
  acquire(container: HTMLElement): E {
    if (this.container && this.container !== container) this.release(this.container);
    this.token++;
    this.stopRecheck();
    let e = this.engine;
    if (e && (this.lost || e.isContextLost())) {
      this.disposeEngine('context-lost');
      e = null;
    }
    this.s.opens++;
    if (e && this.canvas) {
      container.appendChild(this.canvas);
      for (const n of this.carried) container.appendChild(n);
      this.carried = [];
      this.container = container;
      try {
        e.resume();
        this.s.reuses++;
        return e;
      } catch (err) {
        console.error('[engine] resume failed; building a new engine', err);
        this.disposeEngine('resume-failed');
      }
    }
    return this.createIn(container);
  }

  /** The viewport in `container` unmounted: stop the engine and keep it, or give its memory back. */
  release(container: HTMLElement): void {
    if (!this.engine || this.container !== container) return;
    this.container = null;
    const token = ++this.token;
    const mode = this.deps.mode();
    if (mode === 'off' || this.lost) {
      if (this.lost) this.disposeEngine('context-lost');
      else this.decide(token, keepDecision(mode, {}), {});
      return;
    }
    try {
      this.engine.suspend();
    } catch (err) {
      console.error('[engine] suspend failed', err);
      this.disposeEngine('suspend-failed');
      return;
    }
    this.canvas?.remove();
    this.carried = [...container.children].filter((n) => n !== this.canvas);
    for (const n of this.carried) n.remove();
    void this.check(token);
    this.startRecheck();
  }

  /** Give a kept engine's memory back now (tests, page hide); an attached engine stays. */
  releaseKept(reason: ReleaseReason): boolean {
    if (!this.engine || this.container) return false;
    this.disposeEngine(reason);
    return true;
  }

  /** Re-run the keep policy for a kept engine now (tests). */
  checkNow(): Promise<void> {
    if (!this.engine || this.container) return Promise.resolve();
    return this.check(++this.token);
  }

  // ── internals ──

  private createIn(container: HTMLElement): E {
    const canvas = this.deps.createCanvas();
    container.appendChild(canvas);
    let e: E;
    try {
      e = this.deps.create(canvas);
    } catch (err) {
      canvas.remove();
      throw err;
    }
    this.engine = e;
    this.canvas = canvas;
    this.container = container;
    this.s.engines++;
    this.s.serial = this.s.engines;
    this.watchContext(canvas);
    return e;
  }

  private async check(token: number): Promise<void> {
    const mode = this.deps.mode();
    // only `auto` looks at the memory (no IPC for on / off)
    if (mode !== 'auto') {
      this.decide(token, keepDecision(mode, {}), {});
      return;
    }
    let facts: MemoryFacts = {};
    try {
      facts = await this.deps.facts();
    } catch {
      // unknown facts never release
    }
    if (token !== this.token || this.container || !this.engine) return;
    this.decide(token, keepDecision(this.deps.mode(), facts), facts);
  }

  private decide(token: number, d: KeepDecision, facts: MemoryFacts): void {
    if (token !== this.token) return;
    this.lastDecision = { ...d, facts, at: Date.now() };
    if (!d.keep) this.disposeEngine(d.reason);
  }

  private disposeEngine(reason: ReleaseReason): void {
    const e = this.engine;
    if (!e) return;
    this.token++;
    this.stopRecheck();
    this.offCanvas?.();
    this.offCanvas = null;
    this.engine = null;
    this.lost = false;
    try {
      e.dispose();
    } catch (err) {
      console.error('[engine] dispose', err);
    }
    try {
      this.deps.loseContext?.(e);
    } catch {
      // already lost
    }
    this.canvas?.remove();
    if (typeof WeakRef === 'function') {
      this.disposed.push(new WeakRef(e));
      if (this.canvas) this.disposed.push(new WeakRef(this.canvas));
    }
    this.canvas = null;
    for (const n of this.carried) n.remove();
    this.carried = [];
    this.s.releases++;
    this.s.serial = 0;
    this.lastRelease = reason;
  }

  private watchContext(canvas: HTMLCanvasElement): void {
    const lost = () => {
      if (canvas !== this.canvas) return;
      this.lost = true;
      // kept and lost: nothing to show, nothing worth keeping
      if (!this.container) this.disposeEngine('context-lost');
      // on screen: the engine (Engine.ts) asked the browser to restore it; rebuilt then
    };
    // after the engine's own handlers (three restores its state, the map system starts a reload): the old
    // engine is replaced as a whole, once the event has finished
    const restored = () => {
      if (canvas !== this.canvas) return;
      if (!this.container) {
        this.disposeEngine('context-lost');
        return;
      }
      setTimeout(() => this.rebuild(canvas), 0);
    };
    canvas.addEventListener('webglcontextlost', lost);
    canvas.addEventListener('webglcontextrestored', restored);
    this.offCanvas = () => {
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.removeEventListener('webglcontextrestored', restored);
    };
  }

  private rebuild(canvas: HTMLCanvasElement): void {
    const c = this.container;
    if (canvas !== this.canvas) return;
    // the player closed meanwhile: the next open builds a new engine
    if (!c) {
      this.disposeEngine('context-lost');
      return;
    }
    this.disposeEngine('context-lost');
    this.s.rebuilds++;
    let e: E | null = null;
    try {
      e = this.createIn(c);
    } catch (err) {
      console.error('[engine] rebuild after context loss failed', err);
      this.container = null;
    }
    for (const cb of [...this.listeners]) cb(e);
  }

  private startRecheck(): void {
    this.stopRecheck();
    this.recheck = setInterval(() => void this.check(this.token), KEEP_RECHECK_MS);
  }

  private stopRecheck(): void {
    if (this.recheck !== undefined) clearInterval(this.recheck);
    this.recheck = undefined;
  }
}
