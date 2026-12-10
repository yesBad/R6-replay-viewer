/**
 * The next round's destruction variants, compiled during the current round (unit 101,
 * docs/units/101-scrub-systems.md).
 *
 * A round draws the breakable chunks its events touch with destruction variants of their map materials
 * (runtime.ts `assignChunkMaterials`); the variants are cached per map material, so a round only builds the
 * ones no earlier round on the map used. Those used to be built when the round started: 11–14 lit programs
 * in one 0.9–1.0 s frame (unit 46 › Not done › Round change). Here, once the current round has played for a
 * while, the next round of the match is loaded through the shared data cache (the player's own load of it
 * then finds it there), resolved against the map (`DestructionRuntime.planRound`, kept for its `bindRound`),
 * and the variants it needs that are not compiled yet are compiled a couple at a time
 * (`renderer.compileAsync`: linked in parallel, never waited on by a frame), one batch after the other with a
 * gap, and never during a drag. The round change then finds them linked; anything not done yet is compiled
 * there as before (`precompile` in ./index.ts).
 *
 * Switch: `engine.experiment({ nextRoundWarm })`. Stats: `__r6test.call('destruction').warm`.
 */
import type { MatchDetail, RoundData, RoundRef } from '@r6/shared';
import * as THREE from 'three';

/** Wall seconds the current round must have played (not dragging) before the next one is loaded. */
export const WARM_AFTER_S = 6;
/** Variant materials compiled per batch. */
export const WARM_BATCH = 2;
/** Wall ms between the end of one batch and the start of the next. */
export const WARM_GAP_MS = 250;
/**
 * Nothing is planned or compiled on a frame that follows a gap longer than this (ms): the main thread or the
 * GPU process is busy (`ctx.dt` is clamped to 0.1 s, so the gap is measured here).
 */
export const WARM_BUSY_MS = 150;

export type WarmState = 'off' | 'waiting' | 'loading' | 'planning' | 'compiling' | 'done' | 'none' | 'failed';

export interface WarmItem {
  mesh: THREE.Mesh;
  material: THREE.Material;
}

export interface WarmDeps {
  /**
   * The round after `round` in its match (null: last round, no match, another map). `signal` aborts when the
   * warm-up no longer wants it (rebind, unbind): a load nothing else waits for is then released (unit 97).
   */
  next(round: RoundData, signal: AbortSignal): Promise<RoundData | null>;
  /** The chunk meshes the next round draws with a variant, with that variant (null: the map changed). */
  plan(next: RoundData): WarmItem[] | null;
  /** Has this material been compiled (drawn or compiled ahead) before? */
  compiled(material: THREE.Material): boolean;
  /** Compile stand-ins for these items; resolves once their programs are linked. */
  compile(items: WarmItem[]): Promise<unknown>;
  /** Wall clock (ms) for the stats; `performance.now` by default. */
  now?(): number;
}

export interface WarmStats {
  state: WarmState;
  /** Next round's round index, once known. */
  next?: number;
  /** Variant materials the next round needs; (material, mesh shape) stand-ins queued for compiling. */
  variants: number;
  queued: number;
  compiled: number;
  batches: number;
  /** Wall ms from the start of the load to the last batch linked. */
  ms?: number;
}

/** Drives the warm-up for one bound round; `bind` on every round change, `update` once per frame. */
export class NextRoundWarm {
  private round: RoundData | null = null;
  /** The next round, loaded and waiting for a quiet frame to be planned. */
  private nextRound: RoundData | null = null;
  private gen = 0;
  /** Aborts the pending `next` load on a rebind. */
  private loadAbort: AbortController | null = null;
  private played = 0;
  private queue: WarmItem[] = [];
  private inFlight = false;
  private nextAt = 0;
  private startedAt = 0;
  /** `nowMs` of the previous update (frame gap). */
  private lastUpdate = Number.NaN;
  stats: WarmStats = { state: 'off', variants: 0, queued: 0, compiled: 0, batches: 0 };

  constructor(private readonly deps: WarmDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : performance.now();
  }

  bind(round: RoundData | null): void {
    this.gen++;
    // the same round bound again (a 'round' event re-binds it): its next round is still wanted
    if (round !== this.round) {
      this.loadAbort?.abort();
      this.loadAbort = null;
    }
    this.round = round;
    this.nextRound = null;
    this.played = 0;
    this.queue = [];
    this.inFlight = false;
    this.nextAt = 0;
    this.stats = { state: round ? 'waiting' : 'off', variants: 0, queued: 0, compiled: 0, batches: 0 };
  }

