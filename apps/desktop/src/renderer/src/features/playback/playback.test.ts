import { floorForZ } from '@r6/game-data';
import { createMockRound, lowerIndex, type PlayerTrack, type RoundData, sampleVec3 } from '@r6/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSceneAt, HOLD_BLEND, holdAlpha, roundFloors } from './scene';
import { playerAtSlot, playerSlots, slotKeyLabel } from './slots';
import { onEnded, onSeek, playback, playbackClock, SPEEDS, usePlayback } from './store';

const angle = (a: number[], b: number[]) => {
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, d));
};

/** Minimal single-player round with a hand-made position / view track. */
function syntheticRound(t: number[], pos: number[], q?: number[]): RoundData {
  const base = createMockRound(1);
  const tr: PlayerTrack = {
    playerIndex: 0,
    t: Float32Array.from(t),
    pos: Float32Array.from(pos),
    bodyT: q ? Float32Array.from(t) : new Float32Array(0),
    bodyQ: q ? Float32Array.from(q) : new Float32Array(0),
    presence: [],
  };
  return {
    ...base,
    players: [base.players[0]],
    tracks: [tr],
    events: [],
    devices: [],
    weapons: [],
    health: [],
  };
}

describe('getSceneAt (mock round)', () => {
  const round = createMockRound(1);

  it('returns all players with finite positions', () => {
    const s = getSceneAt(round, 60);
    expect(s.players).toHaveLength(10);
    for (const p of s.players) for (const v of p.pos) expect(Number.isFinite(v)).toBe(true);
  });

  it('kill at t=70 makes player 1 dead (deadFor, presence until despawn) and feeds the kill feed', () => {
    expect(getSceneAt(round, 69.9).players[1].alive).toBe(true);
    const s = getSceneAt(round, 71);
    expect(s.players[1].alive).toBe(false);
    expect(s.players[1].deadFor).toBeCloseTo(1, 5);
    expect(s.players[1].speed).toBe(0);
    expect(s.players[1].present).toBe(true); // body lingers 3.5 s (presence span)
    expect(getSceneAt(round, 74).players[1].present).toBe(false);
    expect(s.recentKills.some((k) => k.victim === 1 && k.headshot)).toBe(true);
    expect(getSceneAt(round, 90).recentKills.some((k) => k.victim === 1)).toBe(false);
    // newest last
    const feed = getSceneAt(round, 128).recentKills;
    expect(feed.map((k) => k.t)).toEqual([125]);
  });

  it('DBNO spans end on revive', () => {
    expect(getSceneAt(round, 94.5).players[2].dbno).toBe(false);
    expect(getSceneAt(round, 96).players[2].dbno).toBe(true);
    expect(getSceneAt(round, 102).players[2].dbno).toBe(false);
    expect(getSceneAt(round, 102).players[2].alive).toBe(true);
  });

  it('applies operator swaps from events (header operator = end of round)', () => {
    const before = getSceneAt(round, 10).players[6].operator;
    expect(before.key).toBe('smoke');
    expect(before.side).toBe('defender'); // filled from @r6/game-data
    const after = getSceneAt(round, 20).players[6].operator;
    expect(after).toBe(round.players[6].operator);
    // stable identity between calls (cheap React memo)
    expect(getSceneAt(round, 11).players[6].operator).toBe(before);
  });

  it('tracks defuser state and phases', () => {
    expect(getSceneAt(round, 10).phase).toBe('prep');
    expect(getSceneAt(round, 60).phase).toBe('action');
    expect(getSceneAt(round, 152).defuser.state).toBe('planting');
    expect(getSceneAt(round, 158).defuser.state).toBe('planted');
    expect(getSceneAt(round, 158).defuser.pos).toEqual(expect.any(Array));
    expect(getSceneAt(round, 158).phase).toBe('postPlant');
    expect(getSceneAt(round, 182).defuser.state).toBe('defusing');
    expect(getSceneAt(round, 190).defuser.state).toBe('planted');
    expect(getSceneAt(round, 203).defuser.state).toBe('defused');
    expect(getSceneAt(round, 205).phase).toBe('end');
  });

  it('scores switch at the round end event', () => {
    expect(getSceneAt(round, 202).scores).toEqual(round.header.startingScores);
    expect(getSceneAt(round, 203.5).scores).toEqual(round.header.finalScores);
  });

  it('round clock counts down inside a phase and never sweeps across phase changes', () => {
    expect(getSceneAt(round, 30.5).clock).toBeCloseTo(14.5, 3);
    const c = getSceneAt(round, 44.5).clock ?? -1;
    expect(c).toBeGreaterThanOrEqual(0.4);
    expect(c).toBeLessThanOrEqual(1);
    expect(getSceneAt(round, 45.5).clock).toBeCloseTo(179.5, 3);
    expect(getSceneAt(round, 160).clock).toBeCloseTo(42, 3);
  });

  it('assigns floors via @r6/game-data floorForZ with hysteresis', () => {
    expect(getSceneAt(round, 60).players[0].floor).toBe('1F');
    expect(getSceneAt(round, 60).players[8].floor).toBe('2F');
    // player 0 climbs the stairs 137 → 143 s (z 0 → 3.4); just past the 1F/2F boundary it stays 1F
    const tr = round.tracks[0];
    let tHyst: number | undefined;
    for (let i = 0; i < tr.t.length; i++) {
      const z = tr.pos[i * 3 + 2];
      if (z > 2.25 && z < 2.55) {
        tHyst = tr.t[i];
        break;
      }
    }
    expect(tHyst).toBeDefined();
    const t = tHyst as number;
    const z = getSceneAt(round, t).players[0].pos[2];
    expect(floorForZ(round.mapKey, z)).toBe('2F'); // without history
    expect(getSceneAt(round, t).players[0].floor).toBe('1F'); // hysteresis
    expect(getSceneAt(round, 145).players[0].floor).toBe('2F');
  });

  it('passes foot IK through (local feet targets)', () => {
    const tr = round.tracks[0];
    const i = 400;
    const s = getSceneAt(round, tr.t[i]);
    const ik = s.players[0].ik;
    expect(ik).toBeDefined();
    expect(ik?.lFoot[0]).toBeCloseTo(tr.ik?.lFoot[i * 3] ?? Number.NaN, 5);
    expect(ik?.rFoot[2]).toBeCloseTo(tr.ik?.rFoot[i * 3 + 2] ?? Number.NaN, 5);
  });

  it('samples the active weapon, health, viewing and devices', () => {
    const s = getSceneAt(round, 83);
    expect(s.players[0].weapon?.name).toBe('556XI');
    expect(s.players[0].weapon?.magazine).toBeLessThan(30);
    expect(s.players[0].hp).toBeCloseTo(0.7, 5);
    expect(getSceneAt(round, 75).players[1].hp).toBe(0);
    expect(getSceneAt(round, 20).players[0].viewing).toBeDefined();
    expect(getSceneAt(round, 41).players[0].viewing).toBeUndefined();
    expect(getSceneAt(round, 20).devices.some((d) => d.kind === 'drone')).toBe(true);
    expect(getSceneAt(round, 42).devices.some((d) => d.kind === 'drone')).toBe(false);
    expect(getSceneAt(round, 142).devices.some((d) => d.kind === 'projectile')).toBe(true);
  });

  it('positions are exact at samples and continuous between them (no jumps)', () => {
    const tr = round.tracks[0];
    for (const i of [10, 500, 1500, 2900]) {
      const p = getSceneAt(round, tr.t[i]).players[0].pos;
      expect(p[0]).toBeCloseTo(tr.pos[i * 3], 4);
      expect(p[1]).toBeCloseTo(tr.pos[i * 3 + 1], 4);
      expect(p[2]).toBeCloseTo(tr.pos[i * 3 + 2], 4);
    }
    const view = tr.view;
    if (!view) throw new Error('mock view track missing');
    const qAt = (i: number) => Array.from(view.q.subarray(i * 4, i * 4 + 4));
    const dt = 1 / 240;
    let prev = getSceneAt(round, 45).players[0];
    let maxStep = 0;
    let rotExcess = 0;
    for (let t = 45 + dt; t < 150; t += dt) {
      const cur = getSceneAt(round, t).players[0];
      maxStep = Math.max(
        maxStep,
        Math.hypot(cur.pos[0] - prev.pos[0], cur.pos[1] - prev.pos[1], cur.pos[2] - prev.pos[2]),
      );
      // slerp turns at constant angular speed along the short arc: a step never exceeds the angular
      // speed of the data segments it spans (the mock snaps its aim between samples, so bound per segment)
      const i = lowerIndex(view.t, t);
      const rate = (j: number) => angle(qAt(j), qAt(j + 1)) / (view.t[j + 1] - view.t[j]);
      const allowed = Math.max(rate(i), i > 0 ? rate(i - 1) : 0) * dt + 1e-4;
      rotExcess = Math.max(rotExcess, angle(cur.viewQ, prev.viewQ) - allowed);
      prev = cur;
    }
    // fastest mock motion ≈ 3 m/s; allow spline overshoot headroom
    expect(maxStep).toBeLessThan(6 * dt);
    expect(rotExcess).toBeLessThanOrEqual(0);
  });

  it('snapshots are independent objects', () => {
    const a = getSceneAt(round, 60);
    a.players[0].pos[0] = 1e9;
    a.defuser.state = 'detonated';
    const b = getSceneAt(round, 60);
    expect(b.players[0].pos[0]).not.toBe(1e9);
    expect(b.defuser.state).toBe('none');
  });

  it('is fast: < 0.2 ms per call on the mock round (sequential and random access)', () => {
    const r = createMockRound(7);
    for (let k = 0; k < 300; k++) getSceneAt(r, (k * 0.7) % r.duration); // warm up (index + JIT)
    const n = 3000;
    let t0 = performance.now();
    for (let k = 0; k < n; k++) getSceneAt(r, 40 + k / 60);
    const seq = (performance.now() - t0) / n;
    t0 = performance.now();
    for (let k = 0; k < n; k++) getSceneAt(r, (k * 7.31) % r.duration);
    const rnd = (performance.now() - t0) / n;
    console.info(
      `[bench] getSceneAt sequential ${(seq * 1000).toFixed(1)} µs, random ${(rnd * 1000).toFixed(1)} µs`,
    );
    expect(seq).toBeLessThan(0.2);
    expect(rnd).toBeLessThan(0.2);
  });
});

