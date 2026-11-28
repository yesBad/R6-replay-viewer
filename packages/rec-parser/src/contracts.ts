/**
 * Decoder contracts for @r6/rec-parser (FROZEN signatures; result types may gain optional fields).
 * Each channel decoder is a pure function of the PacketStream + DecodeContext. `parseRound` (unit 05)
 * runs them in this order and joins the results:
 *   1. decodePossession (03)  → pawn ↔ player mapping, viewing segments, look angles
 *   2. decodePawns      (03)  → PlayerTracks (uses ctx.pawnToPlayer)
 *   3. decodeMatchEvents(01)  → kill feed, clock, phases, plant/defuse, scoreboard, operator swaps
 *   4. decodeWeapons    (02)  → weapon tracks + shot/reload/switch events
 *   5. decodeDevices / decodeHealth / decodeLoadouts / decodeMisc (04)
 *   6. decodeDestruction (33)  → destruction / melee events
 * Decoders must never throw on odd data: push to ctx.warnings and return what they have.
 */
import type {
  ClockTrack,
  DeviceTrack,
  GameEvent,
  HealthTrack,
  Loadout,
  MiscObject,
  OperatorRef,
  PlayerInfo,
  PlayerTrack,
  RoundData,
  RoundHeader,
  RoundPhases,
  ScoreboardRow,
  TeamIndex,
  WeaponTrack,
} from '@r6/shared';
import type { PacketStream } from './core/PacketStream';

export interface DecodeContext {
  header: RoundHeader;
  players: PlayerInfo[];
  /** header playerId → player index */
  playerIndexById: Record<string, number>;
  /** pawn entity id → player index (filled by decodePossession, read by later decoders). */
  pawnToPlayer: Record<string, number>;
  /** property-tree player entity (f0039bxx…) → player index, if a decoder learns it. */
  playerEntityToPlayer: Record<string, number>;
  warnings: string[];
}

export interface PossessionResult {
  pawnToPlayer: Record<string, number>;
  /** Per player index: viewing segments + look angles. */
  viewing: Record<number, NonNullable<PlayerTrack['viewing']>>;
  lookAngles: Record<number, NonNullable<PlayerTrack['lookAngles']>>;
  /** Per player: pawn spans (pawn entity changes / death). */
  presence: Record<number, PlayerTrack['presence']>;
}

export interface PawnsResult {
  tracks: PlayerTrack[];
}

export interface MatchEventsResult {
  events: GameEvent[];
  clock?: ClockTrack;
  phases?: Partial<RoundPhases>;
  site?: string;
  attackerTeam?: TeamIndex;
  scoreboard?: ScoreboardRow[];
  /** Operator at round start per player index (swaps are events). */
  startOperators?: (OperatorRef | undefined)[];
  /** Learned property-tree player entity → player index. */
  playerEntityToPlayer?: Record<string, number>;
}

export interface WeaponsResult {
  weapons: WeaponTrack[];
  /** shot / reload / weaponSwitch events */
  events: GameEvent[];
}

export interface DevicesResult {
  devices: DeviceTrack[];
  /** gadget / explosion events */
  events: GameEvent[];
}

export interface HealthResult {
  health: HealthTrack[];
  /** damage / dbno / revive events */
  events: GameEvent[];
}

export interface LoadoutsResult {
  loadouts: Loadout[];
}

export interface MiscResult {
  misc: MiscObject[];
}

export interface DestructionResult {
  /** destruction / melee events */
  events: GameEvent[];
}

export type Decoder<R> = (ps: PacketStream, ctx: DecodeContext) => R;

export interface ParseOptions {
  /** Skip expensive decoders (e.g. for summaries). */
  decoders?: Partial<Record<DecoderName, boolean>>;
  /** Override round index / match id (otherwise derived from the file name). */
  roundIndex?: number;
  matchId?: string;
}

export type DecoderName =
  | 'possession'
  | 'pawns'
  | 'matchEvents'
  | 'weapons'
  | 'devices'
  | 'health'
  | 'loadouts'
  | 'misc'
  | 'destruction';

export type ParseRound = (input: string | Uint8Array, opts?: ParseOptions) => Promise<RoundData>;
