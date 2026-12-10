/**
 * Unit 45: game clips on the rig — library loading / lookup, clip FK on skeletons with rotated binds,
 * canonical deltas, the melee layer (upper body vs whole body, weapon on the right hand, weights) and the
 * seek-exact swing lookup.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimClipData,
  type AnimLibrary,
  type BoneInfo,
  crc32,
  createMockRound,
  decodeAnimClip,
  type GameEvent,
  mockBones,
  type Quat,
  type Vec3,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  AnimLibraryStore,
  CURVE_FADE,
  canonChain,
  clipCanonDeltas,
  clipSkeleton,
  clipWeight,
  type MeleeClip,
  meleeLayer,
  meleePosture,
  sampleClipWorld,
  UPPER_BODY,
  worldScratch,
} from './anim';
import { deltaApply, qmul, qrot, qx, qz, vdist } from './math3';
import { defaultRigInput, solveRig } from './rig';
import { B, CANON, inverseBindRotation, resolveSkeleton } from './skeleton';
import { buildTimeline, meleeClipAt } from './timeline';

// ── helpers ──

interface T {
  bone: number;
  kind: 0 | 1 | 2;
  ticks: number[];
  values: number[][];
}

/** Packed clip bytes (contract layout). */
function pack(duration: number, tracks: T[]): Uint8Array {
  const parts: number[] = [];
  const u8 = (v: number) => parts.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const u32 = (v: number) => {
    const d = new DataView(new ArrayBuffer(4));
    d.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(d.getUint8(i));
  };
  const f32 = (v: number) => {
    const d = new DataView(new ArrayBuffer(4));
    d.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(d.getUint8(i));
  };
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(tracks.length);
  u16(120);
  for (const t of tracks) {
    u32(t.bone);
    u8(t.kind);
    u8(0);
    u16(t.ticks.length);
    for (const k of t.ticks) u16(k);
    while (parts.length % 4) u8(0);
    for (const v of t.values) for (const x of v) f32(x);
  }
  return Uint8Array.from(parts);
}

const rot = (name: string, ticks: number[], values: Quat[]): T => ({
  bone: crc32(name) >>> 0,
  kind: 0,
  ticks,
  values,
});
const clipOf = (duration: number, tracks: T[]): AnimClipData =>
  decodeAnimClip(pack(duration, tracks)) as AnimClipData;

