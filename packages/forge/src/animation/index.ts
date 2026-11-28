/**
 * Character animations (phase 4, unit 45): clip decoder (forge kind 0x47B2697D), animation-graph state
 * names, and the animation library extracted into `<cacheDir>/anims/` (format: @r6/shared
 * contracts/animation.ts). CLI: `cli character anim …` (./cli.ts).
 */
export {
  type AnimClip,
  CLIP_TICK_RATE,
  type ClipHeader,
  type ClipTrack,
  CURVE_PHASE,
  clipLastTick,
  clipPhases,
  KIND_ANIM_CLIP,
  parseClip,
  readClipHeader,
  type TrackKind,
  trackKindOf,
  trackWidth,
} from './clip';
export {
  hasStateNames,
  KIND_GRAPH_ROOT,
  KIND_STATE_MACHINE,
  KIND_WEAPON_STATE_MACHINE,
  type NamedClipRef,
  namedClipRefs,
} from './graph';
export {
  ANIM_LIBRARY_BIN,
  ANIM_LIBRARY_FILE,
  ANIM_LIBRARY_VERSION,
  type AnimBuildOptions,
  type AnimBuildSource,
  type AnimLibraryBuild,
  buildAnimLibrary,
  findMeleeMachine,
  forgeAnimSource,
  hipsHeight,
  MELEE_STATE_MACHINE,
  type MeleeSelection,
  meleeStateOf,
  type PackableClip,
  packClip,
  publishAnimLibrary,
  readAnimLibrary,
  selectMeleeClips,
  writeAnimLibraryDir,
} from './library';
export { clipPose, type PoseRig, poseRigFromNodes, renderPoseSheet } from './sheet';
