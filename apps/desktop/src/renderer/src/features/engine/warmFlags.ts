/**
 * Unit 46 (hitches): content compiled ahead, while the loading screen is up, instead of on its first draw in
 * play. A lit program holds the GPU process for 0.1–3 s while ANGLE translates it (D3D/FXC), even when
 * `compileAsync` keeps the main thread free, so a first decal or gadget mid-round stalled every frame after
 * it (real Chalet R04: a 3 s frame for the first tinted decal). Switches: `engine.experiment({ decalWarm,
 * gadgetWarm })`.
 *
 * Unit 93: `equipment` — the round's prefetched equipment (device and barricade templates, every weapon and
 * held item in its third-person and viewmodel holders, the ownership light) compiled before the reveal
 * (characters/equipment.ts). Switch: `engine.experiment({ equipmentWarm })`. `equipmentClip`: their overhead
 * (clipped) variants too, instead of later in the background as the map's (`equipmentClip: false`).
 *
 * Unit 94 (scene gate): `scene` — the scene gate waits for lighting and for every warm-up (./warmups.ts), and
 * sweeps the whole scene before the reveal (./EngineSceneWarm.ts). Switch: `engine.experiment({ sceneWarm })`,
 * or `R6_EXPERIMENT='{"sceneWarm":false}'` at launch for the first load (the master behaviour: the gate counts
 * the program gate only, no sweep, the map's clipped programs 15 s after the reveal).
 *
 * Unit 114 (mid-round programs): `midround` — programs that were still built in play compiled before the
 * reveal: the holed clones of the reinforcements a hard breach cuts this round and the merged device shape of
 * holed barricades (characters/equipment.ts), the effect particles and screen overlay (fx/index.ts), and the
 * shadow pass's depth programs next to every main-view compile (./shadowWarm.ts). Switch:
 * `engine.experiment({ midroundWarm })` (the first two are read when a round or map is set up, so an A/B of
 * a first load sets it at launch: `R6_EXPERIMENT='{"midroundWarm":false}'`).
 */
import { invoke } from '../../bridge';

export const warmFlags = {
  decals: true,
  gadgets: true,
  equipment: true,
  equipmentClip: true,
  scene: true,
  midround: true,
};

/**
 * Unit 93: how long the equipment prefetch may hold the loading screen once the map and its lighting are in
 * (`engine.experiment({ equipmentCaps: { … } })`): `warmMs` in all, and `stallMs` without any model, library or
 * shader group settling. `mapMs` (from the round's start) only guards a map that never arrives.
 */
export const EQUIPMENT_CAPS: Readonly<{ warmMs: number; stallMs: number; mapMs: number }> = {
  warmMs: 60_000,
  stallMs: 15_000,
  mapMs: 600_000,
};
export const equipmentCaps = { ...EQUIPMENT_CAPS };

/** Experiment input: the numeric caps given (others ignored); null restores the defaults. */
export function setEquipmentCaps(o: unknown): void {
  if (o === null) {
    Object.assign(equipmentCaps, EQUIPMENT_CAPS);
    return;
  }
  if (!o || typeof o !== 'object') return;
  for (const k of Object.keys(EQUIPMENT_CAPS) as (keyof typeof EQUIPMENT_CAPS)[]) {
    const v = (o as Record<string, unknown>)[k];
    if (typeof v === 'number' && v >= 0) equipmentCaps[k] = v;
  }
}

/**
 * Launch options → `sceneWarm` and `midroundWarm` (e2e A/B of a first load: the switches must be set before the
 * map loads).
 */
export function applyLaunchWarm(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  const v = launch.e2e ? launch.experiment?.sceneWarm : undefined;
  if (typeof v === 'boolean') warmFlags.scene = v;
  const m = launch.e2e ? launch.experiment?.midroundWarm : undefined;
  if (typeof m === 'boolean') warmFlags.midround = m;
}

// the launch options arrive before the player screen (and so the first map load) exists
void invoke('app:getLaunchOptions').then(applyLaunchWarm, () => undefined);