/** Mock bones with a different bind rotation per bone (like the game skeletons). */
function rotatedBones(): BoneInfo[] {
  return mockBones().map((b, i) => {
    const q = qmul(qz(0.7 * i + 0.3), qx(0.4 * (i % 5) - 0.9));
    const p = b.bindPos as Vec3;
    // world = [R | p]; inverse = [Rᵀ | −Rᵀp], column-major
    const c0 = qrot(q, [1, 0, 0]);
    const c1 = qrot(q, [0, 1, 0]);
    const c2 = qrot(q, [0, 0, 1]);
    const t = [
      -(c0[0] * p[0] + c0[1] * p[1] + c0[2] * p[2]),
      -(c1[0] * p[0] + c1[1] * p[1] + c1[2] * p[2]),
      -(c2[0] * p[0] + c2[1] * p[1] + c2[2] * p[2]),
    ];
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

const qclose = (a: Readonly<Quat>, b: Readonly<Quat>) =>
  Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);

const skRot = resolveSkeleton(rotatedBones(), 1.728);
const skMock = resolveSkeleton(mockBones(), 1.728);

/** Bind-local rotation of a bone (what a game clip stores for the bind pose). */
function bindLocal(sk: typeof skRot, name: string): Quat {
  const i = sk.byName.get(name) as number;
  const b = sk.bones[i];
  const pq = b.parent >= 0 ? sk.bones[b.parent].bindQ : ([0, 0, 0, 1] as Quat);
  return qmul([-pq[0], -pq[1], -pq[2], pq[3]], b.bindQ);
}

// ── tests ──

describe('skeleton bind rotations', () => {
  it('recovers the bind orientation from an inverse bind matrix', () => {
    const bones = rotatedBones();
    for (const [i, b] of bones.entries()) {
      const q = qmul(qz(0.7 * i + 0.3), qx(0.4 * (i % 5) - 0.9));
      expect(qclose(inverseBindRotation(b.inverseBind as number[]), q)).toBeCloseTo(1, 6);
    }
    expect(skMock.bones[0].bindQ).toEqual([0, 0, 0, 1]);
  });
});

describe('clip forward kinematics', () => {
  it('a clip that holds the bind-local rotations poses the bind pose (identity deltas)', () => {
    const cs = clipSkeleton(skRot);
    expect(cs).not.toBeNull();
    if (!cs) return;
    const names = ['Hips', 'Spine', 'Spine1', 'Spine2', 'LeftArm', 'LeftForeArm', 'RightUpLeg'];
    const clip = clipOf(
      1,
      names.map((n) => rot(n, [0], [bindLocal(skRot, n)])),
    );
    const D = clipCanonDeltas(skRot, cs, sampleClipWorld(cs, clip, 0.5));
    for (let c = 0; c < CANON.length; c++) {
      expect(qclose(D[c].q, [0, 0, 0, 1]), CANON[c]).toBeCloseTo(1, 5);
      expect(vdist(D[c].p, D[c].b), CANON[c]).toBeLessThan(1e-6);
    }
  });

  it('rotations interpolate between keys and keep bone lengths', () => {
    const cs = clipSkeleton(skRot);
    if (!cs) throw new Error('no clip skeleton');
    const arm = bindLocal(skRot, 'LeftArm');
    const raised = qmul(arm, qx(Math.PI / 2));
    const clip = clipOf(1, [rot('LeftArm', [0, 120], [arm, raised])]);
    const at = (t: number) => clipCanonDeltas(skRot, cs, sampleClipWorld(cs, clip, t));
    const C = skRot.canon;
    const hand = (t: number) => deltaApply(at(t)[B.LeftHand], C[B.LeftHand]);
    const len = vdist(C[B.LeftArm], C[B.LeftHand]);
    expect(vdist(hand(0), C[B.LeftHand])).toBeLessThan(1e-6);
    for (const t of [0.25, 0.5, 1])
      expect(vdist(deltaApply(at(t)[B.LeftArm], C[B.LeftArm]), hand(t))).toBeCloseTo(len, 6);
    // half way = half the angle: the hand is between rest and raised, off both
    expect(vdist(hand(0.5), hand(0))).toBeGreaterThan(0.1);
    expect(vdist(hand(0.5), hand(1))).toBeGreaterThan(0.1);
    // the other arm does not move
    expect(vdist(deltaApply(at(1)[B.RightHand], C[B.RightHand]), C[B.RightHand])).toBeLessThan(1e-6);
  });

  it('needs an asset skeleton (the default A-pose skeleton plays procedurally)', () => {
    expect(clipSkeleton(resolveSkeleton())).toBeNull();
  });
});

describe('melee layer', () => {
  const swing = (posture: 'stand' | 'prone'): MeleeClip => {
    const data = clipOf(1, [
      rot('Spine', [0, 28, 120], [bindLocal(skMock, 'Spine'), qz(-0.4), bindLocal(skMock, 'Spine')]),
      rot('LeftArm', [0, 28, 120], [[0, 0, 0, 1], qx(1.4), [0, 0, 0, 1]]),
      rot('RightArm', [0, 120], [qx(0.8), qx(0.8)]),
      ...(posture === 'prone' ? [rot('Hips', [0], [qx(-1.4)])] : []),
      { bone: CURVE_FADE, kind: 2 as const, ticks: [0, 4, 100, 120], values: [[1], [0], [0], [1]] },
    ]);
    return {
      index: 0,
      info: {
        uid: '1',
        name: 'Knife_Hit',
        duration: 1,
        offset: 0,
        length: 0,
        tracks: 5,
        phases: [0, 28 / 120, 1],
      },
      data,
      posture,
      impact: 28 / 120,
    };
  };
  const base = solveRig(skMock, defaultRigInput());

  it('weights: 0 outside the clip, the game fade curve inside, short edges', () => {
    const c = swing('stand').data;
    expect(clipWeight(c, -0.01)).toBe(0);
    expect(clipWeight(c, 1.01)).toBe(0);
    expect(clipWeight(c, 0.02)).toBeLessThan(0.3);
    expect(clipWeight(c, 0.4)).toBe(1);
    expect(clipWeight(c, 0.95)).toBeLessThan(0.5);
    expect(meleeLayer(skMock, base, { clip: swing('stand'), t: -0.1 }, 0)).toBe(base);
  });

  it('standing: replaces the upper body on the posed spine, keeps the legs, weapon rides the right hand', () => {
    const play = { clip: swing('stand'), t: 0.4 };
    const out = meleeLayer(skMock, base, play, 0);
    for (const c of [B.Hips, B.LeftUpLeg, B.LeftLeg, B.LeftFoot, B.RightFoot])
      expect(out.deltas[c]).toEqual(base.deltas[c]);
    expect(vdist(out.deltas[B.Spine].p, base.deltas[B.Spine].p)).toBeLessThan(1e-9);
    for (const c of UPPER_BODY.filter((x) => x !== B.Spine))
      expect(out.deltas[c]).not.toEqual(base.deltas[c]);
    // the left arm stabs forward (+Y)
    const C = skMock.canon;
    const hand = (p: typeof out) => deltaApply(p.deltas[B.LeftHand], C[B.LeftHand]);
    expect(hand(out)[1]).toBeGreaterThan(C[B.LeftHand][1] + 0.15);
    // weapon keeps its transform relative to the right hand
    if (!base.weapon || !out.weapon) throw new Error('weapon');
    const rel = (p: typeof out) => {
      const h = p.deltas[B.RightHand];
      const w = p.weapon as NonNullable<typeof p.weapon>;
      const inv: Quat = [-h.q[0], -h.q[1], -h.q[2], h.q[3]];
      return { q: qmul(inv, w.q), p: qrot(inv, [w.p[0] - h.p[0], w.p[1] - h.p[1], w.p[2] - h.p[2]]) };
    };
    expect(vdist(rel(out).p, rel(base).p)).toBeLessThan(1e-9);
    expect(qclose(rel(out).q, rel(base).q)).toBeCloseTo(1, 9);
    // eye / chest follow the new deltas
    expect(out.eye).not.toEqual(base.eye);
  });

  it('turns a standing swing to the aim yaw', () => {
    const straight = meleeLayer(skMock, base, { clip: swing('stand'), t: 0.4 }, 0);
    const turned = meleeLayer(skMock, base, { clip: swing('stand'), t: 0.4 }, 0.8);
    const C = skMock.canon;
    const h0 = deltaApply(straight.deltas[B.LeftHand], C[B.LeftHand]);
    const h1 = deltaApply(turned.deltas[B.LeftHand], C[B.LeftHand]);
    const s = straight.deltas[B.Spine].p;
    const ang = (h: Vec3) => Math.atan2(h[0] - s[0], h[1] - s[1]);
    expect(ang(h0) - ang(h1)).toBeCloseTo(0.8, 5);
  });

  it('prone: the whole body comes from the clip', () => {
    const out = meleeLayer(skMock, base, { clip: swing('prone'), t: 0.4 }, 0);
    expect(out.deltas[B.LeftFoot]).not.toEqual(base.deltas[B.LeftFoot]);
    expect(qclose(out.deltas[B.Hips].q, qx(-1.4))).toBeCloseTo(1, 5);
    expect(meleePosture(1)).toBe('prone');
    expect(meleePosture(0.2)).toBe('stand');
  });
});

describe('melee clip timing (seek-exact)', () => {
  const round = (events: GameEvent[]) => ({ ...createMockRound(1), events });

  it('aligns the impact phase on the event time; latest swing wins; outcome per swing', () => {
    const tl = buildTimeline(
      round([
        { kind: 'melee', t: 10, player: 2, victim: 5, hit: true },
        { kind: 'melee', t: 10.6, player: 2, hit: false },
        { kind: 'melee', t: 20, player: 2, victim: 6 },
      ]),
    );
    const pt = tl.players[2];
    expect(Array.from(pt.meleeHit)).toEqual([1, 0, 1]);
    const imp = 28 / 120;
    expect(meleeClipAt(pt.melees, 10 - imp - 0.01, imp, 1)).toBeNull();
    const at10 = meleeClipAt(pt.melees, 10, imp, 1);
    expect(at10?.index).toBe(0);
    expect(at10?.t).toBeCloseTo(imp, 9);
    const a = meleeClipAt(pt.melees, 10.5, imp, 1);
    expect(a?.index).toBe(1); // the second swing's clip has started (10.6 − 0.233)
    expect(a?.t).toBeCloseTo(10.5 - (10.6 - imp), 9);
    expect(meleeClipAt(pt.melees, 11.5, imp, 1)).toBeNull();
    // pure function of t: the same answer whatever was asked before
    expect(meleeClipAt(pt.melees, 10.5, imp, 1)).toEqual(a);
  });
});

describe('animation library store', () => {
  const lib = (): { lib: AnimLibrary; bin: Uint8Array } => {
    const hit = pack(1, [rot('Spine', [0], [[0, 0, 0, 1]])]);
    const miss = pack(1, [rot('Spine', [0], [qz(0.1)])]);
    const bin = new Uint8Array(hit.length + miss.length);
    bin.set(hit);
    bin.set(miss, hit.length);
    const info = (name: string, offset: number, length: number) => ({
      uid: '1',
      name,
      duration: 1,
      offset,
      length,
      tracks: 1,
      phases: [0, 0.25, 1],
    });
    return {
      bin,
      lib: {
        format: 'r6-anims',
        version: 1,
        builtAt: '',
        bin: 'clips.bin',
        clips: [info('Knife_Hit', 0, hit.length), info('Knife_Missed', hit.length, miss.length)],
        melee: [
          { kind: 'knife', posture: 'stand', outcome: 'hit', clip: 0 },
          { kind: 'knife', posture: 'stand', outcome: 'miss', clip: 1 },
          { kind: 'knife', posture: 'prone', outcome: 'hit', clip: 0 },
        ],
      },
    };
  };

  it('loads manifest + clip file through fetch and looks up melee clips with fallbacks', async () => {
    const { lib: l, bin } = lib();
    const urls: string[] = [];
    const s = new AnimLibraryStore(async (url) => {
      urls.push(url);
      if (url.endsWith('library.json'))
        return new TextEncoder().encode(JSON.stringify(l)).buffer as ArrayBuffer;
      if (url.endsWith('clips.bin')) return bin.slice().buffer;
      return null;
    });
    expect(await s.load()).toBe(true);
    expect(s.ready).toBe(true);
    expect(urls.map((u) => u.split('/').slice(-2).join('/'))).toEqual([
      'anims/library.json',
      'anims/clips.bin',
    ]);
    expect(s.melee('knife', 'stand', 'miss')?.info.name).toBe('Knife_Missed');
    expect(s.melee('knife', 'prone', 'miss')?.info.name).toBe('Knife_Hit'); // other outcome
    expect(s.melee('gunButt', 'stand', 'hit')?.info.name).toBe('Knife_Hit'); // knife fallback
    expect(s.melee('knife', 'proneBack', 'hit')).toBeUndefined();
    expect(s.melee('knife', 'stand', 'hit')?.impact).toBe(0.25);
    expect(s.clip(0)).toBe(s.clip(0)); // decoded once
  });

  it('a missing library is retried after the retry interval only', async () => {
    let calls = 0;
    const s = new AnimLibraryStore(async () => {
      calls++;
      return null;
    }, 1000);
    s.poll(0);
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.state).toBe('missing');
    const n = calls;
    s.poll(500);
    expect(calls).toBe(n);
    s.poll(1500);
    expect(s.state).toBe('loading');
    const { lib: l, bin } = lib();
    expect(AnimLibraryStore.from(l, bin).melee('knife', 'stand', 'hit')).toBeDefined();
  });

  it('unit 123: a library built without the melee machine has no melee clip (the procedural swing plays)', () => {
    const { lib: l, bin } = lib();
    const s = AnimLibraryStore.from(
      { ...l, melee: [], warnings: ['melee: state machine not found (…)'] },
      bin,
    );
    expect(s.ready).toBe(true);
    for (const k of ['knife', 'punch', 'gunButt'] as const)
      expect(s.melee(k, 'stand', 'hit')).toBeUndefined();
  });
});

describe('sampling only the canonical chain (unit 120)', () => {
  /** The rotated mock bones plus bones nothing canonical hangs off: fingers, a face bone, a second root. */
  function extraBones(): BoneInfo[] {
    const bones = rotatedBones();
    const at = (name: string) => bones.findIndex((b) => b.name === name);
    const extra = (name: string, parent: number, pos: Vec3): BoneInfo => ({
      hash: crc32(name),
      name,
      parent,
      inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -pos[0], -pos[1], -pos[2], 1],
      bindPos: pos,
    });
    bones.push(extra('LeftHandIndex1', at('LeftHand'), [0.55, 0.02, 1.4]));
    bones.push(extra('FaceJaw', at('Head'), [0, 0.08, 1.62]));
    bones.push(extra('PropRoot', -1, [0.3, 0.3, 0.1]));
    bones.push(extra('LeftHandIndex2', bones.length - 3, [0.58, 0.02, 1.39]));
    return bones;
  }
  const sk = resolveSkeleton(extraBones(), 1.728);

  it('poses the canonical bones to the bit as the whole-skeleton sampling, reusing one pose', () => {
    const cs = clipSkeleton(sk);
    if (!cs) throw new Error('no clip skeleton');
    const chain = Array.from(canonChain(cs));
    expect(chain.length).toBeLessThan(cs.n);
    for (const name of ['LeftHandIndex1', 'LeftHandIndex2', 'FaceJaw', 'PropRoot'])
      expect(chain).not.toContain(sk.byName.get(name));
    // parents first, every parent in the set
    for (const i of chain)
      if (cs.parent[i] >= 0) expect(chain.indexOf(cs.parent[i])).toBeLessThan(chain.indexOf(i));
    const names = [
      'Hips',
      'Spine',
      'Spine2',
      'Neck',
      'LeftArm',
      'LeftHand',
      'LeftHandIndex1',
      'FaceJaw',
      'PropRoot',
    ];
    const clipA = clipOf(
      1,
      names.map((n, k) =>
        rot(n, [0, 60, 120], [bindLocal(sk, n), qmul(bindLocal(sk, n), qx(0.3 + 0.1 * k)), bindLocal(sk, n)]),
      ),
    );
    const clipB = clipOf(
      2,
      names.slice(2).map((n, k) => rot(n, [0, 240], [qmul(bindLocal(sk, n), qz(0.2 * k)), bindLocal(sk, n)])),
    );
    const scratch = worldScratch(cs);
    expect(worldScratch(cs)).toBe(scratch);
    for (const [clip, t] of [
      [clipA, 0.37],
      [clipB, 1.21],
      [clipA, 0.9],
      [clipB, 0],
    ] as const) {
      const full = clipCanonDeltas(sk, cs, sampleClipWorld(cs, clip, t));
      const only = clipCanonDeltas(sk, cs, sampleClipWorld(cs, clip, t, scratch, canonChain(cs)));
      expect(only).toEqual(full);
    }
  });

  // CPU per sample of a 3P aim clip on a game-sized skeleton (~120 bones, most of them fingers, face and gear):
  // the whole skeleton into a new pose against the canonical chain into the reused one. Opt-in (`R6_120_BENCH=1`)
  it.skipIf(process.env.R6_120_BENCH !== '1')('bench: whole skeleton against the canonical chain', () => {
    const bones = rotatedBones();
    const base = bones.length;
    for (let k = 0; bones.length < 120; k++) {
      const parent = k % 3 === 0 ? base - 1 - (k % base) : bones.length - 1;
      const pos: Vec3 = [0.01 * k, 0.02, 1 + 0.003 * k];
      bones.push({
        hash: crc32(`Extra${k}`),
        name: `Extra${k}`,
        parent,
        inverseBind: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -pos[0], -pos[1], -pos[2], 1],
        bindPos: pos,
      });
    }
    const big = resolveSkeleton(bones, 1.728);
    const cs = clipSkeleton(big);
    if (!cs) throw new Error('no clip skeleton');
    const ticks = Array.from({ length: 31 }, (_, i) => i * 4);
    const clip = clipOf(
      1,
      bones.map((b) =>
        rot(
          b.name as string,
          ticks,
          ticks.map((_, i) => qmul(bindLocal(big, b.name as string), qx(0.01 * i))),
        ),
      ),
    );
    const N = 2000;
    const run = (chain: boolean): number => {
      const t0 = performance.now();
      for (let k = 0; k < N; k++) {
        const t = (k % 97) / 97;
        const w = chain
          ? sampleClipWorld(cs, clip, t, worldScratch(cs), canonChain(cs))
          : sampleClipWorld(cs, clip, t);
        clipCanonDeltas(big, cs, w);
      }
      return ((performance.now() - t0) * 1000) / N;
    };
    const us: Record<'whole' | 'chain', number[]> = { whole: [], chain: [] };
    for (let r = 0; r < 11; r++) for (const m of ['whole', 'chain'] as const) us[m].push(run(m === 'chain'));
    const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
    console.log(
      '[120] bench µs per sample',
      JSON.stringify({
        bones: cs.n,
        chain: canonChain(cs).length,
        whole: med(us.whole),
        canon: med(us.chain),
      }),
    );
    expect(med(us.chain)).toBeLessThan(med(us.whole));
  });
});
