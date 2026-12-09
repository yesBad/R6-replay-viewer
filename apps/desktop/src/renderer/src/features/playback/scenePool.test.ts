/**
 * Unit 104: the engine's pooled snapshots (`ScenePool`) give exactly what `getSceneAt` gives, reuse their
 * objects, and in poison mode make any read of an earlier tick's snapshot fail.
 */
import { createMockRound, type RoundData, type SceneSnapshot } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { getSceneAt, ScenePool, snapshotSerial } from './scene';

/** Deterministic pseudo-random sequence (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Play forward at 60 fps, with random seeks (backwards and forwards) and UI-rate calls in between. */
function times(round: RoundData, seed: number, n: number): number[] {
  const r = rng(seed);
  const end = round.phases.end + 2;
  const out: number[] = [];
  let t = r() * end;
  for (let i = 0; i < n; i++) {
    if (r() < 0.04) t = r() * end - 1;
    else t += 1 / 60;
    out.push(t);
  }
  return out;
}

describe('ScenePool', () => {
  it('equals getSceneAt over play, random seeks and interleaved UI calls (mock rounds 1–3)', () => {
    for (const k of [1, 2, 3]) {
      const round = createMockRound(k);
      const pool = new ScenePool();
      let checked = 0;
      for (const t of times(round, 1000 + k, 1500)) {
        const pooled = pool.sample(round, t);
        expect(pooled).toEqual(getSceneAt(round, t));
        // the UI samples its own (10 Hz) time stream in between: the pool must not care
        if (checked % 7 === 0) getSceneAt(round, Math.max(0, t - 0.08));
        checked++;
      }
      // edges: before the start, after the end, non-finite
      for (const t of [-5, 0, round.phases.end, round.phases.end + 30, Number.NaN]) {
        expect(pool.sample(round, t)).toEqual(getSceneAt(round, t));
      }
    }
  });

  it('covers devices appearing and leaving, kills, DBNO, defuser and score changes', () => {
    const round = createMockRound(1);
    const pool = new ScenePool();
    const seen = {
      devices: new Set<number>(),
      kills: new Set<number>(),
      dbno: false,
      defuser: new Set<string>(),
    };
    for (let t = 0; t < round.phases.end + 2; t += 0.25) {
      const s = pool.sample(round, t);
      expect(s).toEqual(getSceneAt(round, t));
      seen.devices.add(s.devices.length);
      seen.kills.add(s.recentKills.length);
      seen.dbno ||= s.players.some((p) => p.dbno);
      seen.defuser.add(s.defuser.state);
    }
    expect(seen.devices.size).toBeGreaterThan(2);
    expect(seen.kills.size).toBeGreaterThan(1);
    expect(seen.dbno).toBe(true);
    expect(seen.defuser.size).toBeGreaterThan(2);
  });

  it('reuses one snapshot, its players and their arrays from tick to tick', () => {
    const round = createMockRound(1);
    const pool = new ScenePool();
    const a = pool.sample(round, 60);
    const p0 = a.players[0];
    const pos = p0.pos;
    const players = a.players;
    const b = pool.sample(round, 61);
    expect(b).toBe(a);
    expect(b.players).toBe(players);
    expect(b.players[0]).toBe(p0);
    expect(b.players[0].pos).toBe(pos);
    expect(b).toEqual(getSceneAt(round, 61));
  });

  it('changes its serial on every sample; fresh snapshots have none', () => {
    const round = createMockRound(1);
    const pool = new ScenePool();
    const a = snapshotSerial(pool.sample(round, 10));
    const b = snapshotSerial(pool.sample(round, 10));
    expect(b).toBeGreaterThan(a);
    expect(snapshotSerial(getSceneAt(round, 10))).toBe(-1);
  });

  it('starts over for another round', () => {
    const r1 = createMockRound(1);
    const r2 = createMockRound(2);
    const pool = new ScenePool();
    const a = pool.sample(r1, 50);
    const b = pool.sample(r2, 50);
    expect(b).not.toBe(a);
    expect(b).toEqual(getSceneAt(r2, 50));
    expect(pool.sample(r1, 70)).toEqual(getSceneAt(r1, 70));
  });

  it('leaves zoom and speed undefined (not NaN) where a view track runs short, as getSceneAt always did', () => {
    const round = createMockRound(1);
    const view = round.tracks[0].view;
    if (!view?.t.length) throw new Error('mock view track');
    // the samples run out half way: past that the one-value samples read off the end of the arrays
    const half = Math.floor(view.t.length / 2);
    view.zoom = view.zoom.slice(0, half);
    view.speed = view.speed.slice(0, half);
    const late = view.t[view.t.length - 1] + 1;
    const fresh = getSceneAt(round, late).players[0];
    const pooled = new ScenePool().sample(round, late).players[0];
    if (fresh.alive) {
      expect(fresh.zoom).toBeUndefined();
      expect(fresh.speed).toBeUndefined();
    }
    expect(pooled.zoom).toBe(fresh.zoom);
    expect(pooled.speed).toBe(fresh.speed);
  });

  describe('poison mode', () => {
    const round = createMockRound(1);
    const devicesAt = (s: SceneSnapshot) => s.devices.length;

    it('keeps the current snapshot intact and equal to getSceneAt', () => {
      const pool = new ScenePool({ poison: true });
      for (const t of times(round, 7, 400)) expect(pool.sample(round, t)).toEqual(getSceneAt(round, t));
    });

    it('throws on any read of an earlier tick’s snapshot, player, device, weapon, IK or defuser', () => {
      const pool = new ScenePool({ poison: true });
      const old = pool.sample(round, 20);
      expect(devicesAt(old)).toBeGreaterThan(0);
      const p = old.players[0];
      const d = old.devices[0];
      const weapon = p.weapon;
      const ik = p.ik;
      const defuser = old.defuser;
      const pos = p.pos;
      const q = old.players[1].viewQ;
      const cur = pool.sample(round, 20 + 1 / 60);
      // (no matcher on `old` itself: printing it would read it)
      expect(cur === old).toBe(false);
      expect(() => old.players).toThrow(/stale SceneSnapshot/);
      expect(() => old.t).toThrow(/stale SceneSnapshot/);
      expect(() => p.pos).toThrow(/stale SceneSnapshot/);
      expect(() => p.alive).toThrow(/stale SceneSnapshot/);
      expect(() => d.pos).toThrow(/stale SceneSnapshot/);
      expect(() => weapon?.name).toThrow(/stale SceneSnapshot/);
      expect(() => ik?.lFoot).toThrow(/stale SceneSnapshot/);
      expect(() => defuser.state).toThrow(/stale SceneSnapshot/);
      // kept arrays read NaN
      expect(Number.isNaN(pos[0])).toBe(true);
      expect(Number.isNaN(q[3])).toBe(true);
      // writes into a kept snapshot fail too
      expect(() => {
        p.alive = true;
      }).toThrow(/stale SceneSnapshot/);
      // the buffer comes back clean when its turn comes again
      const next = pool.sample(round, 20 + 2 / 60);
      expect(next).toBe(old);
      expect(next).toEqual(getSceneAt(round, 20 + 2 / 60));
      expect(() => cur.players).toThrow(/stale SceneSnapshot/);
    });

    it('poisons the last snapshot when the round is closed', () => {
      const pool = new ScenePool({ poison: true });
      const s = pool.sample(round, 30);
      pool.clear();
      expect(() => s.players).toThrow(/stale SceneSnapshot/);
    });

    it('can be switched off and on between ticks', () => {
      const pool = new ScenePool({ poison: true });
      pool.sample(round, 10);
      pool.sample(round, 11);
      pool.poison = false;
      const a = pool.sample(round, 12);
      expect(a).toEqual(getSceneAt(round, 12));
      expect(pool.sample(round, 13)).toBe(a);
      pool.poison = true;
      const b = pool.sample(round, 14);
      expect(b).toEqual(getSceneAt(round, 14));
      expect(() => a.players).toThrow(/stale SceneSnapshot/);
    });
  });

  it('samples sequential frames well within the getSceneAt budget', () => {
    const round = createMockRound(1);
    const pool = new ScenePool();
    const n = 3000;
    // warm both paths (index, JIT)
    for (let i = 0; i < 300; i++) {
      pool.sample(round, 30 + i / 60);
      getSceneAt(round, 30 + i / 60);
    }
    const t0 = performance.now();
    for (let i = 0; i < n; i++) pool.sample(round, 40 + i / 60);
    const pooledUs = ((performance.now() - t0) * 1000) / n;
    // well under the 0.2 ms budget of getSceneAt (playback.test.ts)
    expect(pooledUs).toBeLessThan(200);
  });
});
