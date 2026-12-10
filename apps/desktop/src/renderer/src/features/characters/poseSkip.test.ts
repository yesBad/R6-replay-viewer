/**
 * Unit 103: the pose skip — who must be posed, the animation-rate stagger, the widened view test (never
 * skipping a character the draw cull would show), the switches, and the pose on re-entry: a player skipped
 * for a while (carried state advanced by `stepDrive` + `advanceLocoPhase`) is posed exactly as the
 * every-frame path poses it.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimLibrary,
  type AnimLocoClip,
  createMockRound,
  mockBones,
  type Quat,
  type RoundData,
  WORLD_ROOT_ROTATION_X,
} from '@r6/shared';
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import {
  baseOverrides,
  type QualityEnv,
  qualityLadder,
  qualityOverrides,
  registerQualityStep,
} from '../engine/AdaptiveQuality';
import { getSceneAt } from '../playback/scene';
import { AnimLibraryStore } from './anim';
import { advanceLocoPhase, animatePose, footMarks, footPhase } from './animLoco';
import { SkinnedRig } from './character';
import { CULL_SPHERE } from './cull';
import { type DriveState, drivePlayer, newDriveState, stepDrive, velocityAt, weaponIndex } from './drive';
import { qx } from './math3';
import {
  ANIM_RATE_STEP,
  animRateEvery,
  animRateOn,
  CHAR_CPU_DEFAULTS,
  charCpuFlags,
  charCpuState,
  charCpuStats,
  mustPose,
  PoseCuller,
  type PoseNeeds,
  poseSkipOf,
  rateSkips,
  resetCharCpuFlags,
  setAnimRate,
  setCharCpuFlags,
} from './poseSkip';
import { defaultRigInput, type RigPose, solveRig } from './rig';
import type { RigFrameSkeleton } from './rigSkin';
import { B, resolveSkeleton } from './skeleton';
import { buildTimeline } from './timeline';

afterEach(() => resetCharCpuFlags());

const needs = (o: Partial<PoseNeeds> = {}): PoseNeeds => ({
  followed: false,
  flashing: false,
  otherViews: false,
  down: false,
  alive: true,
  deadFor: undefined,
  dyingFor: 3,
  ...o,
});

describe('who must be posed', () => {
  it('the followed player, a shown flash, other views, a downed player, a body within its death blend', () => {
    expect(mustPose(needs())).toBe(false);
    expect(mustPose(needs({ followed: true }))).toBe(true);
    expect(mustPose(needs({ flashing: true }))).toBe(true);
    expect(mustPose(needs({ otherViews: true }))).toBe(true);
    expect(mustPose(needs({ down: true }))).toBe(true);
    expect(mustPose(needs({ alive: false, deadFor: 0.5 }))).toBe(true);
    expect(mustPose(needs({ alive: false, deadFor: 2.99 }))).toBe(true);
    expect(mustPose(needs({ alive: false, deadFor: 3 }))).toBe(false);
    expect(mustPose(needs({ alive: false, deadFor: 4, dyingFor: 5 }))).toBe(true);
    // no death time: posed (never seen as settled)
    expect(mustPose(needs({ alive: false }))).toBe(true);
  });

  it('skips off screen, or between animation-rate frames with a pose to keep', () => {
    const s = { outside: false, every: 1, frame: 0, index: 0, fresh: true, snap: false };
    const on = { poseCull: true, animRate: true };
    expect(poseSkipOf(needs(), s, on)).toBeNull();
    expect(poseSkipOf(needs(), { ...s, outside: true }, on)).toBe('cull');
    // off screen needs no pose to keep (first frame of a round, after a seek)
    expect(poseSkipOf(needs(), { ...s, outside: true, fresh: false, snap: true }, on)).toBe('cull');
    expect(poseSkipOf(needs({ flashing: true }), { ...s, outside: true }, on)).toBeNull();
    expect(poseSkipOf(needs(), { ...s, outside: true }, { ...on, poseCull: false })).toBeNull();
    // every 2nd frame: frames 1, 3, … skip player 0, frames 0, 2, … player 1
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 1 }, on)).toBe('rate');
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 2 }, on)).toBeNull();
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 2, index: 1 }, on)).toBe('rate');
    // a rate skip keeps the previous frame's pose: not an older one, not across a seek, not with the switch off
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 1, fresh: false }, on)).toBeNull();
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 1, snap: true }, on)).toBeNull();
    expect(poseSkipOf(needs(), { ...s, every: 2, frame: 1 }, { ...on, animRate: false })).toBeNull();
    expect(poseSkipOf(needs({ followed: true }), { ...s, every: 4, frame: 1 }, on)).toBeNull();
  });
});

describe('animation rate', () => {
  it('halves below 64 px and quarters below 32 px', () => {
    expect(animRateEvery(400)).toBe(1);
    expect(animRateEvery(64)).toBe(1);
    expect(animRateEvery(63.9)).toBe(2);
    expect(animRateEvery(32)).toBe(2);
    expect(animRateEvery(10)).toBe(4);
    expect(animRateEvery(10, { ratePx: [100], rateEvery: [3] })).toBe(3);
  });

  it('staggers players so each frame poses a share of them', () => {
    for (const every of [2, 4]) {
      for (let frame = 0; frame < 8; frame++) {
        const posed = Array.from({ length: 8 }, (_, i) => !rateSkips(frame, i, every)).filter(Boolean).length;
        expect(posed).toBe(8 / every);
      }
      // each player is posed once in every `every` frames
      for (let i = 0; i < 4; i++)
        expect(Array.from({ length: every }, (_, f) => !rateSkips(f, i, every)).filter(Boolean)).toHaveLength(
          1,
        );
    }
    expect(rateSkips(3, 5, 1)).toBe(false);
  });
});

describe('switches', () => {
  it('parses the experiment keys and resets to the defaults', () => {
    setCharCpuFlags({
      charPoseCull: false,
      boneUploadDirty: false,
      charAnimRate: { px: [80, 40], every: [2, 3] },
      charSkinShare: false,
    });
    expect(charCpuState()).toEqual({
      charPoseCull: false,
      charAnimRate: { on: true, px: [80, 40], every: [2, 3] },
      charAnimRateActive: true,
      boneUploadDirty: false,
      charSkinShare: false,
    });
    setCharCpuFlags({ charAnimRate: false });
    expect(charCpuFlags.animRate).toBe(false);
    setAnimRate(true, { every: [2.4, 0] });
    expect(charCpuFlags.rateEvery).toEqual([2, 1]);
    resetCharCpuFlags();
    expect({ ...charCpuFlags }).toEqual({ ...CHAR_CPU_DEFAULTS });
    expect(CHAR_CPU_DEFAULTS.poseCull).toBe(true);
    expect(CHAR_CPU_DEFAULTS.animRate).toBe(false);
    expect(CHAR_CPU_DEFAULTS.boneDirty).toBe(true);
    expect(CHAR_CPU_DEFAULTS.skinShare).toBe(true);
  });
});

describe('Target 60 fps step (unit 102)', () => {
  afterEach(() => {
    qualityOverrides.current = baseOverrides();
  });

  it('sits after the minimap refresh in the ladder while registered', () => {
    const off = registerQualityStep(ANIM_RATE_STEP, { after: 'minimap' });
    try {
      const ids = qualityLadder().map((s) => s.id);
      expect(ids[ids.indexOf('minimap') + 1]).toBe('charAnimRate');
      expect(ANIM_RATE_STEP.kind).toBe('cpu');
    } finally {
      off();
    }
    expect(qualityLadder().map((s) => s.id)).not.toContain('charAnimRate');
  });

  it('turns the rate on through the overrides, leaving the experiment switch alone', () => {
    expect(animRateOn()).toBe(false);
    const o = baseOverrides();
    ANIM_RATE_STEP.apply(o);
    qualityOverrides.current = o;
    expect(animRateOn()).toBe(true);
    expect(charCpuFlags.animRate).toBe(false);
    expect(charCpuState()).toMatchObject({ charAnimRate: { on: false }, charAnimRateActive: true });
    const s = { outside: false, every: 2, frame: 1, index: 0, fresh: true, snap: false };
    expect(poseSkipOf(needs(), s, { poseCull: true, animRate: animRateOn() })).toBe('rate');
    qualityOverrides.current = baseOverrides();
    expect(animRateOn()).toBe(false);
  });

  it('is not offered when the switch is on already', () => {
    const env = {} as QualityEnv;
    expect(ANIM_RATE_STEP.available?.(env, [])).toBe(true);
    setAnimRate(true);
    expect(ANIM_RATE_STEP.available?.(env, [])).toBe(false);
    expect(animRateOn()).toBe(true);
  });
});

describe('the widened view', () => {
  const W = 1600;
  const H = 900;
  const camera = new THREE.PerspectiveCamera(60, W / H, 0.1, 500);
  // the engine's world root: replay frame (z up) under a −90° x rotation
  const world = new THREE.Group();
  world.rotation.x = WORLD_ROOT_ROTATION_X;
  world.updateMatrixWorld(true);
  // the camera at 1.7 m in the replay frame, looking along replay +y
  camera.position.set(0, 1.7, 0);
  camera.lookAt(0, 1.7, -1);
  camera.updateMatrixWorld(true);
  const culler = (margin: number) => {
    const c = new PoseCuller();
    c.begin(camera, world, W, H, margin);
    return c;
  };

  it('keeps characters in front, skips those behind and far to the side', () => {
    const c = culler(0);
    expect(c.outside([0, 20, 0], 0)).toBe(false);
    expect(c.outside([0, -20, 0], 0)).toBe(true);
    expect(c.outside([27, 20, 0], 0)).toBe(true);
    // just beside the camera: the sphere reaches into the view
    expect(c.outside([0, -1.5, 0], 0)).toBe(false);
  });

  it('counts the screen margin (the name tag) as on screen', () => {
    expect(culler(0).outside([27, 20, 0], 0)).toBe(true);
    expect(culler(200).outside([27, 20, 0], 0)).toBe(false);
  });

  it('never skips a character the draw cull would draw (same camera, its sphere in the root frame)', () => {
    camera.updateMatrixWorld(true);
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    );
    const c = culler(0);
    const root = new THREE.Group();
    world.add(root);
    let skipped = 0;
    for (let x = -60; x <= 60; x += 1.5)
      for (let y = -30; y <= 60; y += 1.5)
        for (const z of [-3, 0, 4])
          for (const yaw of [0, 1.3, -2.6]) {
            root.position.set(x, y, z);
            root.rotation.set(0, 0, yaw);
            root.updateMatrixWorld(true);
            const drawn = frustum.intersectsSphere(CULL_SPHERE.clone().applyMatrix4(root.matrixWorld));
            const out = c.outside([x, y, z], yaw);
            if (out) skipped++;
            expect(out && drawn).toBe(false);
          }
    world.remove(root);
    expect(skipped).toBeGreaterThan(1000);
  });
});

// ── re-entry ──

const sk = resolveSkeleton(mockBones(), 1.728);

/** Packed clip (contract layout): the bind pose (identity local rotations), the thighs swinging if `swing`. */
function clip(duration: number, swing = 0): Uint8Array {
  const parts: number[] = [];
  const dv = new DataView(new ArrayBuffer(4));
  const u8 = (v: number) => parts.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const u32 = (v: number) => {
    dv.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const f32 = (v: number) => {
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const id: Quat = [0, 0, 0, 1];
  const tracks = sk.bones.map((b) => {
    const legs = swing !== 0 && /UpLeg$/.test(b.name ?? '');
    const s = (b.name ?? '').startsWith('Left') ? swing : -swing;
    return {
      bone: b.hash >>> 0,
      ticks: legs ? [0, Math.round(60 * duration), Math.round(120 * duration)] : [0],
      keys: legs ? [id, qx(s), id] : [id],
    };
  });
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(tracks.length);
  u16(120);
  for (const t of tracks) {
    u32(t.bone);
    u8(0);
    u8(0);
    u16(t.ticks.length);
    for (const k of t.ticks) u16(k);
    while (parts.length % 4) u8(0);
    for (const v of t.keys) for (const x of v) f32(x);
  }
  return Uint8Array.from(parts);
}

function library(): AnimLibraryStore {
  const clips = [clip(0.5), clip(1, 0.6)];
  let offset = 0;
  const infos = clips.map((c, i) => {
    const info = {
      uid: String(i + 1),
      name: `c${i}`,
      duration: [0.5, 1][i],
      offset,
      length: c.length,
      tracks: sk.bones.length,
      phases: [0],
    };
    offset += c.length;
    return info;
  });
  const bin = new Uint8Array(offset);
  for (const [i, c] of clips.entries()) bin.set(c, infos[i].offset);
  const loco = (
    set: AnimLocoClip['set'],
    gait: AnimLocoClip['gait'],
    speed: number,
    c: number,
  ): AnimLocoClip => ({
    set,
    gait,
    dir: 0,
    speed,
    lead: 0,
    lift: 0,
    clip: c,
  });
  const lib: AnimLibrary = {
    format: 'r6-anims',
    version: 2,
    builtAt: '',
    bin: 'clips.bin',
    clips: infos,
    melee: [],
    locomotion: [
      loco('stand', 'idle', 0, 0),
      loco('stand', 'walk', 1, 1),
      loco('crouch', 'idle', 0, 0),
      loco('prone', 'idle', 0, 0),
    ],
    reference: { hips: sk.canon[B.Hips][2] },
  };
  return AnimLibraryStore.from(lib, bin);
}

describe('pose on re-entry', () => {
  const store = library();
  // without the foot IK the cycle phase is integrated over distance: the carried state that matters
  const base = createMockRound(3);
  const round: RoundData = { ...base, tracks: base.tracks.map((tr) => ({ ...tr, ik: undefined })) };
  const tl = buildTimeline(round);
  const weapons = weaponIndex(round);
  const FPS = 60;
  const T0 = 20;
  const N = 240;
  // the player who moves the most over the window and stays alive
  const player = (() => {
    let best = 0;
    let bestD = -1;
    for (let i = 0; i < round.players.length; i++) {
      let d = 0;
      let alive = true;
      for (let k = 0; k < N; k += 10) {
        const t = T0 + k / FPS;
        const v = velocityAt(round, i, t);
        d += v ? Math.hypot(v[0], v[1]) : 0;
        alive &&= !!getSceneAt(round, t).players[i]?.alive;
      }
      if (alive && d > bestD) {
        best = i;
        bestD = d;
      }
    }
    return best;
  })();

  /** One frame of the characters system for the player: full pose, the skip, or nothing (state left behind). */
  const frame = (st: DriveState, k: number, mode: 'pose' | 'skip' | 'none'): RigPose | null => {
    const t = T0 + k / FPS;
    const p = getSceneAt(round, t).players[player];
    const o = { dt: 1 / FPS, snap: k === 0 };
    const phase = footPhase(footMarks(round, player), t);
    if (mode === 'skip') {
      const s = stepDrive(round, p, t, st, o);
      advanceLocoPhase(
        sk,
        { crouch: st.crouch, prone: st.prone, speed: s.speed, moveDir: s.moveDir },
        {
          store,
          time: t,
          phase,
          st,
        },
      );
      return null;
    }
    if (mode === 'none') return null;
    const d = drivePlayer(round, tl, p, t, st, { ...o, weapons });
    return (
      animatePose(sk, d.input, { store, time: t, phase, st, death: null, down: null }) ??
      solveRig(sk, d.input)
    );
  };

  it('moves through the walk cycle in the window (the phase is carried state here)', () => {
    expect(footMarks(round, player)).toBeNull();
    const st = newDriveState();
    const phases = new Set<number>();
    for (let k = 0; k < N; k++) {
      frame(st, k, 'pose');
      phases.add(Math.round(st.phase * 100));
    }
    expect(phases.size).toBeGreaterThan(20);
  });

  it('matches the every-frame pose exactly on the frame the player is shown again', () => {
    const every = newDriveState();
    const skipped = newDriveState();
    const stale = newDriveState();
    let a: RigPose | null = null;
    let b: RigPose | null = null;
    let c: RigPose | null = null;
    // shown for 1 s, off screen for 2 s (skipped vs. nothing done), shown again
    const off = (k: number) => k >= 60 && k < 180;
    for (let k = 0; k < N; k++) {
      a = frame(every, k, 'pose');
      b = frame(skipped, k, off(k) ? 'skip' : 'pose');
      c = frame(stale, k, off(k) ? 'none' : 'pose');
      if (k === 180 || k === N - 1) {
        expect({ ...skipped }).toEqual({ ...every });
        expect(b).toEqual(a);
      }
    }
    // the check can fail: without the step the state (and the pose) differ on re-entry
    expect(stale.phase).not.toBe(every.phase);
    expect(c).not.toEqual(a);
  });

  it('matches across the animation rate (every 4th frame posed)', () => {
    const every = newDriveState();
    const rated = newDriveState();
    for (let k = 0; k < N; k++) {
      const a = frame(every, k, 'pose');
      const b = frame(rated, k, rateSkips(k, player, 4) ? 'skip' : 'pose');
      if (b) expect(b).toEqual(a);
    }
    expect({ ...rated }).toEqual({ ...every });
  });

  // CPU per player and frame: the full pose (drive, clip sampling, the rig write and the skin matrices) against
  // the skip's state step. Opt-in (`R6_103_BENCH=1`); on a loaded machine read the ratio, not the absolutes
  it.skipIf(process.env.R6_103_BENCH !== '1')('bench: a pose against the skip step', () => {
    const rig = new SkinnedRig(sk, { material: (m) => m, renderOrder: 0 });
    rig.addProxy(new THREE.MeshBasicMaterial());
    const mesh = rig.group.children.find((c) => (c as THREE.SkinnedMesh).isSkinnedMesh) as THREE.SkinnedMesh;
    const skin = mesh.skeleton as RigFrameSkeleton;
    const run = (mode: 'pose' | 'skip'): number => {
      const st = newDriveState();
      const t0 = performance.now();
      for (let k = 0; k < N; k++) {
        const pose = frame(st, k, mode);
        if (pose) {
          rig.apply(pose.deltas);
          skin.update();
        }
      }
      return ((performance.now() - t0) * 1000) / N;
    };
    const us: Record<'pose' | 'skip', number[]> = { pose: [], skip: [] };
    for (let r = 0; r < 15; r++) for (const m of ['pose', 'skip'] as const) us[m].push(run(m));
    const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
    const p10 = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 10)];
    console.log(
      '[103] bench µs per player-frame',
      JSON.stringify({
        pose: { p10: p10(us.pose), p50: med(us.pose) },
        skip: { p10: p10(us.skip), p50: med(us.skip) },
        bones: sk.bones.length,
      }),
    );
    expect(med(us.skip)).toBeLessThan(med(us.pose));
    rig.dispose();
  });
});

