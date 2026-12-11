import { quatFromYawPitch, yawPitchFromQuat } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { decodePossession } from '../possession';
import {
  aimSummary,
  calibrateEye,
  DEFAULT_EYE,
  type EyeModel,
  type KillPair,
  killAimSample,
  killAimSamples,
} from './calibrate';
import { resolveRounds, roundContext, roundKillPairs } from './cli';
import { decodePawns, EYE_HEIGHT_BY_STANCE, LEAN_EYE_OFFSET, pawnDecodeStats } from './index';
import {
  BONE,
  CAM_Y10S4,
  cameraAbsent,
  dataView,
  PRE_CAM_COMPONENT,
  parseCameraBlock,
  parseFeet,
  parseHands,
  readTransform,
} from './pawnPayload';

// ── synthetic byte builder ──
class W {
  b: number[] = [];
  u8(...v: number[]) {
    for (const x of v) this.b.push(x & 0xff);
    return this;
  }
  u16(v: number) {
    return this.u8(v, v >> 8);
  }
  u32(v: number) {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  u64(v: bigint | number) {
    const x = BigInt(v);
    return this.u32(Number(x & 0xffffffffn)).u32(Number(x >> 32n));
  }
  f32(...v: number[]) {
    const dv = new DataView(new ArrayBuffer(4));
    for (const x of v) {
      dv.setFloat32(0, x, true);
      for (let i = 0; i < 4; i++) this.b.push(dv.getUint8(i));
    }
    return this;
  }
  raw(b: Uint8Array | number[]) {
    for (const x of b) this.b.push(x);
    return this;
  }
  bytes() {
    return Uint8Array.from(this.b);
  }
}

interface PawnOpts {
  mask?: number;
  pos?: [number, number, number];
  bodyYaw?: number;
  lFoot?: [number, number, number];
  rFoot?: [number, number, number];
  hands?: [number, number];
  cam?: {
    q?: number[];
    zoom?: number;
    speed?: number;
    stance?: number;
    lean?: number;
    magic?: boolean;
    list?: number;
  };
  trailer?: number[];
}

/** A pawn update payload laid out like Y11S3 (transform, feet, filler, hands, camera block). */
function pawnPayload(o: PawnOpts): Uint8Array {
  let mask = o.mask ?? 0x30;
  if (o.pos) mask |= 0x180;
  if (o.bodyYaw !== undefined) mask |= 0x280;
  if (o.cam) mask |= 0x08;
  const w = new W().u32(0xfe857360).u16(mask);
  if (o.pos) w.f32(...o.pos, 0);
  if (o.bodyYaw !== undefined) w.f32(0, 0, Math.sin(o.bodyYaw / 2), Math.cos(o.bodyYaw / 2));
  if (mask & 0x80) w.u8(5);
  w.u8(0, 0, 0, 2);
  const foot = (h: number, p: [number, number, number]) =>
    w
      .u8(0)
      .u32(h)
      .f32(...p, 1, 0, 0, 0, 1, 1);
  if (o.lFoot) foot(BONE.LeftFoot, o.lFoot);
  if (o.rFoot) foot(BONE.RightFoot, o.rFoot);
  w.u8(1, 1, 0, 0, 0).raw(new Array(40).fill(0));
  if (o.hands) {
    w.u8(0x07).u32(BONE.RightHand).u16(0xe4).u64(o.hands[1]).u32(0).u8(6, 0xff, 0xff, 0xff);
    w.u8(0x07).u32(BONE.LeftHand).u16(0xe3).u64(o.hands[0]).u32(0).u8(3, 0xff, 0xff, 0xff);
  }
  w.raw(new Array(64).fill(0));
  if (o.cam) {
    const c = o.cam;
    if (c.magic !== false) {
      w.u32(0xa5b2f3a5).u32(1).f32(-12.5);
      if (c.list) {
        w.u8(c.list);
        for (let i = 0; i < c.list; i++) w.u8(1, 1).u64(0xffffffffffffffffn).f32(-1).u8(0);
      }
    }
    let fl = 0;
    if (c.q) fl |= 0x2;
    if (c.zoom !== undefined) fl |= 0x8;
    if (c.speed !== undefined) fl |= 0x80000;
    if (c.stance !== undefined) fl |= 0x4000;
    if (c.lean !== undefined) fl |= 0x8000;
    w.u32(fl);
    if (c.q) w.f32(...c.q);
    if (c.zoom !== undefined) w.f32(c.zoom);
    if (c.speed !== undefined) w.u32(0xa644fe30).f32(c.speed);
    if (c.stance !== undefined) w.u8(c.stance);
    if (c.lean !== undefined) w.u8(c.lean);
    w.u8(0);
  }
  if (o.trailer) w.u8(...o.trailer);
  return w.bytes();
}

function entityRecord(items: { id: number; payload: Uint8Array }[]): Uint8Array {
  const w = new W().u16(items.length);
  for (const it of items) w.u64(it.id).u32(it.payload.length).raw(it.payload);
  return w.bytes();
}

describe('pawn payload fields', () => {
  it('reads transform, feet, hands and a camera block with the magic header', () => {
    const q = quatFromYawPitch(0.7, -0.2);
    const b = pawnPayload({
      pos: [10, -5, 14.6],
      bodyYaw: 0.7,
      lFoot: [-0.17, 0.23, 0.12],
      rFoot: [-0.02, -0.6, 0.2],
      hands: [0xf00ce260, 0xf00cfdb8],
      cam: { q, zoom: 0.9, speed: 2.5, stance: 1, lean: 2 },
    });
    const dv = dataView(b);
    const mask = dv.getUint16(4, true);
    const tr = readTransform(b, dv, mask);
    expect(tr.pos).toEqual([10, -5, expect.closeTo(14.6, 5)]);
    expect(2 * Math.atan2(tr.q?.[2] ?? 0, tr.q?.[3] ?? 1)).toBeCloseTo(0.7, 5);
    const ft = parseFeet(b, dv, tr.end);
    expect(ft.l?.[1]).toBeCloseTo(0.23, 5);
    expect(ft.r?.[1]).toBeCloseTo(-0.6, 5);
    expect(parseHands(b, dv, ft.end, b.length)).toEqual({
      left: String(0xf00ce260),
      right: String(0xf00cfdb8),
    });
    const c = parseCameraBlock(b, dv, tr.end);
    expect(c).toMatchObject({ zoom: expect.closeTo(0.9, 5), stance: 1, lean: 2, magic: true });
    expect(c?.speed).toBeCloseTo(2.5, 5);
    expect(c?.q?.[2]).toBeCloseTo(q[2], 5);
  });

  it('finds the camera block without the magic header, with the list prefix and with trailers', () => {
    const q = quatFromYawPitch(-2, 0.3);
    for (const cam of [
      { q, magic: false },
      { q, speed: 1.7, list: 1 },
      { q, stance: 2, list: 3 },
    ]) {
      const b = pawnPayload({ pos: [1, 2, 3], cam });
      const dv = dataView(b);
      const c = parseCameraBlock(b, dv, readTransform(b, dv, dv.getUint16(4, true)).end);
      expect(c?.q?.[3]).toBeCloseTo(q[3], 5);
      if ('stance' in cam) expect(c?.stance).toBe(2);
    }
    for (const trailer of [
      [0x10, 0x00],
      [0x07, 1, 0, 1, 2, 3, 4, 5, 6, 7, 8],
    ]) {
      const b = pawnPayload({ pos: [1, 2, 3], cam: { q, lean: 1 }, mask: 0x34, trailer });
      const dv = dataView(b);
      expect(parseCameraBlock(b, dv, 6)?.lean).toBe(1);
    }
    // no camera block at all
    const none = pawnPayload({ pos: [1, 2, 3] });
    expect(parseCameraBlock(none, dataView(none), 6)).toBeNull();
    // header only (nothing changed): an empty block
    const hdr = new W().raw(none).u32(0xa5b2f3a5).u32(1).f32(-3).bytes();
    expect(parseCameraBlock(hdr, dataView(hdr), 6)).toMatchObject({ flags: 0, magic: true });
    // update ending with the 62-byte pre-camera component: no camera block
    const pre = new W()
      .raw(none)
      .u32(PRE_CAM_COMPONENT)
      .u8(1)
      .raw(new Array(37).fill(0))
      .u8(0x10)
      .raw(new Array(19).fill(0))
      .bytes();
    expect(parseCameraBlock(pre, dataView(pre), 6)).toBeNull();
    expect(cameraAbsent(pre, dataView(pre))).toBe(true);
    expect(cameraAbsent(hdr, dataView(hdr))).toBe(false);
    // Y10S4/Y11S1: the same component without its leading u8 (61 bytes); only that layout reads it
    const pre61 = new W()
      .raw(none)
      .u32(PRE_CAM_COMPONENT)
      .raw(new Array(37).fill(0))
      .u8(0x10)
      .raw(new Array(19).fill(0))
      .bytes();
    expect(cameraAbsent(pre61, dataView(pre61), CAM_Y10S4)).toBe(true);
    expect(cameraAbsent(pre61, dataView(pre61))).toBe(false);
    expect(cameraAbsent(pre, dataView(pre), CAM_Y10S4)).toBe(false);
    expect(parseCameraBlock(pre61, dataView(pre61), 6, undefined, CAM_Y10S4)).toBeNull();
  });
});

// ── synthetic round: one defender (Skopós-like shell swap) + one attacker ──
const P0 = 0x1111222233334444n;
const P1 = 0x5555666677778888n;
const SHELL_A = 0xf0000010;
const SHELL_B = 0xf0000020;
const ATT = 0xf0000030;

function synthRound(): { ps: PacketStream; ctx: DecodeContext } {
  const ent: { frame: number; t: number; data: Uint8Array }[] = [];
  let frame = 0;
  for (let t = 0; t < 100; t += 0.035) {
    frame++;
    const items: { id: number; payload: Uint8Array }[] = [];
    const yaw = t * 0.05;
    const q = quatFromYawPitch(yaw, -0.1);
    const step = Math.sin(t * 9);
    items.push({
      id: SHELL_A,
      payload: pawnPayload({
        pos: [t * 0.1, 0, 0],
        bodyYaw: yaw,
        lFoot: [-0.15, 0.3 * step, 0.1],
        rFoot: [0.15, -0.3 * step, 0.1],
        hands: [0xf0000100, t < 30 ? 0xf0000101 : 0xf0000102],
        cam: { q, zoom: t > 50 && t < 52 ? 0.42 : 1, stance: t > 60 ? 1 : 0, speed: 1.5 },
      }),
    });
    // shell B is idle: its position and view are replicated once, long before it is possessed
    if (frame === 1)
      items.push({
        id: SHELL_B,
        payload: pawnPayload({ pos: [50, 50, 0], cam: { q: quatFromYawPitch(3, 0) } }),
      });
    else if (frame % 50 === 0) items.push({ id: SHELL_B, payload: pawnPayload({ cam: { zoom: 1 } }) });
    if (t > 43)
      items.push({ id: ATT, payload: pawnPayload({ pos: [-5, t * 0.05, 3], cam: { q, lean: 1 } }) });
    ent.push({ frame, t, data: entityRecord(items) });
  }
  const w = (fn: (x: W) => void) => {
    const x = new W();
    fn(x);
    return x.bytes();
  };
  const st = w((x) => x.u8(1).u64(P0).u16(0x0439).u8(0, 1, 1).u64(SHELL_A));
  const poss = [
    { frame: 1, t: 10, data: w((x) => x.u8(1).u64(P0).u16(0x0421).u8(0xff).u64(SHELL_B)) },
    { frame: 2, t: 20, data: w((x) => x.u8(1).u64(P0).u16(0x0421).u8(0xff).u64(SHELL_A)) },
    { frame: 3, t: 43.2, data: w((x) => x.u8(1).u64(P1).u16(0x0421).u8(0xff).u64(ATT)) },
    { frame: 4, t: 90, data: w((x) => x.u8(1).u64(P0).u16(0x0401).u64(0)) },
  ];
  const ps = {
    static: (id: number) => (id === CHANNEL.possession ? st : undefined),
    byType: (id: number) => (id === CHANNEL.possession ? poss : id === CHANNEL.entities ? ent : []),
  } as unknown as PacketStream;
  const players = [P0, P1].map((id, index) => ({
    index,
    playerId: id.toString(10),
    profileId: '',
    name: `P${index}`,
    teamIndex: index as 0 | 1,
    alliance: 3,
    operator: {},
    isRecordingPlayer: index === 0,
  }));
  const ctx: DecodeContext = {
    header: {} as DecodeContext['header'],
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
  Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
  return { ps, ctx };
}

describe('decodePawns (synthetic)', () => {
  const { ps, ctx } = synthRound();
  const { tracks } = decodePawns(ps, ctx);
  const [def, att] = tracks;

  it('follows the possessed shell and keeps post-death samples of the last body', () => {
    const at = (t: number) => {
      let i = 0;
      while (i < def.t.length - 1 && def.t[i + 1] <= t) i++;
      return [def.pos[i * 3], def.pos[i * 3 + 1]];
    };
    expect(at(5)[0]).toBeCloseTo(0.5, 1);
    expect(at(15)).toEqual([50, 50]); // idle shell B while possessed: snapshot of its held state
    expect(at(25)[0]).toBeCloseTo(2.5, 1);
    expect(def.t[def.t.length - 1]).toBeGreaterThan(99); // corpse samples after death at 90
    expect(def.presence.map((s) => [s.start, s.end])).toEqual([
      [0, 10],
      [10, 20],
      [20, 90],
    ]);
    expect(att.presence[0].start).toBeCloseTo(43.2, 5); // same spans as decodePossession
    expect(att.t[0]).toBeGreaterThan(43); // pre-possession samples of the first body are kept
  });

  it('switches the view to the possessed shell at the swap time', () => {
    const v = def.view;
    if (!v) throw new Error('no view');
    const heldAt = (t: number) => {
      let i = 0;
      while (i < v.t.length - 1 && v.t[i + 1] <= t) i++;
      return yawPitchFromQuat([v.q[i * 4], v.q[i * 4 + 1], v.q[i * 4 + 2], v.q[i * 4 + 3]]).yaw;
    };
    expect(heldAt(9.9)).toBeCloseTo(9.9 * 0.05, 1);
    expect(heldAt(10)).toBeCloseTo(3, 5);
    expect(heldAt(19.9)).toBeCloseTo(3, 5);
    expect(heldAt(20)).toBeCloseTo(20 * 0.05, 1);
    // shell A's updates while shell B is possessed do not leak into the player's track
    expect(Array.from(def.t).filter((t) => t > 10.01 && t < 19.99)).toHaveLength(0);
  });

  it('builds held view state (zoom, stance, lean, speed) and IK', () => {
    const v = def.view;
    expect(v).toBeDefined();
    if (!v) return;
    expect(v.t.length).toBe(v.zoom.length);
    expect(v.q.length).toBe(v.t.length * 4);
    const idx = (t: number) => v.t.findIndex((x) => x > t);
    expect(v.zoom[idx(51)]).toBeCloseTo(0.42, 5);
    expect(v.zoom[idx(55)]).toBe(1);
    expect(v.stance[idx(70)]).toBe(1);
    expect(v.speed[idx(5)]).toBeCloseTo(1.5, 5);
    expect(att.view?.lean[0]).toBe(1);
    const ik = def.ik;
    expect(ik?.lFoot.length).toBe((ik?.t.length ?? 0) * 3);
    expect(ik?.held.map((h) => h.right)).toEqual([String(0xf0000101), String(0xf0000102)]);
    const s = pawnDecodeStats(ps);
    expect(s?.[String(SHELL_A)].camParsed).toBe(s?.[String(SHELL_A)].camFlagged);
    expect(ctx.warnings).toEqual([]);
  });

  it('kill-aim geometry: a perfect aim has ~0° error and implies the model eye height', () => {
    const eye: EyeModel = { height: [1.6, 1.1, 0.4], lean: [0, 0, 0] };
    const mk = (pos: [number, number, number], q: number[]) =>
      ({
        playerIndex: 0,
        t: Float32Array.of(0, 10),
        pos: Float32Array.of(...pos, ...pos),
        bodyT: new Float32Array(0),
        bodyQ: new Float32Array(0),
        presence: [],
        view: {
          t: Float32Array.of(0),
          q: Float32Array.from(q),
          zoom: Float32Array.of(1),
          stance: Uint8Array.of(0),
          lean: Uint8Array.of(0),
          speed: Float32Array.of(0),
        },
      }) as never;
    // victim 10 m ahead (+Y), chest at 0.825 × 1.6 = 1.32
    const pitch = Math.atan2(1.6 * (1.354 / 1.641) - 1.6, 10);
    const killer = mk([0, 0, 0], quatFromYawPitch(0, pitch));
    const victim = mk([0, 10, 0], [0, 0, 0, 1]);
    const s = killAimSample(killer, victim, { t: 5, killer: 0, victim: 1, headshot: false }, eye);
    expect(s?.angleChest).toBeLessThan(0.01);
    expect(s?.impliedHeight).toBeCloseTo(1.6, 3);
    expect(s?.impliedLateral).toBeCloseTo(0, 5);
  });

  it('exports calibrated constants in plausible ranges', () => {
    expect(EYE_HEIGHT_BY_STANCE[0]).toBeGreaterThan(EYE_HEIGHT_BY_STANCE[1]);
    expect(EYE_HEIGHT_BY_STANCE[1]).toBeGreaterThan(EYE_HEIGHT_BY_STANCE[2]);
    expect(LEAN_EYE_OFFSET[1]).toBeLessThan(0);
    expect(LEAN_EYE_OFFSET[2]).toBeGreaterThan(0);
  });
});

// ── real data (R6_REAL=1) ──
const env = testEnv();
describe.skipIf(!env.realReplays)('pawn & view tracks on the real corpus', () => {
  const files = corpus().flatMap((m) => corpusRounds(m));
  const model: EyeModel = { height: [...EYE_HEIGHT_BY_STANCE], lean: [...LEAN_EYE_OFFSET] };

  it('attributes every header player, parses camera blocks and gives plausible view state', async () => {
    expect(files.length).toBeGreaterThan(0);
    let flagged = 0;
    let parsed = 0;
    const speedByStance: number[][] = [[], [], []];
    let yawN = 0;
    let yawOk = 0;
    let zoomBad = 0;
    let zoomN = 0;
    const plantedZ: number[] = [];
    for (const f of files) {
      const ps = await PacketStream.open(f);
      const ctx = roundContext(ps);
      Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
      const { tracks } = decodePawns(ps, ctx);
      expect(tracks).toHaveLength(ctx.players.length);
      for (const tr of tracks) {
        expect(tr.t.length, `${f} player ${tr.playerIndex} positions`).toBeGreaterThan(100);
        expect(tr.view?.t.length ?? 0, `${f} player ${tr.playerIndex} view`).toBeGreaterThan(100);
        expect(tr.presence.length).toBeGreaterThan(0);
        // plausible positions (metres, Z up)
        for (let i = 0; i < tr.t.length; i += 50) {
          expect(Math.abs(tr.pos[i * 3])).toBeLessThan(400);
          expect(Math.abs(tr.pos[i * 3 + 2])).toBeLessThan(200);
        }
        const v = tr.view;
        if (!v) continue;
        for (let i = 0; i < v.t.length; i++) {
          expect(v.stance[i]).toBeLessThanOrEqual(2);
          expect(v.lean[i]).toBeLessThanOrEqual(2);
          zoomN++;
          if (!(v.zoom[i] > 0.3 && v.zoom[i] <= 1.0001)) zoomBad++;
          if (i && v.speed[i] > 0.3 && v.speed[i] !== v.speed[i - 1])
            speedByStance[v.stance[i]].push(v.speed[i]);
        }
        // body yaw vs view yaw
        for (let i = 0; i < tr.bodyT.length; i += 3) {
          const t = tr.bodyT[i];
          let j = 0;
          let lo = 0;
          let hi = v.t.length - 1;
          while (lo <= hi) {
            const m = (lo + hi) >> 1;
            if (v.t[m] <= t) {
              j = m;
              lo = m + 1;
            } else hi = m - 1;
          }
          if (v.t[j] !== t) continue;
          const [x, y, z, w] = [v.q[j * 4], v.q[j * 4 + 1], v.q[j * 4 + 2], v.q[j * 4 + 3]];
          const vy = Math.atan2(-(2 * (x * y - w * z)), 1 - 2 * (x * x + z * z));
          const by = 2 * Math.atan2(tr.bodyQ[i * 4 + 2], tr.bodyQ[i * 4 + 3]);
          let d = Math.abs(vy - by) % (2 * Math.PI);
          if (d > Math.PI) d = 2 * Math.PI - d;
          yawN++;
          if (d < (0.5 * Math.PI) / 180) yawOk++;
        }
        const ik = tr.ik;
        if (ik)
          for (let i = 0; i < ik.t.length; i += 20)
            plantedZ.push(Math.min(ik.lFoot[i * 3 + 2], ik.rFoot[i * 3 + 2]));
      }
      for (const s of Object.values(pawnDecodeStats(ps) ?? {})) {
        flagged += s.camFlagged;
        parsed += s.camParsed;
      }
    }
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    expect(parsed / flagged).toBeGreaterThanOrEqual(0.99);
    expect(zoomBad / zoomN).toBeLessThan(0.001);
    expect(yawOk / yawN).toBeGreaterThanOrEqual(0.95);
    // standing faster than crouching faster than prone
    expect(med(speedByStance[0])).toBeGreaterThan(med(speedByStance[1]));
    expect(med(speedByStance[1])).toBeGreaterThan(med(speedByStance[2]));
    expect(med(speedByStance[0])).toBeGreaterThan(2);
    expect(med(speedByStance[0])).toBeLessThan(6);
    // planted foot near the skeleton's bind foot height (0.114)
    expect(med(plantedZ)).toBeGreaterThan(0.03);
    expect(med(plantedZ)).toBeLessThan(0.2);
  }, 600_000);

  it('kill aim: chest p50 ≤ 2.5°, p90 ≤ 12° over ≥ 40 kills with the exported eye model', async () => {
    const pairs: KillPair[] = [];
    for (const f of files) pairs.push(...(await roundKillPairs(f)).pairs);
    expect(pairs.length).toBeGreaterThanOrEqual(40);
    const s = aimSummary(killAimSamples(pairs, model));
    expect(s.chest.p50).toBeLessThanOrEqual(2.5);
    expect(s.chest.p90).toBeLessThanOrEqual(12);
    // the prior (research) model is also within the documented range
    expect(aimSummary(killAimSamples(pairs, DEFAULT_EYE)).chest.p50).toBeLessThan(3);
    // re-calibration reproduces the exported constants
    const cal = calibrateEye(pairs);
    for (let st = 0; st < 3; st++) expect(cal.model.height[st]).toBeCloseTo(EYE_HEIGHT_BY_STANCE[st], 1);
  }, 600_000);

  it('resolves corpus rounds for the CLI', async () => {
    expect((await resolveRounds([])).length).toBe(files.length);
  });
});
