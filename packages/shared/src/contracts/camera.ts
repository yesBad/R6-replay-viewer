import type { Quat, U64, Vec3 } from './common';

/**
 * Camera modes. fpv = first person of the followed player; device = the drone/camera the followed
 * player is viewing; free = free cam; follow3p = third person over the shoulder; overhead = tactical
 * top-down (orthographic, floor-clipped).
 */
export type CameraMode = 'fpv' | 'device' | 'free' | 'follow3p' | 'overhead';
export const CAMERA_MODES: readonly CameraMode[] = ['fpv', 'device', 'free', 'follow3p', 'overhead'];

/** Sampled view of one player at time t (replay frame). Produced by the camera unit's ViewSampler. */
export interface ViewState {
  playerIndex: number;
  eye: Vec3;
  /** View orientation; forward = q·(0,1,0), up = q·(0,0,1). */
  q: Quat;
  fovDeg: number;
  mode: 'pawn' | 'device' | 'dead' | 'dbno';
  stance: number;
  lean: number;
  zoom: number;
  viewing?: U64;
  alive: boolean;
}

/** Listener pose for audio (replay frame). */
export interface ListenerPose {
  position: Vec3;
  forward: Vec3;
  up: Vec3;
}
