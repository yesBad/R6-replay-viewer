/**
 * Replay data model (output of @r6/rec-parser `parseRound`). Plain objects + typed arrays only, so a
 * RoundData can cross Electron IPC / worker boundaries via structured clone. No classes, getters or bigint.
 *
 * Time `t` is always SECONDS FROM RECORDING START (frame-table seconds). World space is metres, Z up.
 */
import type { MatchId, RoundRef, TeamIndex, U64, Vec3 } from './common';
import type { ReplayFormatSupport } from './depot';

// ─────────────────────────────── header ───────────────────────────────

export interface RoundHeader {
  version: string; // e.g. "Y11S3_Alpha04"
  code: number; // build code e.g. 10048442
  datetime: string; // local "YYYY-MM-DD-HH-mm-ss" as written by the game
  matchType: number; // 2 = ranked
  worldId: U64; // == map World resource uid
  gameModeId: U64; // 327933806 = bomb
  roundsPerMatch: number;
  roundsPerMatchOvertime: number;
  roundNumber: number; // 0-based
  overtimeRoundNumber: number;
  teamNames: [string, string];
  startingScores: [number, number];
  finalScores: [number, number]; // teamscore0/1 at round end
  matchUuid: string; // header `id`
  startTime: number; // epoch ms UTC
  endTime: number; // epoch ms UTC
  recordingPlayerId: U64;
  recordingProfileId: string;
  matchResult?: number; // only in final-round files
  playlistCategory?: string;
  additionalTags?: string;
  maxPlayersPerTeam?: number;
  /** Every KV pair in file order (duplicate keys such as `gmsetting` keep all values). */
  raw: [string, string][];
}

/** Reference to an operator; any subset of fields may be known. */
export interface OperatorRef {
  /** Operator id from the property tree (`22 A9 26 0B E4 08`), decimal string. */
  id?: U64;
  /** Stable key from @r6/game-data, e.g. "thermite", "solid_snake". */
  key?: string;
  /** Display name, e.g. "THERMITE" (header `rolename`). */
  name?: string;
  /** Header `heroname`: uid of the operator name record in datapc64.forge (→ 3D model chain). */
  heroName?: U64;
  /** Header `roleimage`: UI icon uid (→ operator icon PNG). */
  roleImageUid?: U64;
  /** Header `roleportrait`: portrait uid. */
  rolePortraitUid?: U64;
  side?: 'attacker' | 'defender';
}

export interface PlayerInfo {
  /** Stable index into RoundData.players / tracks (header order). */
  index: number;
  playerId: U64;
  profileId: string;
  name: string;
  teamIndex: TeamIndex;
  alliance: number; // header `alliance` (3/4)
  /** Operator at round END (header). Swaps are events. */
  operator: OperatorRef;
  isRecordingPlayer: boolean;
}

export interface RoundPhases {
  prepStart: number;
  actionStart?: number;
  plantAt?: number;
  end: number;
}

// ─────────────────────────────── events ───────────────────────────────

export interface EventBase<K extends string> {
  kind: K;
  t: number;
}
export interface KillEvent extends EventBase<'kill'> {
  killer?: number; // player index (undefined = environment/suicide)
  victim: number;
  headshot: boolean;
  teamkill: boolean;
  weaponHash?: U64;
  weaponName?: string;
}
export interface DbnoEvent extends EventBase<'dbno'> {
  victim: number;
  by?: number;
}
export interface ReviveEvent extends EventBase<'revive'> {
  player: number;
  by?: number;
}
export interface DeathEvent extends EventBase<'death'> {
  victim: number;
  cause?: string;
}
export interface OperatorSwapEvent extends EventBase<'operatorSwap'> {
  player: number;
  from?: OperatorRef;
  to: OperatorRef;
}
export interface PlantEvent extends EventBase<'plant'> {
  phase: 'start' | 'complete' | 'cancel';
  player?: number;
  site?: string;
  pos?: Vec3;
}
export interface DefuseEvent extends EventBase<'defuse'> {
  phase: 'start' | 'complete' | 'cancel';
  player?: number;
}
export interface DetonateEvent extends EventBase<'detonate'> {
  pos?: Vec3;
}
export interface PhaseEvent extends EventBase<'phase'> {
  phase: 'prep' | 'action' | 'postPlant' | 'end';
}
export interface MessageEvent extends EventBase<'message'> {
  text: string;
}
export interface ShotEvent extends EventBase<'shot'> {
  player?: number;
  weaponEntity?: U64;
  weaponName?: string;
  /** Rounds fired in this event (1 normally; multi-round updates are spread by the cue builder). */
  count: number;
  /** Magazine after the shot(s). */
  magazine?: number;
}
export interface ReloadEvent extends EventBase<'reload'> {
  player?: number;
  weaponEntity?: U64;
  magazine?: number;
}
export interface WeaponSwitchEvent extends EventBase<'weaponSwitch'> {
  player: number;
  from?: U64;
  to: U64;
}
export interface GadgetEvent extends EventBase<'gadget'> {
  action: 'throw' | 'deploy' | 'destroy' | 'pickup' | 'activate';
  player?: number;
  entityId?: U64;
  gadget?: string;
  pos?: Vec3;
}
export interface ExplosionEvent extends EventBase<'explosion'> {
  pos: Vec3;
  entityId?: U64;
  gadget?: string;
  player?: number;
}
export interface DamageEvent extends EventBase<'damage'> {
  victim: number;
  amount?: number;
  by?: number;
}
export interface RoundEndEvent extends EventBase<'roundEnd'> {
  winnerTeam?: TeamIndex;
  reason?: 'elimination' | 'time' | 'defuse' | 'detonate' | 'surrender' | 'other';
}