describe('bone writes only when the pose changed (boneUploadDirty)', () => {
  const skeleton = resolveSkeleton();
  const rigWith = () => {
    const rig = new SkinnedRig(skeleton, { material: (m) => m, renderOrder: 0 });
    rig.addProxy(new THREE.MeshBasicMaterial());
    const meshes = rig.group.children.filter(
      (c) => (c as THREE.SkinnedMesh).isSkinnedMesh,
    ) as THREE.SkinnedMesh[];
    const sk = meshes[0].skeleton as RigFrameSkeleton;
    /** Skin matrix recomputations (each one re-uploads the bone texture). */
    const uploads = () => {
      sk.update();
      return sk.updates;
    };
    return { rig, sk, uploads };
  };
  const still = solveRig(skeleton, defaultRigInput());
  const moved = solveRig(skeleton, { ...defaultRigInput(), aimPitch: 0.4 });

  it('skips the write, the skin matrices and the upload of an unchanged pose', () => {
    const { rig, sk, uploads } = rigWith();
    rig.apply(still.deltas);
    expect(uploads()).toBe(1);
    const skips = charCpuStats.boneSkips;
    const matrices = Float32Array.from(sk.boneMatrices as Float32Array);
    rig.apply(solveRig(skeleton, defaultRigInput()).deltas); // equal values, new objects
    expect(uploads()).toBe(1);
    expect(charCpuStats.boneSkips).toBe(skips + 1);
    expect(Float32Array.from(sk.boneMatrices as Float32Array)).toEqual(matrices);
    rig.apply(moved.deltas);
    expect(uploads()).toBe(2);
    expect(Float32Array.from(sk.boneMatrices as Float32Array)).not.toEqual(matrices);
    rig.apply(moved.deltas);
    expect(uploads()).toBe(2);
    rig.dispose();
  });

  it('writes every time with the switch off, after hidden bones, and after explicit joints', () => {
    const { rig, uploads } = rigWith();
    rig.apply(still.deltas);
    expect(uploads()).toBe(1);
    setCharCpuFlags({ boneUploadDirty: false });
    rig.apply(still.deltas);
    expect(uploads()).toBe(2);
    resetCharCpuFlags();
    // the first write after the switch comes back on records the pose, the next equal one is skipped
    rig.apply(still.deltas);
    expect(uploads()).toBe(3);
    rig.apply(still.deltas);
    expect(uploads()).toBe(3);
    // hidden bones (the viewmodel) write and leave nothing to compare against
    rig.apply(still.deltas, () => true);
    expect(uploads()).toBe(4);
    rig.apply(still.deltas);
    expect(uploads()).toBe(5);
    rig.apply(still.deltas);
    expect(uploads()).toBe(5);
    rig.dispose();
  });
});
