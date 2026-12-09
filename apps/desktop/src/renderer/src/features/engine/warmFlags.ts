/**
 * Unit 46 (hitches): content compiled ahead, while the loading screen is up, instead of on its first draw in
 * play. A lit program holds the GPU process for 0.1–3 s while ANGLE translates it (D3D/FXC), even when
 * `compileAsync` keeps the main thread free, so a first decal or gadget mid-round stalled every frame after
 * it (real Chalet R04: a 3 s frame for the first tinted decal). Switches: `engine.experiment({ decalWarm,
 * gadgetWarm })`.
 *
 * Unit 94 (scene gate): `scene` — the scene gate waits for lighting and for every warm-up (./warmups.ts), and
 * sweeps the whole scene before the reveal (./EngineSceneWarm.ts). Switch: `engine.experiment({ sceneWarm })`,
 * or `R6_EXPERIMENT='{"sceneWarm":false}'` at launch for the first load (the master behaviour: the gate counts
 * the program gate only, no sweep, the map's clipped programs 15 s after the reveal).
 */
import { invoke } from '../../bridge';

export const warmFlags = { decals: true, gadgets: true, scene: true };

/** Launch options → `sceneWarm` (e2e A/B of a first load: the switch must be set before the map loads). */
export function applyLaunchWarm(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  const v = launch.e2e ? launch.experiment?.sceneWarm : undefined;
  if (typeof v === 'boolean') warmFlags.scene = v;
}

// the launch options arrive before the player screen (and so the first map load) exists
void invoke('app:getLaunchOptions').then(applyLaunchWarm, () => undefined);