/**
 * Registry of event kinds. Units may add kinds via declaration merging:
 * `declare module '@r6/shared' { interface GameEventMap { myKind: MyEvent } }`
 */
export interface GameEventMap {
  kill: KillEvent;
  dbno: DbnoEvent;
  revive: ReviveEvent;
  death: DeathEvent;
  operatorSwap: OperatorSwapEvent;
  plant: PlantEvent;
  defuse: DefuseEvent;
  detonate: DetonateEvent;
  phase: PhaseEvent;
  message: MessageEvent;
  shot: ShotEvent;
  reload: ReloadEvent;
  weaponSwitch: WeaponSwitchEvent;
  gadget: GadgetEvent;
  explosion: ExplosionEvent;
  damage: DamageEvent;
  roundEnd: RoundEndEvent;
}
export type GameEventKind = keyof GameEventMap;
export type GameEvent = GameEventMap[GameEventKind];

// ─────────────────────────────── tracks ───────────────────────────────

/** Round clock samples (remaining seconds as shown in game). */
export interface ClockTrack {
  t: Float32Array;
  remaining: Float32Array;
  /** 0 = prep, 1 = action, 2 = post-plant (defuser countdown) */
  phase: Uint8Array;
}

/** View / camera-block samples for a pawn (rec-format.md §2.2). Held between samples. */
export interface ViewTrack {
  t: Float32Array;
  /** 4 floats per sample [qx,qy,qz,qw]; forward = q·(0,1,0). */
  q: Float32Array;
  zoom: Float32Array; // 1 = no ADS
  stance: Uint8Array; // 0 stand, 1 crouch, 2 prone
  lean: Uint8Array; // 0 none, 1 left, 2 right
  speed: Float32Array; // m/s
}

/** Foot IK targets (local to the pawn root) + held-entity changes (rec-format.md §2.1). */
export interface IkTrack {
  t: Float32Array;
  lFoot: Float32Array; // 3 floats per sample (local x,y,z)
  rFoot: Float32Array; // 3 floats per sample
  /** Hand target changes (sparse). */
  held: { t: number; left?: U64; right?: U64 }[];
}

export interface PresenceSpan {
  start: number;
  end?: number;
  pawnEntityId: U64;
}

export interface PlayerTrack {
  playerIndex: number;
  /** Feet/root position samples. */
  t: Float32Array;
  pos: Float32Array; // 3 floats per sample
  /** Body facing samples (may share times with pos). */
  bodyT: Float32Array;
  bodyQ: Float32Array; // 4 floats per sample
  view?: ViewTrack;
  ik?: IkTrack;
  presence: PresenceSpan[];
  /** Possession: which drone/camera the player was viewing, sparse segments. */
  viewing?: { start: number; end?: number; entityId: U64; viewType?: number }[];
  /** Possession 0x1000 look angles (radians) while viewing a device. */
  lookAngles?: { t: Float32Array; yaw: Float32Array; pitch: Float32Array };
  /** Possession 0x800: the teammate this (dead) player is spectating, sparse segments. */
  spectating?: { start: number; end?: number; playerIndex?: number; playerId: U64 }[];
  /**
   * Unit 127: stretches on a rappel rope (docs/research/rec-format.md §2.6). On the rope the body quaternion
   * is not yaw-only: its forward (+Y) points along the wall, up for the seated stance and down for the Aussie
   * (head-down) stance, and its up (+Z) points out of the wall. Absent when the player never rappelled.
   */
  rappel?: RappelSpan[];
}

/** Unit 127: rappel stance: `seated` (head up) or `aussie` (head down, the game's `RappelAussie`). */
export type RappelStance = 'seated' | 'aussie';

