/**
 * Muzzle placement (unit 42). The characters system (unit 39) owns the weapon models; until it exposes
 * muzzle poses, the fx system estimates the muzzle from the replay tracks (eye by stance, view quaternion,
 * lean) and, for flashes, snaps to the characters' own muzzle sprite when one is visible next to it.
 */
import {
  type Quat,
  quatRotate,
  type RoundData,
  sampleQuat,
  sampleStep,
  sampleVec3,
  type Vec3,
} from '@r6/shared';
import * as THREE from 'three';
import type { MuzzlePose } from './emit';

/** Camera eye heights by stance (features/camera/sampler.ts EYE_HEIGHT). */
const EYE = [1.64, 1.23, 0.66];
/** Muzzle offset from the eye in view axes (forward, right, up), metres, by stance. */
const OFFSET: readonly [number, number, number][] = [
  [0.62, 0.1, -0.11],
  [0.6, 0.1, -0.1],
  [0.66, 0.08, -0.06],
];
const LEAN = 0.2;

/** Estimated muzzle pose of `player` at time t from the round tracks, or null without a track. */
export function muzzleAt(round: RoundData, player: number, t: number): MuzzlePose | null {
  const tr = round.tracks[player];
  if (!tr?.t.length) return null;
  const pos: Vec3 = [0, 0, 0];
  if (!sampleVec3(tr.t, tr.pos, t, pos)) return null;
  const q: Quat = [0, 0, 0, 1];
  let stance = 0;
  let lean = 0;
  const v = tr.view;
  if (v?.t.length) {
    sampleQuat(v.t, v.q, t, q);
    stance = sampleStep(v.t, v.stance, t) ?? 0;
    lean = sampleStep(v.t, v.lean, t) ?? 0;
  } else if (tr.bodyT.length) sampleQuat(tr.bodyT, tr.bodyQ, t, q);
  const s = Math.min(2, Math.max(0, stance | 0));
  const fwd = quatRotate(q, [0, 1, 0]);
  const right = quatRotate(q, [1, 0, 0]);
  const up = quatRotate(q, [0, 0, 1]);
  const o = OFFSET[s];
  const side = o[1] + (lean === 1 ? -LEAN : lean === 2 ? LEAN : 0);
  const eyeZ = pos[2] + EYE[s];
  return {
    pos: [
      pos[0] + fwd[0] * o[0] + right[0] * side + up[0] * o[2],
      pos[1] + fwd[1] * o[0] + right[1] * side + up[1] * o[2],
      eyeZ + fwd[2] * o[0] + right[2] * side + up[2] * o[2],
    ],
    fwd,
  };
}

/**
 * Positions (replay frame) of the characters system's visible muzzle-flash sprites this frame: a scene
 * lookup by object name; empty when the characters system changes its scene graph. Unit 52: while fx
 * draws the game's flash mesh at those positions, the third-person sprites (depth-tested; the viewmodel's
 * is not) are not rendered (`material.visible` off, the object stays visible so its position still
 * counts); `setHidden(false)` gives them back.
 */
export class CharacterMuzzles {
  private sprites: THREE.Object3D[] = [];
  private scanned = Number.NEGATIVE_INFINITY;
  private readonly v = new THREE.Vector3();
  private hidden = false;

  setHidden(on: boolean): void {
    if (on === this.hidden) return;
    this.hidden = on;
    this.apply();
  }

  private apply(): void {
    for (const s of this.sprites) {
      const m = (s as THREE.Sprite).material as THREE.Material | undefined;
      if (m?.depthTest) m.visible = !this.hidden;
    }
  }

  collect(world: THREE.Object3D, now: number, out: Vec3[]): Vec3[] {
    out.length = 0;
    if (now - this.scanned > 1000) {
      this.scanned = now;
      this.sprites = [];
      const group = world.getObjectByName('characters');
      group?.traverse((o) => {
        if (o.name === 'muzzle-flash') this.sprites.push(o);
      });
      this.apply();
    }
    for (const s of this.sprites) {
      if (!s.visible || !s.parent?.visible) continue;
      s.getWorldPosition(this.v);
      world.worldToLocal(this.v);
      out.push([this.v.x, this.v.y, this.v.z]);
    }
    return out;
  }

  reset(): void {
    this.scanned = Number.NEGATIVE_INFINITY;
  }

  /** Give the characters system its sprites back (fx disposed). */
  release(): void {
    this.setHidden(false);
    this.sprites = [];
  }
}

/** Nearest point in `list` to p within maxDist, or null. */
export function nearest(list: readonly Vec3[], p: Readonly<Vec3>, maxDist: number): Vec3 | null {
  let best: Vec3 | null = null;
  let bd = maxDist * maxDist;
  for (const q of list) {
    const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2;
    if (d < bd) {
      bd = d;
      best = q;
    }
  }
  return best;
}
