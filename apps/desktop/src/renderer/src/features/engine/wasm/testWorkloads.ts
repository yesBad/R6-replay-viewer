/**
 * Unit 122: inputs for the kernel tests and the TS / WASM benchmark (synthetic; `kernels.bench.test.ts` also
 * loads real ones from an asset cache). Test-only: nothing in the app imports this module.
 */
import { type AnimClipData, type AnimTrackData, type BoneInfo, mockBones, type Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { type ClipSkeleton, clipSkeleton } from '../../characters/anim';
import type { ClipSampleRef } from '../../characters/animLoco';
import { qmul, qrot, qx, qz } from '../../characters/math3';
import { type RigSkeleton, resolveSkeleton } from '../../characters/skeleton';
import type { ClusterLight } from '../lightingClusters';

/** Deterministic PRNG in [0, 1) (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The mock skeleton with rotated binds (as animLoco.test.ts), so every bind-local transform is non-trivial. */
export function rotatedBones(): BoneInfo[] {
  return mockBones().map((b, i) => {
    const q = qmul(qz(0.7 * i + 0.3), qx(0.4 * (i % 5) - 0.9));
    const p = b.bindPos as Vec3;
    const c = [qrot(q, [1, 0, 0]), qrot(q, [0, 1, 0]), qrot(q, [0, 0, 1])];
    const t = [0, 1, 2].map((k) => -(c[k][0] * p[0] + c[k][1] * p[1] + c[k][2] * p[2]));
    const [c0, c1, c2] = c;
    return {
      ...b,
      inverseBind: [
        c0[0],
        c1[0],
        c2[0],
        0,
        c0[1],
        c1[1],
        c2[1],
        0,
        c0[2],
        c1[2],
        c2[2],
        0,
        t[0],
        t[1],
        t[2],
        1,
      ],
    };
  });
}

export interface PoseFixture {
  sk: RigSkeleton;
  cs: ClipSkeleton;
  clips: AnimClipData[];
}

/**
 * `clipCount` clips over the skeleton's bones: about 80 % of the bones get a rotation track, 30 % a position
 * track, with `keys` keys (some keys flipped to the far hemisphere, so the shorter-arc flip runs).
 */
export function poseFixture(r: () => number, clipCount = 6, keys = 40, bones = rotatedBones()): PoseFixture {
  const sk = resolveSkeleton(bones, 1.728);
  const cs = clipSkeleton(sk);
  if (!cs) throw new Error('fixture skeleton cannot play clips');
  const clips: AnimClipData[] = [];
  for (let c = 0; c < clipCount; c++) {
    const duration = 0.5 + r() * 1.5;
    const tracks: AnimTrackData[] = [];
    for (const b of sk.bones) {
      const times = new Float32Array(keys);
      for (let k = 0; k < keys; k++) times[k] = (k / Math.max(1, keys - 1)) * duration;
      if (r() < 0.8) {
        const values = new Float32Array(4 * keys);
        for (let k = 0; k < keys; k++) {
          let x = r() * 2 - 1;
          let y = r() * 2 - 1;
          let z = r() * 2 - 1;
          let w = r() * 2 - 1;
          const l = Math.hypot(x, y, z, w) || 1;
          const s = r() < 0.2 ? -1 : 1;
          x = (s * x) / l;
          y = (s * y) / l;
          z = (s * z) / l;
          w = (s * w) / l;
          values.set([x, y, z, w], 4 * k);
        }
        tracks.push({ bone: b.hash, kind: 'rot', times, values });
      }
      if (r() < 0.3) {
        const values = new Float32Array(3 * keys);
        for (let k = 0; k < 3 * keys; k++) values[k] = (r() * 2 - 1) * 0.3;
        tracks.push({ bone: b.hash, kind: 'pos', times: times.slice(), values });
      }
    }
    tracks.push({
      bone: 0xffffff0c,
      kind: 'scalar',
      times: new Float32Array([0]),
      values: new Float32Array([0]),
    });
    clips.push({ duration, tracks });
  }
  return { sk, cs, clips };
}

/** A blend of `count` distinct clips at times inside, before and after the clips (weights sum to 1). */
export function sampleSet(r: () => number, clips: readonly AnimClipData[], count: number): ClipSampleRef[] {
  const pick = [...clips].sort(() => r() - 0.5).slice(0, count);
  const ws = pick.map(() => 0.05 + r());
  const sum = ws.reduce((a, b) => a + b, 0);
  return pick.map((data, i) => {
    const u = r();
    const t = u < 0.1 ? -0.1 : u > 0.95 ? data.duration + 0.2 : u < 0.15 ? 0 : r() * data.duration;
    return { data, t, w: ws[i] / sum, lift: (r() - 0.5) * 0.1 };
  });
}

export interface ClusterFixture {
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  toView: THREE.Matrix4;
  lights: ClusterLight[];
}

/**
 * `n` lights in a building-sized volume around a camera standing in it (replay frame, z up; the map root is the
 * identity, so `toView` is the camera's view matrix). Ranges of 3–12 m; about half have a clip box (a room)
 * smaller than their range sphere. `ortho`: a top-down orthographic camera over the volume.
 */
export function clusterFixture(r: () => number, n: number, ortho = false): ClusterFixture {
  let camera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  if (ortho) {
    camera = new THREE.OrthographicCamera(-30, 30, 17, -17, 0.1, 400);
    camera.position.set(0, 0, 120);
    camera.up.set(0, 1, 0);
    camera.lookAt(0, 0, 0);
  } else {
    camera = new THREE.PerspectiveCamera(80, 16 / 9, 0.05, 2000);
    camera.position.set((r() - 0.5) * 6, (r() - 0.5) * 6, 1.7);
    camera.up.set(0, 0, 1);
    camera.lookAt(camera.position.x + Math.cos(r() * 6.3), camera.position.y + Math.sin(r() * 6.3), 1.5);
  }
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const toView = camera.matrixWorldInverse.clone();
  const v = new THREE.Vector3();
  const lights: ClusterLight[] = [];
  for (let i = 0; i < n; i++) {
    const w = new THREE.Vector3((r() - 0.5) * 50, (r() - 0.5) * 50, -1 + r() * 9);
    const range = 3 + r() * 9;
    const sphereMin = w.clone().subScalar(range);
    const sphereMax = w.clone().addScalar(range);
    const room = r() < 0.5;
    const half = new THREE.Vector3(2 + r() * 4, 2 + r() * 4, 1.5 + r() * 1.5);
    const cmin = room ? w.clone().sub(half) : new THREE.Vector3(-1e6, -1e6, -1e6);
    const cmax = room ? w.clone().add(half) : new THREE.Vector3(1e6, 1e6, 1e6);
    v.copy(w).applyMatrix4(toView);
    const spot = r() < 0.3;
    const k = 5 + r() * 400;
    lights.push({
      pos: new THREE.Vector4(v.x, v.y, v.z, range),
      color: new THREE.Vector4(k * (0.6 + r() * 0.4), k * (0.6 + r() * 0.4), k * (0.6 + r() * 0.4), 0.1),
      dir: spot ? new THREE.Vector4(0, 0, -1, 0.7) : new THREE.Vector4(0, 0, -1, -2),
      min: new THREE.Vector4(cmin.x, cmin.y, cmin.z, 0.9),
      max: new THREE.Vector4(cmax.x, cmax.y, cmax.z, 0),
      boxMin: sphereMin.max(room ? cmin.clone().subScalar(0.3) : sphereMin),
      boxMax: sphereMax.min(room ? cmax.clone().addScalar(0.3) : sphereMax),
    });
  }
  return { camera, toView, lights };
}

/**
 * The same lights seen from a camera turned by `deg` about the view's y axis (view positions and `toView` turn;
 * the replay-frame boxes stay): a moving camera's next frame, which bins the lists again.
 */
export function turnedFixture(fx: ClusterFixture, deg: number): ClusterFixture {
  const r = new THREE.Matrix4().makeRotationY((deg * Math.PI) / 180);
  const toView = r.clone().multiply(fx.toView);
  const lights = fx.lights.map((l) => {
    const p = new THREE.Vector3(l.pos.x, l.pos.y, l.pos.z).applyMatrix4(r);
    return { ...l, pos: new THREE.Vector4(p.x, p.y, p.z, l.pos.w) };
  });
  return { camera: fx.camera, toView, lights };
}