/** Unit 127: one stretch on a rappel rope, from attach to detach. */
export interface RappelSpan {
  /** Attach: the body quaternion leaves upright (s). */
  start: number;
  /** Detach: the body is upright again (s); absent when the track ends on the rope (death, round end). */
  end?: number;
  /** The stance at `start` and each change on the rope (the body turns 180° about the wall normal). */
  stances: { t: number; stance: RappelStance }[];
  /** Unit vector out of the wall (world, horizontal): the body's +Z on the rope. */
  normal: [number, number, number];
  /**
   * The rope's hook on the edge above (the game's rappel hook entity), when one was matched: position
   * samples (world, m; the hook slides along the edge with the player). `t` and `pos` hold 1 and 3 values
   * per sample.
   */
  hook?: { entityId: U64; t: Float32Array; pos: Float32Array };
}

export type DeviceKind = 'drone' | 'blackEye' | 'camera' | 'gadget' | 'projectile' | 'unknown';

export interface DeviceTrack {
  entityId: U64;
  kind: DeviceKind;
  ownerPlayerIndex?: number;
  gadget?: string;
  t: Float32Array;
  pos: Float32Array; // 3 floats per sample
  q?: Float32Array; // 4 floats per sample (same length as t when present)
  spawn: number;
  despawn?: number;
}

export interface WeaponTrack {
  entityId: U64;
  ownerPlayerIndex?: number;
  itemUid?: U64;
  weaponHash?: U64;
  name?: string;
  slot?: number;
  t: Float32Array;
  magazine: Int16Array;
  reserve: Int16Array;
}

export interface HealthTrack {
  /** Raw entity key from D354FE63; joined to a player by @r6/rec-parser match assembly. */
  entityId: U64;
  playerIndex?: number;
  t: Float32Array;
  hp: Float32Array; // 0..1 normalised if known, else raw
  dbno?: Uint8Array;
}

export interface Loadout {
  entityId?: U64;
  playerIndex?: number;
  playerId?: U64;
  items: { slot?: number; weaponHash?: U64; name?: string; itemUid?: U64 }[];
}

export interface MiscObject {
  kind: string;
  t: number;
  pos?: Vec3;
  entityId?: U64;
  assetUid?: U64;
  playerIndex?: number;
  data?: Record<string, number | string>;
}

export interface ScoreboardRow {
  playerIndex: number;
  score: number;
  kills: number;
  assists: number;
  /** Deaths (match total), when the replay's stats entity carries them (legacy reader, unit 142). */
  deaths?: number;
}

export interface DecoderReport {
  ok: boolean;
  ms: number;
  note?: string;
}

/**
 * A `.rec` that ends early or was never finalised (phase 5, unit 78). The parser keeps what the file holds:
 * the header and frame table always (a header-only round), plus the frame records before the cut.
 */
export interface RoundTruncation {
  /** File size in bytes. */
  size: number;
  /** Byte offset where the readable container data ends. */
  at: number;
  /** Container part that is cut or invalid: `frame table`, `stream table`, `locator table`, `frame stream`. */
  section: string;
  /** Frame data salvaged: `none` (header-only round) or `partial` (the records before the cut). */
  frameData: 'none' | 'partial';
  reason: string;
  /**
   * `cut`: the file ends inside a part (a short file). `unfinished`: a table holds values no finished file has
   * (uninitialised memory, placeholders: the game did not finalise the file), or is corrupt.
   */
  kind?: 'cut' | 'unfinished';
}

/** Parse diagnostics of a round. */
export interface RoundDiagnostics {
  warnings: string[];
  decoders: Record<string, DecoderReport>;
  /** Version profile the round was decoded with (`Y11S3`, `legacy:Y8S4`), phase 5 (unit 78). */
  profile?: string;
  /** Parser support of the round's format (undefined = full, for rounds parsed before phase 5). */
  format?: ReplayFormatSupport;
  /** Why the format is legacy, or full but not verified on real replays of this build. */
  formatReason?: string;
  /** Set when the file is truncated. */
  truncated?: RoundTruncation;
}

export interface RoundData {
  schema: 1;
  ref: RoundRef;
  matchId: MatchId;
  roundIndex: number;
  file: string;
  header: RoundHeader;
  players: PlayerInfo[];
  attackerTeam?: TeamIndex;
  /** Seconds from recording start to the last frame. */
  duration: number;
  phases: RoundPhases;
  mapKey?: string;
  site?: string;
  events: GameEvent[];
  clock?: ClockTrack;
  tracks: PlayerTrack[];
  devices: DeviceTrack[];
  weapons: WeaponTrack[];
  health: HealthTrack[];
  loadouts: Loadout[];
  misc: MiscObject[];
  scoreboard?: ScoreboardRow[];
  diagnostics: RoundDiagnostics;
}