  /**
   * Per frame. `dt`: the frame's (clamped) seconds of playback; `playing` / `dragging`: playback state;
   * `nowMs`: wall clock. Off (`on` false): nothing starts, a batch in flight finishes. Planning and
   * compiling wait for a frame that is not part of a drag and does not follow a long one.
   */
  update(o: { dt: number; playing: boolean; dragging: boolean; nowMs: number; on: boolean }): void {
    const st = this.stats;
    const gap = o.nowMs - this.lastUpdate;
    this.lastUpdate = o.nowMs;
    if (!this.round || !o.on) return;
    if (st.state === 'waiting') {
      if (o.playing && !o.dragging) this.played += o.dt;
      if (this.played < WARM_AFTER_S) return;
      this.load(this.round);
      return;
    }
    const quiet = !o.dragging && !(gap > WARM_BUSY_MS);
    if (st.state === 'planning') {
      if (quiet) this.plan();
      return;
    }
    if (st.state !== 'compiling' || this.inFlight) return;
    // the gap runs from the first frame after the last batch linked
    if (this.nextAt < 0) this.nextAt = o.nowMs + WARM_GAP_MS;
    if (!quiet || o.nowMs < this.nextAt) return;
    if (!this.queue.length) {
      this.finish();
      return;
    }
    const batch = this.queue.splice(0, WARM_BATCH);
    const gen = this.gen;
    this.inFlight = true;
    st.batches++;
    const done = () => {
      if (gen !== this.gen) return;
      this.inFlight = false;
      st.compiled += batch.length;
      this.nextAt = -1;
      if (!this.queue.length) this.finish();
    };
    let p: Promise<unknown>;
    try {
      p = this.deps.compile(batch);
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(done, done);
  }

  private load(round: RoundData): void {
    const gen = this.gen;
    const st = this.stats;
    st.state = 'loading';
    this.startedAt = this.now();
    const abort = new AbortController();
    this.loadAbort = abort;
    this.deps.next(round, abort.signal).then(
      (next) => {
        if (gen !== this.gen) return;
        this.loadAbort = null;
        this.nextRound = next;
        st.next = next?.roundIndex;
        st.state = next ? 'planning' : 'none';
      },
      () => {
        if (gen !== this.gen) return;
        this.loadAbort = null;
        st.state = 'failed';
      },
    );
  }

  /**
   * Resolve the next round against the map and queue one stand-in per (variant material, mesh shape) for the
   * materials no round has compiled yet (a material's other mesh shapes are separate programs).
   */
  private plan(): void {
    const st = this.stats;
    const next = this.nextRound;
    this.nextRound = null;
    const items = next ? this.deps.plan(next) : null;
    if (!items) {
      st.state = 'none';
      return;
    }
    const seen = new Set<string>();
    const mats = new Set<THREE.Material>();
    const fresh = new Map<THREE.Material, boolean>();
    const queue: WarmItem[] = [];
    for (const it of items) {
      mats.add(it.material);
      let isNew = fresh.get(it.material);
      if (isNew === undefined) {
        isNew = !this.deps.compiled(it.material);
        fresh.set(it.material, isNew);
      }
      const k = `${it.material.uuid}|${shapeKey(it.mesh)}`;
      if (!isNew || seen.has(k)) continue;
      seen.add(k);
      queue.push(it);
    }
    st.variants = mats.size;
    st.queued = queue.length;
    this.queue = queue;
    this.nextAt = 0;
    if (queue.length) st.state = 'compiling';
    else this.finish();
  }

  private finish(): void {
    this.stats.state = 'done';
    this.stats.ms = Math.round(this.now() - this.startedAt);
  }
}

/** What three's program choice depends on besides the material (see shader.ts `compileProxies`). */
export function shapeKey(m: THREE.Mesh): string {
  const inst = (m as THREE.InstancedMesh).isInstancedMesh === true;
  const colors = inst ? !!(m as THREE.InstancedMesh).instanceColor : false;
  return `${inst}|${colors}|${m.receiveShadow}|${Object.keys(m.geometry.attributes).sort().join(',')}`;
}

/** Stand-ins drawing each item's geometry with its variant material (nothing is uploaded by a compile). */
export function warmProxies(items: readonly WarmItem[]): THREE.Group {
  const group = new THREE.Group();
  for (const { mesh: m, material } of items) {
    const inst = (m as THREE.InstancedMesh).isInstancedMesh === true;
    const p = inst ? new THREE.InstancedMesh(m.geometry, material, 1) : new THREE.Mesh(m.geometry, material);
    if (inst) (p as THREE.InstancedMesh).instanceColor = (m as THREE.InstancedMesh).instanceColor;
    p.receiveShadow = m.receiveShadow;
    group.add(p);
  }
  return group;
}

/** The round after `round` in `match` (file order), if any. */
export function nextRoundOf(match: MatchDetail | null, round: RoundData): RoundRef | undefined {
  if (!match || match.matchId !== round.matchId) return undefined;
  let best: number | undefined;
  for (const r of match.rounds)
    if (r.roundIndex > round.roundIndex && (best === undefined || r.roundIndex < best)) best = r.roundIndex;
  return best === undefined ? undefined : { matchId: match.matchId, roundIndex: best };
}
