/**
 * Options and tuning constants for the sound cue builder (unit 28).
 */
import type { TeamIndex } from '../contracts/common';

/** Numeric knobs of the cue builder. All times are seconds, speeds m/s, distances metres. */
export interface CueTuning {
  /** Shots of one shooter belong to the same burst while gaps are ≤ max(factor × cadence, cadence + slack). */
  burstGapFactor: number;
  burstGapSlack: number;
  /** Fallback fire cadence when neither the WeaponSound nor its PLUG gives one. */
  autoCadence: number;
  semiCadence: number;
  /** Synthesised "magazine out" lead before `t` for non-tactical reloads with ≥ 2 reload parts. */
  magOutLead: number;
  /** Footsteps: minimum pawn speed for a step, sprint threshold, foot-lift threshold for IK plants. */
  footstepMinSpeed: number;
  runSpeed: number;
  footLift: number;
  /** Minimum time between two plants of the same foot. */
  footMinInterval: number;
  /** Minimum time between any two footsteps of one player (drops double triggers). */
  stepMinGap: number;
  /** Pawn speeds above this are clamped (teleports / spawn snaps in position-derived speed). */
  maxSpeed: number;
  /** Root falling faster than this (m/s, positive) over ≥ `landMinDrop` metres → `footstep.land`. */
  landFallSpeed: number;
  landMinDrop: number;
  /** Drone engine: movement speed that counts as driving, hold time before the loop stops. */
  droneMoveSpeed: number;
  droneHang: number;
  /**
   * Unit 131: a drone motor whose recipe follows the game parameters (`SoundLayer.rtpc`, velocity-driven) is one
   * loop per driving span: moves closer than `droneMotorHang` share it, it runs `droneMotorTail` past the last
   * move (the engine fades it with the velocity) and starts no earlier than `droneMotorGrace` after the spawn
   * (the deployment throw is not driving).
   */
  droneMotorHang: number;
  droneMotorTail: number;
  droneMotorGrace: number;
  /** Defuser countdown length (ranked bomb = 45 s) — drives the beep acceleration. */
  defuserTimer: number;
  /** Prep-phase countdown beeps before the action phase (last N seconds). */
  countdownBeeps: number;
  /** Delay of the round win/loss sting after the round-end cue. */
  roundResultDelay: number;
  /** Priority bonus for cues of the perspective player (1P). */
  perspectiveBoost: number;
  /** Impacts / destruction hits on one target closer than this (s) and this radius (m) merge into one cue. */
  impactMergeGap: number;
  impactMergeRadius: number;
  /** At most this many impact cues start in any `impactWindow` seconds, round-wide. */
  impactMaxPerWindow: number;
  impactWindow: number;
  /** Unit 148: one player's weapon switches closer than this (s) play one switch cue. */
  switchMinGap: number;
}

export const DEFAULT_CUE_TUNING: Readonly<CueTuning> = {
  burstGapFactor: 1.5,
  burstGapSlack: 0.04,
  autoCadence: 0.08,
  semiCadence: 0.15,
  magOutLead: 1.2,
  footstepMinSpeed: 0.3,
  runSpeed: 3.6,
  footLift: 0.04,
  footMinInterval: 0.18,
  stepMinGap: 0.15,
  maxSpeed: 7,
  landFallSpeed: 3.5,
  landMinDrop: 1.0,
  droneMoveSpeed: 0.15,
  droneHang: 0.6,
  droneMotorHang: 3,
  droneMotorTail: 1.5,
  droneMotorGrace: 1,
  defuserTimer: 45,
  countdownBeeps: 5,
  roundResultDelay: 0.5,
  perspectiveBoost: 10,
  impactMergeGap: 0.06,
  impactMergeRadius: 1.5,
  impactMaxPerWindow: 4,
  impactWindow: 0.1,
  switchMinGap: 0.25,
};

/** Weapon identity passed to `CueOptions.isSilenced`. */
export interface CueWeaponRef {
  player?: number;
  /** SoundMap weapon key, when resolved. */
  key?: string;
  /** Weapon display name, when known. */
  name?: string;
}

export interface CueOptions {
  /** Player index used for "player perspective" sounds (1P shots), if any. */
  perspectivePlayer?: number;
  /** Team whose point of view decides `round.win` vs `round.loss` (default: perspective, else recording player). */
  localTeam?: TeamIndex;
  /**
   * Replay weapon hash (decimal string or `0x` hex, as in kill feed / shot events) → weapon display name.
   * Wire to `@r6/game-data`: `(h) => weaponByHash(h)?.name`.
   */
  weaponName?(hash: string): string | undefined;
  /** Weapon display name → automatic? Wire to `@r6/game-data`: `(n) => weaponType(n).auto`. */
  isAuto?(name: string): boolean | undefined;
  /** Whether a weapon is suppressed (attachments are not in the replay; default: never). */
  isSilenced?(weapon: CueWeaponRef): boolean;
  /** Synthesise footsteps (default true). */
  footsteps?: boolean;
  /** Map ambience loop (`ambience.map`) for the whole round as a loopStart/loopStop pair (default false). */
  ambience?: boolean;
  /** Weapon switch and revive cues (unit 148; default true). */
  actions?: boolean;
  /** Impacts, destruction, melee and barricade cues (unit 40; default true). */
  destruction?: boolean;
  /**
   * Unit 131: loops whose recipe follows game parameters run over whole spans and are shaped by the engine
   * (`droneMotor*` tuning; default true). False: one loop per movement segment, as before.
   */
  rtpc?: boolean;
  tuning?: Partial<CueTuning>;
}
