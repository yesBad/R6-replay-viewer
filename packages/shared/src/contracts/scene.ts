/**
 * Scene snapshot = the state of a round at time t, derived from RoundData by the renderer's
 * `getSceneAt(round, t)` (apps/desktop/src/renderer/src/features/playback/scene.ts). Consumed by HUD,
 * engine systems (characters, tactical, camera) and the audio engine.
 *
 * `getSceneAt` returns new objects (the UI may keep them). The engine's `ctx.snapshot` comes from a
 * `ScenePool` (unit 104): reused objects, valid until the next engine tick, so engine code copies what it keeps.
 */
import type { FloorKey, Quat, TeamIndex, U64, Vec3 } from './common';
import type { DeviceKind, KillEvent, OperatorRef } from './replay';

export interface PlayerSnapshot {
  index: number;
  teamIndex: TeamIndex;
  name: string;
  operator: OperatorRef;
  /** Present (pawn exists) at t. */
  present: boolean;
  alive: boolean;
  dbno: boolean;
  /** Feet position (replay frame). */
  pos: Vec3;
  bodyQ: Quat;
  viewQ: Quat;
  zoom: number;
  stance: number;
  lean: number;
  speed: number;
  floor?: FloorKey;
  hp?: number;
  weapon?: { entityId?: U64; name?: string; magazine?: number; reserve?: number };
  /** Device (drone/camera) being viewed, if any. */
  viewing?: U64;
  ik?: { lFoot: Vec3; rFoot: Vec3 };
  /** Seconds since death (if dead). */
  deadFor?: number;
}

export interface DeviceSnapshot {
  entityId: U64;
  kind: DeviceKind;
  owner?: number;
  pos: Vec3;
  q?: Quat;
  active: boolean;
}

export type DefuserState = 'none' | 'planting' | 'planted' | 'defusing' | 'defused' | 'detonated';

export interface SceneSnapshot {
  t: number;
  phase: 'prep' | 'action' | 'postPlant' | 'end';
  /** Remaining seconds on the round clock (defuser countdown in postPlant). */
  clock?: number;
  scores: [number, number];
  players: PlayerSnapshot[];
  devices: DeviceSnapshot[];
  defuser: { state: DefuserState; pos?: Vec3; player?: number; since?: number };
  /** Kills in the last few seconds, newest last. */
  recentKills: KillEvent[];
}
