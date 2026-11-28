/**
 * Character animations (phase 4, units 45 / 49): clip decoder (forge kind 0x47B2697D), animation-graph state
 * names, locomotion clip selection (unit 49), and the animation library extracted into `<cacheDir>/anims/` (format: @r6/shared
 * contracts/animation.ts). CLI: `cli character anim …` (./cli.ts).
 */
export {
  classifyDbno,
  classifyDeaths,
  DBNO_MACHINE,
  DBNO_NAMES,
  type DbnoEntry,
  DEATH_NAMES,
  type DeathEntry,
  deathParams,
  findMachines,
  floatConditions,
  machineVariables,
  measureFall,
  REVIVE_MACHINE,
  REVIVE_NAMES,
  type StateGroup,
  type StateName,
  scopeOf,
  stateGroups,
  stateNames,
} from './actions';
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
  heroPoseRig,
  hipsHeight,
  MELEE_STATE_MACHINE,
  type MeleeSelection,
  meleeStateOf,
  type PackableClip,
  packClip,
  publishAnimLibrary,
  REFERENCE_HERO,
  readAnimLibrary,
  rigHipsHeight,
  selectMeleeClips,
  writeAnimLibraryDir,
} from './library';
export {
  ACTION_TABLE,
  DEATH_MACHINE,
  LOCO_MACHINE,
  LOCO_TABLE,
  type LocoEntry,
  type LocoMeasure,
  measureLocoClip,
  wrapDeg,
} from './locomotion';
export { clipPose, type PoseRig, poseRigFromNodes, renderPoseSheet } from './sheet';
