/**
 * Unit 146: what a disposed renderer leaves behind on objects that outlive it.
 *
 * three's WebGLRenderer adds a `dispose` listener to every material, geometry, texture and render target it
 * uploads (`onMaterialDispose`, `onGeometryDispose`, `onTextureDispose`, …), and the engine's draw-time caches
 * (instancing, shadow and side variants) add their own while the renderer draws. Each listener is a closure over
 * the renderer or the engine. `renderer.dispose()` removes none of them, so an object that outlives the engine (a
 * module-level shared material such as the minimap tiles or a plank material, a cached texture) keeps the
 * disposed renderer reachable, and with it the engine, its scene, the map and the operators. With "Keep 3D view
 * loaded" Off, every open left one engine behind.
 *
 * The ledger notes, per object, the `dispose` listeners added while one of the renderer's upload paths runs
 * (`render`, `compile`, `compileAsync`, `setRenderTarget`, `initTexture`, …, and everything they call, including
 * the draw-time caches) or engine code run under `ledger.run`. On `release()` (the engine is disposed) it removes
 * them from the objects that are still alive. Listeners added outside (module caches such as the shared character
 * textures), or under `untracked()` (app listeners that must outlive the engine), are left alone.
 *
 * Only `dispose` registrations are looked at, through one patch of `EventDispatcher.prototype.addEventListener`
 * (a null check when no ledger runs). Switch: `memoryFlags.releaseRendererListeners` (A/B).
 */
import * as THREE from 'three';

type Listener = (event: unknown) => void;
/** An EventDispatcher seen through untyped event names. */
interface Target {
  addEventListener(type: string, listener: Listener): void;
  removeEventListener(type: string, listener: Listener): void;
  hasEventListener(type: string, listener: Listener): boolean;
}

export interface DisposeLedgerStats {
  /** Objects holding a noted listener (alive or not, since the last prune). */
  targets: number;
  /** Listeners removed by `release()`. */
  removed: number;
}

/**
 * The renderer methods that can upload (add three's `dispose` listeners). Getters, setters and
 * `renderBufferDirect` (per draw, always inside `render`) are left unwrapped.
 */
export const LEDGER_METHODS = [
  'render',
  'compile',
  'compileAsync',
  'setRenderTarget',
  'initTexture',
  'initRenderTarget',
  'copyTextureToTexture',
  'copyFramebufferToTexture',
  'readRenderTargetPixels',
  'readRenderTargetPixelsAsync',
  'setRenderTargetTextures',
  'setRenderTargetFramebuffer',
  'clear',
] as const;

/** The ledger whose renderer code runs now (innermost), else null. */
let current: Ledger | null = null;
let patched = false;

/** Make `EventDispatcher.addEventListener` report `dispose` listeners to the running ledger (once). */
function patchDispatcher(): void {
  if (patched) return;
  patched = true;
  const proto = THREE.EventDispatcher.prototype as unknown as {
    addEventListener(this: Target, type: string, listener: Listener): void;
  };
  const add = proto.addEventListener;
  proto.addEventListener = function (this: Target, type: string, listener: Listener) {
    const l = current;
    if (l !== null && type === 'dispose') l.note(this, listener);
    return add.call(this, type, listener);
  };
}

/**
 * Run `fn` with no ledger: the `dispose` listeners it adds belong to the object, not to the renderer drawing it,
 * and stay when the engine goes (e.g. a texture's own version reset, map/textures.ts `releaseAfterUpload`).
 */
export function untracked<T>(fn: () => T): T {
  const prev = current;
  current = null;
  try {
    return fn();
  } finally {
    current = prev;
  }
}

const PRUNE_MIN = 4096;

class Ledger {
  private targets: WeakRef<Target>[] = [];
  /** Listeners noted per object (only what this renderer added). */
  private noted = new WeakMap<Target, Listener[]>();
  private pruneAt = PRUNE_MIN;
  private released = false;
  removed = 0;

  note(target: Target, listener: Listener): void {
    if (this.released) return;
    const list = this.noted.get(target);
    if (list) {
      if (!list.includes(listener)) list.push(listener);
      return;
    }
    this.noted.set(target, [listener]);
    this.targets.push(new WeakRef(target));
    if (this.targets.length >= this.pruneAt) this.prune();
  }

  /** Forget the objects that are gone or hold none of their noted listeners (three removes its own on dispose). */
  private prune(): void {
    this.targets = this.targets.filter((r) => {
      const t = r.deref();
      if (!t) return false;
      const list = this.noted.get(t)?.filter((f) => t.hasEventListener('dispose', f));
      if (list?.length) {
        this.noted.set(t, list);
        return true;
      }
      this.noted.delete(t);
      return false;
    });
    this.pruneAt = Math.max(PRUNE_MIN, this.targets.length * 2);
  }

  release(): number {
    if (this.released) return 0;
    this.released = true;
    let n = 0;
    for (const r of this.targets) {
      const t = r.deref();
      if (!t) continue;
      for (const f of this.noted.get(t) ?? []) {
        if (!t.hasEventListener('dispose', f)) continue;
        t.removeEventListener('dispose', f);
        n++;
      }
    }
    this.targets = [];
    this.noted = new WeakMap();
    this.removed += n;
    return n;
  }

  stats(): DisposeLedgerStats {
    return { targets: this.targets.length, removed: this.removed };
  }

  run<T>(fn: () => T): T {
    const prev = current;
    current = this;
    try {
      return fn();
    } finally {
      current = prev;
    }
  }
}

export interface DisposeLedger {
  /** Remove the noted listeners from the objects still alive (call when the renderer is disposed). */
  release(): number;
  /** Run engine code whose `dispose` listeners belong to this renderer too (draw-time caches). */
  run<T>(fn: () => T): T;
  stats(): DisposeLedgerStats;
}

/**
 * Wrap the upload paths of `renderer` (three defines its methods in the constructor) so the `dispose` listeners
 * they add are noted. Call right after constructing the renderer, before anything else wraps its methods.
 */
export function trackDisposeListeners(renderer: object): DisposeLedger {
  patchDispatcher();
  const ledger = new Ledger();
  const r = renderer as Record<string, unknown>;
  for (const key of LEDGER_METHODS) {
    const method = r[key];
    if (typeof method !== 'function') continue;
    const fn = method as (...a: unknown[]) => unknown;
    r[key] = function (this: unknown, ...args: unknown[]) {
      const prev = current;
      current = ledger;
      try {
        return fn.apply(this, args);
      } finally {
        current = prev;
      }
    };
  }
  return { release: () => ledger.release(), run: (fn) => ledger.run(fn), stats: () => ledger.stats() };
}
