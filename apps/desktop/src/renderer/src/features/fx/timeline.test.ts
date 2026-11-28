import { createMockRound, type DeviceTrack, type GameEvent, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { muzzleAt, nearest } from './muzzle';
import { activeAt, buildFxTimeline, chestAt, type FxEvent, restTime } from './timeline';

let nextId = 0xabc000;

function device(p: Partial<DeviceTrack> & { assetUid?: string }, path: [number, number, number, number][]) {
  return {
    entityId: `0x${(nextId++).toString(16).padStart(16, '0')}`,
    kind: 'projectile',
    t: Float32Array.from(path.map((s) => s[0])),
    pos: Float32Array.from(path.flatMap((s) => [s[1], s[2], s[3]])),
    spawn: path[0][0],
    ...p,
  } as DeviceTrack;
}

function roundWith(patch: (r: RoundData) => void): RoundData {
  const r = createMockRound(1);
  // the mock round's own destruction / melee events (unit 35) would mix with the synthetic ones
  r.events = r.events.filter((e) => e.kind !== 'destruction' && e.kind !== 'melee');
  patch(r);
  r.events.sort((a, b) => a.t - b.t);
  return r;
}

const of = (evs: FxEvent[], kind: string) => evs.filter((e) => e.kind === kind);

describe('buildFxTimeline (mock round)', () => {
  const round = createMockRound(1);
  const tl = buildFxTimeline(round);

  it('turns the frag grenade into one explosion where it came to rest, deduping the explosion event', () => {
    const frags = of(tl.events, 'frag');
    expect(frags).toHaveLength(1);
    expect(frags[0].t).toBe(143);
    expect(frags[0].source).toBe('device');
    // the mock path ends at (12, 2, 3.6); its last resampled point is within ~0.1 m of it
    expect(Math.hypot(frags[0].pos[0] - 12, frags[0].pos[1] - 2)).toBeLessThan(0.15);
    expect(of(tl.events, 'generic')).toHaveLength(0);
  });

  it('adds blood for attributed damage in front of the victim chest, spraying towards the attacker', () => {
    const blood = of(tl.events, 'blood');
    expect(blood.map((b) => b.t)).toEqual([82.4, 94]);
    const chest = chestAt(round, 0, 82.4) ?? [0, 0, 0];
    const attacker = chestAt(round, 6, 82.4) ?? [0, 0, 0];
    const b = blood[0];
    expect(b.pos[2]).toBeCloseTo(chest[2], 5);
    expect(Math.hypot(b.pos[0] - chest[0], b.pos[1] - chest[1])).toBeCloseTo(0.28, 3);
    const n = b.normal ?? [0, 0, 0];
    const to = [attacker[0] - chest[0], attacker[1] - chest[1]];
    expect(n[0] * to[0] + n[1] * to[1]).toBeGreaterThan(0);
  });

  it('expands shots into per-player fired-round times', () => {
    expect(tl.shots[5].length).toBe(11); // 6 before the kill at 70 + 5 at 60
    expect(tl.shots[4].length).toBe(14); // 8 at 100 + 6 before the kill at 187
    for (const s of tl.shots)
      for (let i = 1; i < s.length; i++) expect(s[i]).toBeGreaterThanOrEqual(s[i - 1]);
  });

  it('assigns stable ids in time order and drops drones and the map camera', () => {
    tl.events.forEach((e, i) => {
      expect(e.id).toBe(i);
      if (i) expect(e.t).toBeGreaterThanOrEqual(tl.events[i - 1].t);
      expect(e.end).toBeGreaterThan(e.t);
    });
    expect(of(tl.events, 'sparks')).toHaveLength(0);
    expect(buildFxTimeline(createMockRound(1)).events).toEqual(tl.events);
  });

  it('null round is empty', () => {
    expect(buildFxTimeline(null).events).toEqual([]);
  });
});

describe('buildFxTimeline (device and event rules)', () => {
  it('suppresses the explosion unit 04 reports for a trax pad, and degrades unknown ones to generic', () => {
    const trax = device({ assetUid: '396495645780', despawn: 61 }, [
      [60, 0, 0, 1],
      [61, 1, 0, 0.1],
    ]);
    const unknown = device({ assetUid: '1', despawn: 71 }, [
      [70, 5, 0, 1],
      [71, 6, 0, 0.1],
    ]);
    const r = roundWith((r) => {
      r.devices.push(trax, unknown);
      r.events.push(
        { kind: 'explosion', t: 61, pos: [1, 0, 0.1], entityId: trax.entityId } as GameEvent,
        { kind: 'explosion', t: 71, pos: [6, 0, 0.1], entityId: unknown.entityId } as GameEvent,
      );
    });
    const tl = buildFxTimeline(r);
    expect(tl.events.filter((e) => e.t === 61)).toHaveLength(0);
    const g = tl.events.filter((e) => e.t === 71);
    expect(g.map((e) => e.kind)).toEqual(['generic']);
  });

  it('a despawn at the round end is cleanup, not a detonation', () => {
    const r = roundWith((r) => {
      r.devices.push(device({ gadget: 'frag_grenade', despawn: r.duration }, [[r.duration - 1, 0, 0, 0]]));
    });
    expect(of(buildFxTimeline(r).events, 'frag')).toHaveLength(1); // only the mock's own frag
  });

  it('claymores blow up only when they hurt someone; otherwise they were shot (sparks)', () => {
    const r0 = createMockRound(1);
    const c = chestAt(r0, 0, 82.4) ?? [0, 0, 0];
    const r = roundWith((r) => {
      r.devices.push(
        device({ kind: 'gadget', gadget: 'claymore', despawn: 82.3 }, [[50, c[0] + 1, c[1], c[2] - 1.2]]),
        device({ kind: 'gadget', gadget: 'claymore', despawn: 30 }, [[20, -40, -40, 0]]),
      );
    });
    const tl = buildFxTimeline(r);
    expect(of(tl.events, 'claymore').map((e) => e.t)).toEqual([82.3]);
    expect(of(tl.events, 'sparks').map((e) => e.t)).toEqual([30]);
  });

  it('thermite burns for the last seconds of the charge; fire spans its burn', () => {
    const r = roundWith((r) => {
      r.devices.push(
        device({ kind: 'gadget', gadget: 'EXOTHERMIC CHARGE', despawn: 70 }, [[50, 3, 3, 1]]),
        device({ gadget: 'incendiary', despawn: 90 }, [
          [89, 0, 0, 2],
          [90, 0, 1, 0.2],
        ]),
      );
    });
    const tl = buildFxTimeline(r);
    const th = of(tl.events, 'thermite')[0];
    expect(th.t).toBeCloseTo(64.5, 5);
    expect(th.span).toBeCloseTo(5.5, 5);
    expect(th.end).toBeGreaterThan(70);
    const fire = of(tl.events, 'fire')[0];
    expect(fire.t).toBe(90);
    expect(fire.span).toBe(9);
  });

  it('explosive destruction makes debris along the blast, other hits an impact puff facing the shooter', () => {
    const r = roundWith((r) => {
      r.events.push(
        { kind: 'destruction', t: 60, action: 'hole', pos: [1, 2, 1], dir: [2, 0, 0], cause: 'explosion' },
        {
          kind: 'destruction',
          t: 61,
          action: 'damage',
          pos: [1, 2, 1],
          dir: [0, 1, 0],
          cause: 'bullet',
          target: '3867602270',
        },
        { kind: 'destruction', t: 62, action: 'repair', pos: [1, 2, 1] },
        { kind: 'melee', t: 63, player: 1, pos: [4, 4, 1], hit: true },
        { kind: 'melee', t: 64, player: 1, victim: 2, pos: [4, 4, 1], hit: true },
      );
    });
    const tl = buildFxTimeline(r);
    const deb = of(tl.events, 'debris');
    expect(deb).toHaveLength(1);
    expect(deb[0].normal).toEqual([1, 0, 0]);
    const puffs = of(tl.events, 'impactPuff');
    expect(puffs.map((p) => p.source)).toEqual(['destruction', 'melee']);
    expect(puffs[0].normal).toEqual([-0, -1, -0]);
    // unit 52: the breakable it hit, for its surface
    expect(puffs[0].target).toBe('3867602270');
    expect(puffs[0].surface).toBeUndefined();
  });

  it('bullet impacts from the misc channel become puffs along their normal', () => {
    const r = roundWith((r) => {
      r.misc.push({
        kind: 'impact',
        t: 66,
        pos: [1, 1, 1],
        data: { type: '4D7F5F01', nx: 0, ny: 0, nz: 2, k: 1, size: 0.1 },
      });
    });
    const puff = of(buildFxTimeline(r).events, 'impactPuff')[0];
    expect(puff.t).toBe(66);
    expect(puff.normal).toEqual([0, 0, 1]);
    expect(puff.surface).toBe('dust');
  });

  it('restTime is when the device stopped moving', () => {
    const d = device({}, [
      [0, 0, 0, 2],
      [1, 1, 0, 0],
      [2, 1, 0, 0],
      [3, 1.001, 0, 0],
    ]);
    expect(restTime(d)).toBe(1);
  });
});

describe('activeAt', () => {
  it('matches a brute-force scan at any time, in any order', () => {
    const r = roundWith((r) => {
      for (let i = 0; i < 300; i++)
        r.misc.push({ kind: 'impact', t: 45 + ((i * 37) % 150) + (i % 10) * 0.07, pos: [i % 9, 0, 1] });
    });
    const tl = buildFxTimeline(r);
    const out: FxEvent[] = [];
    const times = Array.from({ length: 400 }, (_, i) => ((i * 7919) % 2100) / 10);
    for (const t of times) {
      const want = tl.events.filter((e) => e.t <= t && t < e.end);
      expect(activeAt(tl, t, out), `t=${t}`).toEqual(want);
    }
  });
});

describe('muzzle placement', () => {
  const round = createMockRound(1);
  it('sits in front of and below the eye, pointing along the view', () => {
    const m = muzzleAt(round, 5, 60);
    expect(m).not.toBeNull();
    if (!m) return;
    expect(Math.hypot(...m.fwd)).toBeCloseTo(1, 5);
    const chest = chestAt(round, 5, 60) ?? [0, 0, 0];
    const d = Math.hypot(m.pos[0] - chest[0], m.pos[1] - chest[1], m.pos[2] - chest[2]);
    expect(d).toBeGreaterThan(0.3);
    expect(d).toBeLessThan(1.2);
    expect(muzzleAt(round, 5, 60)).toEqual(m);
  });

  it('snaps to the nearest sprite within reach', () => {
    expect(
      nearest(
        [
          [0, 0, 0],
          [1, 0, 0],
        ],
        [0.9, 0, 0],
        0.5,
      ),
    ).toEqual([1, 0, 0]);
    expect(nearest([[0, 0, 0]], [3, 0, 0], 1)).toBeNull();
  });
});
