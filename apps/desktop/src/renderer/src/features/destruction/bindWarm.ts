/**
 * The rebind's new destruction programs, compiled through the engine's pace queue (unit 130,
 * docs/units/130-round-shader-stall.md).
 *
 * A round change assigns the new round's destruction variants to its chunks (runtime.ts `bindRound`). The ones no
 * earlier round compiled (the next-round warm-up, ./nextRoundWarm.ts, had not run or not finished) used to be
 * compiled in one `renderer.compileAsync` at the bind: real Chalet R04 → R05, nine programs in one 253 ms frame.
 * Each new program holds the GPU process while ANGLE translates it, and the next synchronous GL call waits for all
 * of them: the first program to link was finished (`getProgramInfoLog`) 0.65–0.81 s later, in one task. The
 * program gate then compiled their clipped keys three and two at a time.
 *
 * Here the bind holds those chunks in the program gate (`holdPrograms`: they do not draw, and the gate does not
 * compile them itself) and hands one stand-in per (variant material, mesh shape) to `compilePrograms`: the main
 * view's key first, then the clipped key (minimap tiles, floor cuts). Once the map was revealed, the engine
 * compiles them one new program per step (../engine/EngineCompilePace.ts); each link lets its chunks draw. What
 * is still held when both are done (or after `BIND_TIMEOUT_MS`) goes back to the gate. The loading screen waits
 * for it (warm-up `destruction`).
 *
 * Switch: `engine.experiment({ destructionPace })` (./rebindFlags.ts). Stats: `__r6test.call('destruction').pace`.
 */
import type * as THREE from 'three';
import { shapeKey, type WarmItem } from './nextRoundWarm';

export type PaceKey = 'plain' | 'clip';

export interface BindCompileDeps {
  /** Compile stand-ins of these items for one key (never drawn); resolves once linked. */
  compile(items: readonly WarmItem[], key: PaceKey): Promise<unknown>;
  /** Hold these objects' programs in the program gate (both keys); returns the release. */
  hold(objects: readonly THREE.Object3D[]): () => void;
  /** Wall clock (ms); `performance.now` by default. */
  now?(): number;
}

/** Compiles that have not settled after this (ms) stop holding: the gate compiles what is left, as before. */
export const BIND_TIMEOUT_MS = 30_000;

export interface BindCompileStats {
  /** Items (programs) of the last start; keys compiled; timeouts. */
  items: number;
  keys: number;
  timeouts: number;
  /** Wall ms of the last start to both keys linked (-1: running or ended early). */
  ms: number;
}

/**
 * One (material, mesh shape) per program: the items whose material has no program yet, deduplicated as
 * ./shader.ts `compileProxies` does (`compiled`: three has a program for that material).
 */
export function freshItems(items: readonly WarmItem[], compiled: (m: THREE.Material) => boolean): WarmItem[] {
  const seen = new Set<string>();
  const known = new Map<THREE.Material, boolean>();
  const out: WarmItem[] = [];
  for (const it of items) {
    let had = known.get(it.material);
    if (had === undefined) {
      had = compiled(it.material);
      known.set(it.material, had);
    }
    if (had) continue;
    const k = `${it.material.uuid}|${shapeKey(it.mesh)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

export class BindCompile {
  private release: (() => void) | null = null;
  private gen = 0;
  private resolve: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  stats: BindCompileStats = { items: 0, keys: 0, timeouts: 0, ms: -1 };

  constructor(private readonly deps: BindCompileDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  /** A start is still compiling (its objects held). */
  get running(): boolean {
    return this.resolve !== null;
  }

  /**
   * Hold `objects` in the gate, then compile `items`' main-view key and (`clipped`) their clipped key. Ends a
   * start still running (its holds go back to the gate). Resolves once done or ended.
   */
  start(items: readonly WarmItem[], objects: readonly THREE.Object3D[], clipped: boolean): Promise<void> {
    this.cancel();
    if (!items.length) return Promise.resolve();
    const gen = this.gen;
    const t0 = this.now();
    this.stats = { items: items.length, keys: 0, timeouts: 0, ms: -1 };
    this.release = this.deps.hold(objects);
    const done = new Promise<void>((resolve) => {
      this.resolve = resolve;
    });
    this.timer = setTimeout(() => {
      if (gen !== this.gen) return;
      this.stats.timeouts++;
      this.cancel();
    }, BIND_TIMEOUT_MS);
    const run = (key: PaceKey): Promise<unknown> => {
      let p: Promise<unknown>;
      try {
        p = this.deps.compile(items, key);
      } catch (e) {
        p = Promise.reject(e);
      }
      return p.then(
        () => {
          if (gen === this.gen) this.stats.keys++;
        },
        () => undefined,
      );
    };
    void run('plain')
      .then(() => (gen === this.gen && clipped ? run('clip') : undefined))
      .then(() => {
        if (gen !== this.gen) return;
        this.stats.ms = Math.round(this.now() - t0);
        this.cancel();
      });
    return done;
  }

  /** End: what is still held goes back to the gate; a compile still running is no longer waited for. */
  cancel(): void {
    this.gen++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.release?.();
    this.release = null;
    const r = this.resolve;
    this.resolve = null;
    r?.();
  }
}