describe('getSceneAt interpolation rules (synthetic tracks)', () => {
  it('Catmull-Rom follows curved paths better than linear interpolation', () => {
    // circle r = 5 m sampled at 10 Hz (0.3 rad per sample)
    const t: number[] = [];
    const pos: number[] = [];
    for (let i = 0; i <= 40; i++) {
      t.push(i * 0.1);
      pos.push(5 * Math.cos(i * 0.3), 5 * Math.sin(i * 0.3), 0);
    }
    const r = syntheticRound(t, pos);
    let errSpline = 0;
    let errLinear = 0;
    const lin: [number, number, number] = [0, 0, 0];
    for (let i = 2; i < 38; i++) {
      const tm = i * 0.1 + 0.05;
      const truth = [5 * Math.cos(tm * 3), 5 * Math.sin(tm * 3)];
      const p = getSceneAt(r, tm).players[0].pos;
      sampleVec3(r.tracks[0].t, r.tracks[0].pos, tm, lin);
      errSpline = Math.max(errSpline, Math.hypot(p[0] - truth[0], p[1] - truth[1]));
      errLinear = Math.max(errLinear, Math.hypot(lin[0] - truth[0], lin[1] - truth[1]));
    }
    expect(errSpline).toBeLessThan(errLinear / 5);
  });

  it('holds across gaps > 1 s, then blends over one frame (continuous)', () => {
    const r = syntheticRound([0, 0.1, 3, 3.1], [0, 0, 0, 0, 0, 0, 1, 0, 0, 1.1, 0, 0]);
    expect(getSceneAt(r, 1.5).players[0].pos[0]).toBeCloseTo(0, 6);
    expect(getSceneAt(r, 3 - HOLD_BLEND - 1e-3).players[0].pos[0]).toBeCloseTo(0, 6);
    expect(getSceneAt(r, 3 - HOLD_BLEND / 2).players[0].pos[0]).toBeCloseTo(0.5, 2);
    expect(getSceneAt(r, 3).players[0].pos[0]).toBeCloseTo(1, 5);
    const a = getSceneAt(r, 3 - 1e-4).players[0].pos[0];
    const b = getSceneAt(r, 3 + 1e-4).players[0].pos[0];
    expect(Math.abs(a - b)).toBeLessThan(0.01);
    expect(holdAlpha(0, 3, 1)).toBe(0);
    expect(holdAlpha(0, 0.5, 0.25)).toBeCloseTo(0.5);
  });

  it('slerps rotations and applies the same hold rule', () => {
    const yawQ = (y: number) => [0, 0, Math.sin(y / 2), Math.cos(y / 2)];
    const r = syntheticRound([0, 0.5, 3], [0, 0, 0, 0, 0, 0, 0, 0, 0], [...yawQ(0), ...yawQ(1), ...yawQ(2)]);
    const mid = getSceneAt(r, 0.25).players[0].bodyQ;
    expect(angle(mid, yawQ(0.5))).toBeLessThan(1e-4);
    expect(angle(getSceneAt(r, 2).players[0].bodyQ, yawQ(1))).toBeLessThan(1e-4); // held
    expect(angle(getSceneAt(r, 3).players[0].bodyQ, yawQ(2))).toBeLessThan(1e-4);
    // no view track → view = body
    expect(getSceneAt(r, 0.25).players[0].viewQ).toEqual(mid);
  });

  it('reports zero speed while catching up after a hold (no one-frame spike)', () => {
    const r = syntheticRound([0, 0.1, 3, 3.1], [0, 0, 0, 0, 0, 0, 3, 0, 0, 3.1, 0, 0]);
    expect(getSceneAt(r, 3 - HOLD_BLEND / 2).players[0].speed).toBe(0);
    expect(getSceneAt(r, 3.05).players[0].speed).toBeCloseTo(1, 3);
  });

  it('interleaved callers at different times (engine vs UI) get exact results', () => {
    const r = createMockRound(3);
    const fresh = (t: number) => getSceneAt(createMockRound(3), t).players.map((p) => p.pos);
    for (let k = 0; k < 60; k++) {
      const engineT = 60 + k / 30;
      const uiT = 60 + Math.floor(k / 3) / 10 - 0.1;
      expect(getSceneAt(r, engineT).players.map((p) => p.pos)).toEqual(fresh(engineT));
      expect(getSceneAt(r, uiT).players.map((p) => p.pos)).toEqual(fresh(uiT));
    }
  });

  it('steps on teleports instead of gliding through walls', () => {
    const r = syntheticRound([0, 0.035, 0.07], [0, 0, 0, 50, 0, 0, 50.1, 0, 0]);
    expect(getSceneAt(r, 0.02).players[0].pos[0]).toBeCloseTo(0, 6);
    expect(getSceneAt(r, Math.fround(0.035)).players[0].pos[0]).toBeCloseTo(50, 4);
  });

  it('treats NaN time as 0 and handles players without tracks', () => {
    const r = syntheticRound([0, 1], [0, 0, 0, 1, 0, 0]);
    expect(getSceneAt(r, Number.NaN).t).toBe(0);
    const empty = { ...r, tracks: [] };
    const s = getSceneAt(empty, 1);
    expect(s.players[0].present).toBe(false);
    expect(s.players[0].pos).toEqual([0, 0, 0]);
  });
});

