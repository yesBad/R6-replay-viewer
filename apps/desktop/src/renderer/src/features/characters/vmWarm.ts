/**
 * First-person viewmodel warm-up (unit 46, hitches). The viewmodel is not under the world, so the program
 * gate (engine/EngineProgramGate.ts) does not hold it back: the first fpv frame of a newly followed operator
 * built its arms', weapon's and sight's programs inside the render, blocking until linked. Real Chalet R04
 * (spec 46 hitches): 2.2–7.7 s per follow switch in first person, 3–7 lit programs each. Twice, too: the
 * first draw used the unhooked programs, and the lighting rig's object scan (every 0.1 s) then hooked the
 * materials, which built the lit programs.
 *
 * Here, once the round's characters and replay weapons have loaded, every player's arms (fparms) and
 * weapons (replay weapons with their attachments and sights, and the operator export's) are built the way
 * the viewmodel builds them (same material adapter, render order, lighting hook, shadow receiving) in groups
 * that are never drawn, and compiled with `compilePrograms` (main-view key only: `compileAsync`, linked on
 * the driver's threads, one group at a time). three caches programs by key, so when the viewmodel later
 * builds the same combination its programs exist and nothing compiles in the frame. The groups live for the
 * round (their materials hold the programs) and are disposed with it. `litNow` hooks the real viewmodel's
 * materials as soon as they exist, so its first draw already uses the lit (warmed) program.
 *
 * Unit 94: the loading screen waits for this warm-up (`pending`, registered with engine/warmups.ts by the
 * characters system). While it is up (`warmupState.loading`) groups go LOADING_PARALLEL at a time without the
 * gap: there is no frame rate to protect, and the reveal comes sooner.
 *
 * Switch: `vmWarmFlags.on` (`engine.experiment({ vmWarm: false })`).
 */
import type * as THREE from 'three';
import type { EngineContext } from '../engine/context';
import { applyLightingHook } from '../engine/lightingShader';
import { warmupState } from '../engine/warmups';
import type { LoadedCharacter, LoadedWeapon } from './assets';
import { SkinnedRig, WeaponHolder } from './character';
import { asViewmodelMaterial, RENDER_ORDER } from './materials';
import { FP_VISIBLE } from './rig';

export const vmWarmFlags = { on: true };

/** Wall ms between two warm-up groups (each holds the GPU process while its shaders translate). */
const GAP_MS = 150;
/** Groups compiling at once while the loading screen covers the scene (one at a time in play). */
const LOADING_PARALLEL = 4;

/**
 * The lighting rig's object scan (engine/lighting.ts `scanObjects`), now: hook lit materials and let their
 * objects receive the sun shadow. The scan would do the same within 0.1 s.
 */
export function litNow(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m || o.userData.r6Lit) return;
    o.userData.r6Lit = true;
    let lit = false;
    for (const x of Array.isArray(m) ? m : [m]) lit = applyLightingHook(x) || lit;
    if (lit) o.receiveShadow = true;
  });
}

export interface WarmStats {
  /** Groups compiled / waiting / failed. */
  compiled: number;
  queued: number;
  failed: number;
  /** Wall ms of the last group (submit → linked). */
  lastMs: number;
}

export class ViewmodelWarm {
  private seen = new Set<string>();
  private queue: { key: string; build: () => { group: THREE.Object3D; dispose: () => void } }[] = [];
  private live: { dispose: () => void }[] = [];
  private inFlight = 0;
  private nextAt = 0;
  private gen = 0;
  readonly stats: WarmStats = { compiled: 0, queued: 0, failed: 0, lastMs: 0 };

  /** Queue what a player's viewmodel can show: the operator's arms and every weapon it may hold. */
  add(character: LoadedCharacter | undefined, weapons: readonly LoadedWeapon[]): void {
    if (!vmWarmFlags.on) return;
    const arms = character?.fpArms;
    if (character && arms) {
      const key = `arms:${character.heroName}`;
      if (!this.seen.has(key)) {
        this.seen.add(key);
        this.queue.push({
          key,
          build: () => {
            const rig = new SkinnedRig(character.skeleton, {
              material: (m) => asViewmodelMaterial(m.clone()),
              renderOrder: RENDER_ORDER.viewmodel,
            });
            rig.addPart(arms, FP_VISIBLE[0]);
            return { group: rig.group, dispose: () => rig.dispose() };
          },
        });
      }
    }
    for (const w of [...weapons, ...(character?.weapons ?? [])]) {
      const key = `weapon:${w.key ?? `glb:${w.itemUid}:${w.slot}`}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.queue.push({
        key,
        build: () => {
          const h = new WeaponHolder(true, (m) => asViewmodelMaterial(m.clone()), RENDER_ORDER.viewmodel);
          h.set('rifle', w);
          return { group: h.group, dispose: () => h.dispose() };
        },
      });
    }
    this.stats.queued = this.queue.length;
  }

  /** Groups queued or compiling (the loading screen waits for 0). */
  get pending(): number {
    return this.queue.length + this.inFlight;
  }

  /** Compile the next queued group(s) when the previous one is done (call once per frame). */
  step(ctx: EngineContext): void {
    const loading = warmupState.loading;
    const max = loading ? LOADING_PARALLEL : 1;
    while (this.inFlight < max && this.next(ctx, loading)) {
      // a group that failed to build starts the next one
    }
  }

  /** Start the next queued group; false when none could start. */
  private next(ctx: EngineContext, loading: boolean): boolean {
    if (!this.queue.length || !ctx.compilePrograms || (!loading && performance.now() < this.nextAt))
      return false;
    const job = this.queue.shift();
    this.stats.queued = this.queue.length;
    if (!job) return false;
    let built: { group: THREE.Object3D; dispose: () => void };
    try {
      built = job.build();
    } catch (e) {
      this.stats.failed++;
      console.warn(`[characters] viewmodel warm-up ${job.key}`, e);
      return true;
    }
    litNow(built.group);
    this.live.push(built);
    this.inFlight++;
    const gen = this.gen;
    const t0 = performance.now();
    const done = (ok: boolean) => {
      if (gen !== this.gen) return;
      this.inFlight--;
      this.nextAt = performance.now() + GAP_MS;
      this.stats.lastMs = Math.round(performance.now() - t0);
      if (ok) this.stats.compiled++;
      else this.stats.failed++;
    };
    ctx.compilePrograms(built.group, ctx.activeCamera ?? ctx.camera, { clipped: 'never' }).then(
      () => done(true),
      () => done(false),
    );
    return true;
  }

  /** New round: drop the groups (their programs stay while the viewmodel uses them) and the queue. */
  reset(): void {
    this.gen++;
    for (const l of this.live) l.dispose();
    this.live = [];
    this.queue = [];
    this.seen.clear();
    this.inFlight = 0;
    this.nextAt = 0;
    Object.assign(this.stats, { compiled: 0, queued: 0, failed: 0, lastMs: 0 });
  }
}
