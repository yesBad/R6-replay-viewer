/**
 * Unit 104 (per-frame allocations): switches for A/B runs, `engine.experiment({ snapshotPool, frameScratch,
 * snapshotPoison })`; `reset` restores the defaults.
 *
 * - `snapshotPool` (on): the engine samples `ctx.snapshot` into a `ScenePool` (playback/scene.ts) instead of
 *   new objects every tick. The snapshot is valid until the next tick.
 * - `frameScratch` (on): `ctx.raycast` returns one reused hit (valid until the next raycast),
 *   `ctx.listenerPose()` one reused pose (valid until the next call), and the fx frame reuses its scratch.
 * - `snapshotPoison` (off): stale-read detection for tests. The pool alternates two snapshots and poisons the
 *   one that is no longer current: reading or writing a kept snapshot, player, device, weapon, IK or defuser
 *   throws, and kept positions / rotations read NaN. `R6_EXPERIMENT='{"snapshotPoison":true}'` turns it on for a
 *   whole e2e run.
 */
import { invoke } from '../../bridge';

export interface AllocFlags {
  snapshotPool: boolean;
  frameScratch: boolean;
  snapshotPoison: boolean;
}

export const ALLOC_DEFAULTS: Readonly<AllocFlags> = Object.freeze({
  snapshotPool: true,
  frameScratch: true,
  snapshotPoison: false,
});

export const allocFlags: AllocFlags = { ...ALLOC_DEFAULTS };

/** Poison mode from the launch options (e2e), kept across `reset`. */
let launchPoison = false;

/** `engine.experiment` keys of this unit; returns the state. */
export function setAllocFlags(o: Record<string, unknown>): AllocFlags {
  if (o.reset) {
    Object.assign(allocFlags, ALLOC_DEFAULTS);
    allocFlags.snapshotPoison = launchPoison;
  }
  for (const k of Object.keys(ALLOC_DEFAULTS) as (keyof AllocFlags)[])
    if (typeof o[k] === 'boolean') allocFlags[k] = o[k] as boolean;
  return { ...allocFlags };
}

export function applyLaunchAlloc(launch: { e2e: boolean; experiment?: Record<string, unknown> }): void {
  launchPoison = launch.e2e && launch.experiment?.snapshotPoison === true;
  if (launchPoison) allocFlags.snapshotPoison = true;
}

// before the player screen (and so the engine) exists, like memoryFlags.ts
void invoke('app:getLaunchOptions').then(applyLaunchAlloc, () => undefined);
