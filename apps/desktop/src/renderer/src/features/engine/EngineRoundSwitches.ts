/**
 * Unit 111 `engine.experiment` switches (the round change's listeners), kept out of Engine.ts:
 *  - `outlineShare` (../characters/outlineShare.ts): the merged outline geometry is built once per character model
 *    and LOD level and shared by its views;
 *  - `roundViewKeep` (../characters/roundViews.ts): when the round's models arrive, only the views of the players
 *    whose model changed are built again;
 *  - `roundViewSlice` (../characters/index.ts): those views are built a few per frame;
 *  - `rigShare` (../characters/roundViews.ts): rig part bindings derived once per model, bones as plain records;
 *  - `audioRoundDefer` (../audio/engine.ts): a new round's sound cues are built after the round change's frame;
 *  - `markerDefer` (../tactical/markers.ts): the overhead / minimap markers likewise;
 *  - `proxyWarm` (../characters/roundViews.ts): the proxy rig's main and shadow-depth programs are compiled under
 *    the loading screen.
 * They leave the image as it is (A/B timing). `reset` restores the defaults. Returns the switches' state.
 */

import { audioRoundFlags } from '../audio/engine';
import { outlineShareFlags } from '../characters/outlineShare';
import { roundViewFlags } from '../characters/roundViews';
import { markerBuildFlags } from '../tactical/markers';

export function roundSwitches(o: Record<string, unknown>): Record<string, unknown> {
  if (o.reset) {
    outlineShareFlags.on = true;
    roundViewFlags.keep = true;
    roundViewFlags.slice = true;
    roundViewFlags.rigShare = true;
    audioRoundFlags.defer = true;
    markerBuildFlags.defer = true;
    roundViewFlags.proxyWarm = true;
  }
  if (typeof o.outlineShare === 'boolean') outlineShareFlags.on = o.outlineShare;
  if (typeof o.roundViewKeep === 'boolean') roundViewFlags.keep = o.roundViewKeep;
  if (typeof o.roundViewSlice === 'boolean') roundViewFlags.slice = o.roundViewSlice;
  if (typeof o.rigShare === 'boolean') roundViewFlags.rigShare = o.rigShare;
  if (typeof o.audioRoundDefer === 'boolean') audioRoundFlags.defer = o.audioRoundDefer;
  if (typeof o.markerDefer === 'boolean') markerBuildFlags.defer = o.markerDefer;
  if (typeof o.proxyWarm === 'boolean') roundViewFlags.proxyWarm = o.proxyWarm;
  return {
    outlineShare: outlineShareFlags.on,
    roundViewKeep: roundViewFlags.keep,
    roundViewSlice: roundViewFlags.slice,
    rigShare: roundViewFlags.rigShare,
    audioRoundDefer: audioRoundFlags.defer,
    markerDefer: markerBuildFlags.defer,
    proxyWarm: roundViewFlags.proxyWarm,
  };
}