describe('slots', () => {
  it('maps digits 1–5 to team 0 and 6–0 to team 1 in index order', () => {
    const base = createMockRound(1);
    const r = { ...base, players: base.players.map((p) => ({ ...p, teamIndex: (p.index % 2) as 0 | 1 })) };
    expect(playerSlots(r)).toEqual([0, 2, 4, 6, 8, 1, 3, 5, 7, 9]);
    expect(playerAtSlot(r, 1)).toBe(2);
    expect(playerAtSlot(r, 5)).toBe(1);
    expect(playerAtSlot(r, 9)).toBe(9);
    expect(playerAtSlot(r, 10)).toBeUndefined();
    expect(slotKeyLabel(r, 9)).toBe('0');
    expect(slotKeyLabel(r, 3)).toBe('7');
  });
});

describe('playback store', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
    });
  });
  afterEach(() => {
    playback.load(null);
    playback.setSpeed(1);
    playback.setAutoAdvance(false);
    playback.setCameraMode('fpv');
    vi.useRealTimers();
  });

  it('loads, seeks and clamps', () => {
    const round = createMockRound(2);
    playback.load(round);
    expect(usePlayback.getState().round).toBe(round);
    playback.seek(50);
    expect(playbackClock.getTime()).toBeCloseTo(50);
    playback.seek(1e6);
    expect(playbackClock.getTime()).toBeCloseTo(round.duration);
    playback.seek(-5);
    expect(playbackClock.getTime()).toBe(0);
    playback.seek(Number.NaN);
    expect(playbackClock.getTime()).toBe(0);
  });

  it('cycles speeds and notifies seek listeners', () => {
    playback.load(createMockRound(3));
    const seen: [number, number][] = [];
    const off = onSeek((t, from) => seen.push([t, from]));
    playback.seek(12);
    playback.seekBy(-5);
    off();
    playback.seek(1);
    expect(seen).toEqual([
      [12, 0],
      [7, 12],
    ]);
    playback.setSpeed(1);
    const order: number[] = [];
    for (let k = 0; k < SPEEDS.length; k++) {
      playback.cycleSpeed();
      order.push(usePlayback.getState().speed);
    }
    expect(order).toEqual([1.5, 2, 0.5, 1]);
    playback.setSpeed(0.25); // off-list speed → next listed one
    playback.cycleSpeed();
    expect(usePlayback.getState().speed).toBe(0.5);
    playback.setSpeed(-1);
    playback.setSpeed(Number.NaN);
    expect(usePlayback.getState().speed).toBe(0.5);
    playback.setSpeed(100);
    expect(usePlayback.getState().speed).toBe(8);
  });

  it('runs the clock at the playback rate and rebases on rate changes', () => {
    playback.load(createMockRound(1), { time: 10 });
    playback.play();
    vi.advanceTimersByTime(1000);
    expect(playbackClock.getTime()).toBeCloseTo(11, 2);
    expect(usePlayback.getState().time).toBeCloseTo(11, 1); // UI ticker
    playback.setSpeed(2);
    vi.advanceTimersByTime(1000);
    expect(playbackClock.getTime()).toBeCloseTo(13, 2);
    playback.setSpeed(0.5);
    vi.advanceTimersByTime(1000);
    expect(playbackClock.getTime()).toBeCloseTo(13.5, 2);
    playback.pause();
    vi.advanceTimersByTime(1000);
    expect(playbackClock.getTime()).toBeCloseTo(13.5, 2);
    expect(usePlayback.getState().playing).toBe(false);
    playback.toggle();
    expect(usePlayback.getState().playing).toBe(true);
  });

  it('stops at the end of the round, emits ended once and restarts on play', () => {
    const round = createMockRound(1);
    playback.load(round, { time: round.duration - 0.5 });
    const ended: RoundData[] = [];
    const seeks: number[] = [];
    const offE = onEnded((r) => ended.push(r));
    const offS = onSeek((t) => seeks.push(t));
    playback.play();
    vi.advanceTimersByTime(1500);
    const s = usePlayback.getState();
    expect(s.playing).toBe(false);
    expect(s.ended).toBe(true);
    expect(s.time).toBe(round.duration);
    expect(playbackClock.getTime()).toBe(round.duration);
    vi.advanceTimersByTime(1000);
    expect(ended).toEqual([round]);
    playback.play();
    expect(playbackClock.getTime()).toBeCloseTo(0, 3);
    expect(seeks).toEqual([0]);
    expect(usePlayback.getState().ended).toBe(false);
    offE();
    offS();
  });

  it('scrubbing pauses the clock and resumes playback afterwards', () => {
    playback.load(createMockRound(1), { time: 20, play: true });
    playback.beginScrub();
    expect(usePlayback.getState()).toMatchObject({ scrubbing: true, playing: false });
    playback.scrubTo(30);
    playback.scrubTo(35);
    vi.advanceTimersByTime(500);
    expect(playbackClock.getTime()).toBeCloseTo(35);
    playback.endScrub();
    expect(usePlayback.getState()).toMatchObject({ scrubbing: false, playing: true });
    playback.pause();
    playback.beginScrub();
    playback.scrubTo(40);
    playback.endScrub();
    expect(usePlayback.getState().playing).toBe(false);
    expect(usePlayback.getState().time).toBe(40);
  });

  it('releasing a scrub at the very end does not restart the round', () => {
    const round = createMockRound(1);
    playback.load(round, { time: 20, play: true });
    playback.beginScrub();
    playback.scrubTo(round.duration - 0.02);
    playback.endScrub();
    expect(usePlayback.getState().playing).toBe(false);
    expect(playbackClock.getTime()).toBeCloseTo(round.duration - 0.02, 3);
  });

  it('applies load options and resets per-round state', () => {
    const round = createMockRound(1);
    playback.setRoundMenu(true);
    playback.load(round, { time: 33, cameraMode: 'overhead', followed: 7, speed: 2 });
    expect(usePlayback.getState()).toMatchObject({
      time: 33,
      cameraMode: 'overhead',
      followed: 7,
      speed: 2,
      roundMenuOpen: false,
      ended: false,
      floor: 'auto',
    });
    playback.load(round, { followed: 42 });
    expect(usePlayback.getState().followed).toBe(round.players.findIndex((p) => p.isRecordingPlayer));
  });

  it('follows the recording player by default; Q/E cycle in slot order and skip the dead', () => {
    const round = createMockRound(4);
    playback.load(round);
    const rec = round.players.findIndex((p) => p.isRecordingPlayer);
    expect(usePlayback.getState().followed).toBe(Math.max(0, rec));
    playback.follow(9);
    playback.nextPlayer(1);
    expect(usePlayback.getState().followed).toBe(0);
    playback.seek(75); // player 1 died at 70
    playback.follow(0);
    playback.nextPlayer(1);
    expect(usePlayback.getState().followed).toBe(2);
    playback.nextPlayer(-1);
    expect(usePlayback.getState().followed).toBe(0);
    playback.followSlot(6);
    expect(usePlayback.getState().followed).toBe(6);
    playback.follow(-1);
    playback.follow(1.5);
    expect(usePlayback.getState().followed).toBe(6);
  });

  it('toggles camera modes back to the previous mode', () => {
    playback.load(createMockRound(1), { cameraMode: 'fpv' });
    playback.toggleCameraMode('overhead');
    expect(usePlayback.getState().cameraMode).toBe('overhead');
    playback.toggleCameraMode('overhead');
    expect(usePlayback.getState().cameraMode).toBe('fpv');
    playback.setCameraMode('follow3p');
    playback.toggleCameraMode('overhead');
    playback.toggleCameraMode('overhead');
    expect(usePlayback.getState().cameraMode).toBe('follow3p');
  });

  it('steps floors from the followed player and zooms within limits', () => {
    playback.load(createMockRound(1), { time: 60, followed: 0 });
    playback.stepFloor(1);
    expect(usePlayback.getState().floor).toBe('2F');
    playback.stepFloor(1);
    playback.stepFloor(1);
    expect(usePlayback.getState().floor).toBe('R');
    playback.stepFloor(-1);
    expect(usePlayback.getState().floor).toBe('2F');
    playback.setFloor('auto');
    playback.stepFloor(-1);
    expect(usePlayback.getState().floor).toBe('B');
    playback.zoomBy(1);
    expect(usePlayback.getState().zoom).toBeCloseTo(1.25);
    for (let k = 0; k < 30; k++) playback.zoomBy(-1);
    expect(usePlayback.getState().zoom).toBe(0.25);
    playback.resetZoom();
    expect(usePlayback.getState().zoom).toBe(1);
  });

  it('floor stepping uses the same map resolution as the scene (worldId fallback)', () => {
    const base = createMockRound(1);
    const r = { ...base, mapKey: undefined }; // header.worldId still identifies the mock map
    expect(roundFloors(r).map((f) => f.key)).toEqual(['B', '1F', '2F', 'R']);
    expect(getSceneAt(r, 60).players[8].floor).toBe('2F');
    playback.load(r, { time: 60, followed: 8 });
    playback.stepFloor(-1);
    expect(usePlayback.getState().floor).toBe('1F');
    expect(roundFloors({ ...r, header: { ...r.header, worldId: '1' } })).toEqual([]);
  });
});
