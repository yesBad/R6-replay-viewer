/**
 * Sound cue builder: RoundData + SoundMap → time-ordered SoundCue[] for the audio engine.
 * OWNER: unit 28. Signature frozen; `CueOptions` extends additively.
 *
 * Passes (each emits cues only when the SoundMap has a recipe for them):
 *  - shots: ms timing, multi-round events spread backwards from `t` at `interval` / weapon cadence; auto
 *    fire on PLUG recipes cycles `slice` (index into the recipe's `kind:'shot'` slices) and ends every burst
 *    with a `burstEnd` cue (`slice` = index into the `kind:'tail'` slices, i.e. 0) when the shot slice ends;
 *    recipe = silenced → 1P (`opts.perspectivePlayer`) → 3P NPC → `shot.generic`; `followPlayer` = shooter
 *  - reloads (start / mag-in / shells / end), kills + headshots, DBNO, damage
 *  - footsteps from foot-IK plants (+ distance × stance step length where IK is missing), landings
 *  - gadgets, explosions (frag / breach / c4 / claymore / generic, bomb detonation), drone engine
 *    loops (`loopStart`/`loopStop`, `followEntity`) + hops
 *  - defuser plant / disable start + complete (+ `loopStop` on cancel) and the post-plant beep cadence
 *  - round countdown beeps, start, end, win / loss; optional map ambience loop (`opts.ambience`)
 *  - unit 148 (`opts.actions`, default on): weapon switches (`weapon.switch` at the draw) and revives
 *  - unit 40 (`opts.destruction`, default on): surface impacts by material (merged + rate-capped), destruction
 *    events (object sounds / barricades / breakables), melee swings + hits, barricade despawns
 * Output is sorted by (t, kind rank, playerIndex) with a stable sort → deterministic for a given input.
 */
import type { RoundData } from '../contracts/replay';
import type { SoundCue, SoundMap } from '../contracts/sound';
import { buildReviveCues, buildWeaponSwitchCues } from './actions';
import { compareCues, createContext } from './context';
import { buildDestructionCues } from './destruction';
import { buildFootstepCues } from './footsteps';
import type { CueOptions } from './options';
import { buildReloadCues, buildShotCues, createWeaponResolver } from './weapons';
import {
  buildAmbienceCues,
  buildCombatCues,
  buildDefuserCues,
  buildDroneCues,
  buildGadgetCues,
  buildRoundCues,
} from './world';

export { buildReviveCues, buildWeaponSwitchCues } from './actions';
export {
  buildDestructionCues,
  destructionRecipe,
  gadgetRecipe,
  impactState,
  materialRecipe,
  objectSoundsOf,
} from './destruction';
export { detectFootPlants, type FootPlant, type FootPlantOptions } from './footsteps';
export { type CueOptions, type CueTuning, type CueWeaponRef, DEFAULT_CUE_TUNING } from './options';

export function buildSoundCues(round: RoundData, map: SoundMap, opts: CueOptions = {}): SoundCue[] {
  const ctx = createContext(round, map, opts);
  const resolve = createWeaponResolver(ctx);
  buildRoundCues(ctx);
  if (opts.ambience) buildAmbienceCues(ctx);
  const shotTimes = buildShotCues(ctx, resolve);
  buildReloadCues(ctx, resolve, shotTimes);
  buildCombatCues(ctx);
  buildGadgetCues(ctx);
  buildDroneCues(ctx);
  buildDefuserCues(ctx);
  if (opts.actions !== false) {
    buildWeaponSwitchCues(ctx);
    buildReviveCues(ctx);
  }
  if (opts.footsteps !== false) buildFootstepCues(ctx);
  if (opts.destruction !== false) buildDestructionCues(ctx);
  return ctx.out.sort(compareCues);
}
