import { describe, expect, it } from 'vitest';
import type { DeviceTrack, GameEvent, PlayerTrack, RoundData, ShotEvent } from '../contracts/replay';
import type { SoundCue, SoundCueKind, SoundMap, SoundRtpc } from '../contracts/sound';
import { MOCK_PLUG_CADENCE, MOCK_PLUG_SHOTS } from '../mock/audio';
import { createMockRound } from '../mock/round';
import { createMockSoundMap } from '../mock/soundmap';
import { mulberry32 } from '../util';
import { buildSoundCues, detectFootPlants } from '.';
import { compareCues } from './context';
import type { ReloadEventX, ShotEventX } from './weapons';
import { defuserBeepInterval, explosionCategory } from './world';

const of = (cues: SoundCue[], kind: SoundCueKind, pred: (c: SoundCue) => boolean = () => true) =>
  cues.filter((c) => c.kind === kind && pred(c));

/** Mock round with its events replaced (sorted by t). */
function withEvents(events: GameEvent[], base: RoundData = createMockRound(1)): RoundData {
  return { ...base, events: [...events].sort((a, b) => a.t - b.t) };
}

function shot(t: number, player: number, count = 1, extra: Partial<ShotEventX> = {}): ShotEvent {
  const weaponName = createMockRound(1).loadouts[player].items[0].name;
  return { kind: 'shot', t, player, weaponName, count, ...extra } as ShotEvent;
}

/** Shot times of one player grouped into bursts (gaps > 1.5 × cadence), computed independently of the builder. */
function bursts(times: number[], cadence: number): number[][] {
  const out: number[][] = [];
  for (const t of [...times].sort((a, b) => a - b)) {
    const cur = out[out.length - 1];
    if (cur && t - cur[cur.length - 1] <= 1.5 * cadence + 1e-9) cur.push(t);
    else out.push([t]);
  }
  return out;
}

describe('buildSoundCues on the mock round', () => {
  const round = createMockRound(1);
  const map = createMockSoundMap();
  const cues = buildSoundCues(round, map);
  const shotEvents = round.events.filter((e): e is ShotEvent => e.kind === 'shot');

  it('emits one shot cue per round fired, cycling PLUG slices, following the shooter', () => {
    const total = shotEvents.reduce((s, e) => s + e.count, 0);
    expect(total).toBe(49);
    const shots = of(cues, 'shot');
    expect(shots).toHaveLength(total);
    for (const c of shots) {
      expect(c.recipe).toBe('mock.weapon.auto');
      expect(c.followPlayer).toBe(c.playerIndex);
      expect(c.slice).toBeGreaterThanOrEqual(0);
      expect(c.slice).toBeLessThan(MOCK_PLUG_SHOTS);
      expect(c.pos).toBeDefined();
    }
    // ms-accurate: every count=1 event maps to a cue at exactly its time
    const times = new Set(shots.map((c) => `${c.playerIndex}@${c.t}`));
    for (const e of shotEvents) expect(times.has(`${e.player}@${e.t}`)).toBe(true);
  });

  it('ends every burst with exactly one tail cue one slice after the last shot', () => {
    let expected = 0;
    for (let p = 0; p < round.players.length; p++) {
      const ts = shotEvents.filter((e) => e.player === p).map((e) => e.t);
      const bs = bursts(ts, MOCK_PLUG_CADENCE);
      expected += bs.length;
      const tails = of(cues, 'burstEnd', (c) => c.playerIndex === p);
      expect(tails).toHaveLength(bs.length);
      bs.forEach((b, i) => {
        expect(tails[i].t).toBeCloseTo(b[b.length - 1] + MOCK_PLUG_CADENCE, 6);
        expect(tails[i].slice).toBe(0);
        const sl = of(cues, 'shot', (c) => c.playerIndex === p && c.t >= b[0] && c.t <= b[b.length - 1]);
        expect(sl.map((c) => c.slice)).toEqual(b.map((_, k) => k % MOCK_PLUG_SHOTS));
      });
    }
    expect(expected).toBe(8);
    expect(of(cues, 'burstEnd')).toHaveLength(8);
  });

  it('emits one kill cue per kill, headshot cues, DBNO and damage', () => {
    const kills = round.events.filter((e) => e.kind === 'kill');
    expect(of(cues, 'kill')).toHaveLength(kills.length);
    expect(of(cues, 'kill')).toHaveLength(6);
    expect(of(cues, 'headshot')).toHaveLength(kills.filter((k) => k.kind === 'kill' && k.headshot).length);
    expect(of(cues, 'dbno')).toHaveLength(1);
    expect(of(cues, 'dbno')[0]).toMatchObject({ t: 95, playerIndex: 2, followPlayer: 2 });
    expect(of(cues, 'damage')).toHaveLength(2);
    expect(of(cues, 'damage').every((c) => c.recipe === 'mock.damage.npc')).toBe(true);
  });

  it('emits one reload cue per reload (single generic part) at the magazine-in time', () => {
    const reloads = round.events.filter((e) => e.kind === 'reload');
    expect(reloads).toHaveLength(3);
    const rc = of(cues, 'reload');
    expect(rc.map((c) => c.t)).toEqual(reloads.map((e) => e.t));
    expect(rc.every((c) => c.recipe === 'mock.weapon.reload')).toBe(true);
  });

  it("player 0's 10 s walk at 3 m/s gives ~29 foot-IK plants at the feet", () => {
    const steps = of(cues, 'footstep', (c) => c.playerIndex === 0 && c.t >= 45 && c.t <= 55.2);
    // 30 m at 1.035 m per step (gait 0.69 s per cycle at 3 m/s, two plants per cycle)
    expect(steps.length).toBeGreaterThanOrEqual(26);
    expect(steps.length).toBeLessThanOrEqual(31);
    for (const s of steps) {
      expect(s.recipe).toBe('mock.footstep.walk');
      // walking along y = 0 facing +X: feet are ±0.12 m to the side, at foot height
      expect(Math.abs(Math.abs(s.pos?.[1] ?? 0) - 0.12)).toBeLessThan(0.02);
      expect(s.pos?.[2]).toBeCloseTo(0.1, 2);
    }
    const dt = steps.slice(1).map((s, i) => s.t - steps[i].t);
    for (const d of dt) expect(d).toBeGreaterThan(0.25);
    // left / right alternate (left foot is +Y when facing +X)
    for (let i = 1; i < steps.length; i++)
      expect(Math.sign(steps[i].pos?.[1] ?? 0)).toBe(-Math.sign(steps[i - 1].pos?.[1] ?? 0));
    // no footsteps from dead players
    for (const k of round.events) {
      if (k.kind !== 'kill') continue;
      expect(of(cues, 'footstep', (c) => c.playerIndex === k.victim && c.t > k.t)).toHaveLength(0);
    }
  });

  it('places gadgets and explosions', () => {
    const ex = of(cues, 'explosion');
    expect(ex).toHaveLength(1);
    expect(ex[0]).toMatchObject({ t: 143, recipe: 'mock.explosion.frag', pos: [12, 2, 3.5] });
    const g = of(cues, 'gadget');
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ t: 140, recipe: 'mock.gadget.throw', playerIndex: 4, followPlayer: 4 });
  });

  it('runs a drone engine loop per drone that follows the entity', () => {
    const drones = round.devices.filter((d) => d.kind === 'drone');
    const starts = of(cues, 'loopStart', (c) => c.recipe === 'mock.drone.engine');
    const stops = of(cues, 'loopStop', (c) => c.recipe === 'mock.drone.engine');
    expect(starts).toHaveLength(drones.length);
    expect(stops).toHaveLength(drones.length);
    for (const d of drones) {
      const a = starts.find((c) => c.followEntity === d.entityId);
      const b = stops.find((c) => c.loopKey === a?.loopKey);
      expect(a?.t).toBeCloseTo(d.spawn, 1);
      expect(b?.t).toBeCloseTo(d.despawn ?? 0, 1);
    }
  });

  it('plays the defuser plant / disable sequence and accelerating beeps until the defuse', () => {
    const d = of(cues, 'defuser');
    const at = (recipe: string) => d.filter((c) => c.recipe === recipe).map((c) => c.t);
    expect(at('mock.defuser.plantStart')).toEqual([150]);
    expect(at('mock.defuser.planted')).toEqual([157]);
    expect(at('mock.defuser.disableStart')).toEqual([180, 195]);
    expect(at('mock.defuser.disabled')).toEqual([202]);
    const cancel = of(cues, 'loopStop', (c) => c.recipe === 'mock.defuser.disableStart');
    expect(cancel).toHaveLength(1);
    expect(cancel[0].t).toBe(187);
    const firstDefuse = d.find((c) => c.t === 180 && c.recipe === 'mock.defuser.disableStart');
    expect(firstDefuse?.loopKey).toBeDefined();
    expect(cancel[0].loopKey).toBe(firstDefuse?.loopKey);
    const beeps = at('mock.defuser.beep');
    expect(beeps[0]).toBe(158);
    expect(beeps.every((t) => t > 157 && t < 202)).toBe(true);
    const gaps = beeps.slice(1).map((t, i) => t - beeps[i]);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeLessThanOrEqual(gaps[i - 1] + 1e-9);
    expect(beeps).toHaveLength(35 + 10 + 19); // 1 s ×35, 0.5 s ×10 (last 10 s), 0.25 s ×19 (last 5 s)
    expect(defuserBeepInterval(20)).toBe(1);
  });

  it('plays round countdown, start, end and the result for the recording player', () => {
    const r = of(cues, 'round').map((c) => [c.t, c.recipe]);
    expect(r).toEqual([
      [40, 'mock.round.countdownBeep'],
      [41, 'mock.round.countdownBeep'],
      [42, 'mock.round.countdownBeep'],
      [43, 'mock.round.countdownBeep'],
      [44, 'mock.round.countdownBeep'],
      [45, 'mock.round.start'],
      [203, 'mock.round.end'],
      [203.5, 'mock.round.loss'],
    ]);
    expect(cues.filter((c) => c.loopKey === 'ambience')).toHaveLength(0); // opt-in
    const amb = buildSoundCues(round, map, { ambience: true, footsteps: false })
      .filter((c) => c.loopKey === 'ambience')
      .map((c) => [c.kind, c.t]);
    expect(amb).toEqual([
      ['loopStart', 0],
      ['loopStop', round.duration],
    ]);
  });

  it('is time sorted, references existing recipes and sets priorities', () => {
    for (let i = 1; i < cues.length; i++) expect(compareCues(cues[i - 1], cues[i])).toBeLessThanOrEqual(0);
    for (const c of cues) {
      expect(map.recipes[c.recipe]).toBeDefined();
      expect(c.priority).toBeGreaterThanOrEqual(0);
      expect(c.priority).toBeLessThanOrEqual(100);
      expect(Number.isFinite(c.t)).toBe(true);
    }
  });
});

describe('determinism', () => {
  it('produces identical output for identical (and structured-cloned) input', () => {
    const map = createMockSoundMap();
    const a = buildSoundCues(createMockRound(1), map);
    const b = buildSoundCues(createMockRound(1), map);
    const c = buildSoundCues(structuredClone(createMockRound(1)), structuredClone(map));
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });

  it('orders simultaneous cues by kind rank then player index', () => {
    const map = createMockSoundMap();
    const round = withEvents([
      shot(50, 3),
      shot(50, 1),
      { kind: 'kill', t: 50, killer: 2, victim: 7, headshot: true, teamkill: false },
      { kind: 'explosion', t: 50, pos: [0, 0, 0], gadget: 'claymore' },
    ]);
    const at50 = buildSoundCues(round, map, { footsteps: false }).filter((c) => c.t === 50);
    expect(at50.map((c) => `${c.kind}:${c.playerIndex ?? '-'}`)).toEqual([
      'explosion:-',
      'kill:2',
      'headshot:2',
      'shot:1',
      'shot:3',
    ]);
    expect(at50[0].recipe).toBe('mock.explosion.claymore');
  });
});

describe('shot timing and bursts (synthetic)', () => {
  const map = createMockSoundMap();
  const build = (events: GameEvent[], opts = {}) =>
    buildSoundCues(withEvents(events), map, { footsteps: false, ambience: false, ...opts });

  it('spreads multi-round events backwards from t at the weapon cadence or the given interval', () => {
    const cues = build([
      shot(50, 0, 4), // 49.76 49.84 49.92 50.00 (cadence 0.08)
      shot(50.08, 0, 1),
      shot(60, 0, 3, { interval: 0.07 }), // 59.86 59.93 60.00
      shot(70, 0, 1),
      shot(70.1, 0, 3), // compressed so it never reaches back past 70: 70.033 70.067 70.1
    ]);
    const shots = of(cues, 'shot');
    expect(shots).toHaveLength(12);
    const ts = shots.map((c) => c.t);
    const want = [49.76, 49.84, 49.92, 50, 50.08, 59.86, 59.93, 60, 70, 70.1 - 0.2 / 3, 70.1 - 0.1 / 3, 70.1];
    expect(ts).toEqual(want.map((x) => expect.closeTo(x, 9)));
    expect(shots.map((c) => c.slice)).toEqual([0, 1, 2, 3, 4, 0, 1, 2, 0, 1, 2, 3]);
    const tails = of(cues, 'burstEnd');
    expect(tails.map((c) => c.t)).toEqual(
      [50.08 + 0.08, 60 + 0.08, 70.1 + 0.08].map((x) => expect.closeTo(x, 9)),
    );
  });

  it('cycles slices past the PLUG shot count within a long burst', () => {
    const cues = build([shot(80, 0, 15)]);
    expect(of(cues, 'shot').map((c) => c.slice)).toEqual(
      [...Array(15).keys()].map((k) => k % MOCK_PLUG_SHOTS),
    );
    expect(of(cues, 'burstEnd')).toHaveLength(1);
  });

  it('keeps ms timestamps exact and ignores invalid counts gracefully', () => {
    const cues = build([shot(12.345, 0, 1), shot(13.5, 0, Number.NaN), shot(14, 0, 0)]);
    expect(of(cues, 'shot').map((c) => c.t)).toEqual([12.345, 13.5, 14]);
  });

  it('uses the 1P recipe for the perspective player and 3P for others', () => {
    const round = createMockRound(1);
    const cues = buildSoundCues(round, map, { perspectivePlayer: 0, footsteps: false });
    const mine = of(cues, 'shot', (c) => c.playerIndex === 0);
    const others = of(cues, 'shot', (c) => c.playerIndex !== 0);
    expect(mine.length).toBe(12);
    expect(mine.every((c) => c.recipe === 'mock.weapon.player' && c.slice === undefined)).toBe(true);
    expect(mine.every((c) => c.priority === 90)).toBe(true); // 80 + perspective boost
    expect(others.every((c) => c.recipe === 'mock.weapon.auto' && c.priority === 75)).toBe(true);
    expect(of(cues, 'burstEnd', (c) => c.playerIndex === 0)).toHaveLength(0);
    expect(of(cues, 'burstEnd')).toHaveLength(6);
    // perspective decides win / loss
    const win = buildSoundCues(round, map, { perspectivePlayer: 7, footsteps: false });
    expect(of(win, 'round').map((c) => c.recipe)).toContain('mock.round.win');
  });

  it('chooses single vs auto by resolver / hash and silenced recipes when flagged', () => {
    const m2: SoundMap = structuredClone(map);
    m2.weaponHashToKey['16'] = 'p12';
    m2.recipes['mock.weapon.sil'] = { ...m2.recipes['mock.weapon.auto'], id: 'mock.weapon.sil' };
    m2.weapons.mp5k.npc.silencedAuto = 'mock.weapon.sil';
    const cues = buildSoundCues(
      withEvents([
        shot(10, 0, 1, { weaponName: undefined, weaponHash: '0x10' } as Partial<ShotEventX>), // → P12 (semi)
        shot(20, 1, 1, { weaponName: undefined, weaponHash: '999' } as Partial<ShotEventX>), // resolver → D-50
        shot(30, 6, 3), // MP5K, silenced
        shot(40, 7, 2), // 416-C, silenced but no silenced recipe → attenuated
        shot(50, 0, 2), // 556XI forced semi by isAuto
      ]),
      m2,
      {
        footsteps: false,
        weaponName: (h) => (h === '999' ? 'D-50' : undefined),
        isAuto: (n) => (n === '556XI' ? false : undefined),
        isSilenced: (w) => w.key === 'mp5k' || w.key === '416_c_carbine',
      },
    );
    const at = (t0: number, t1: number) => of(cues, 'shot', (c) => c.t >= t0 && c.t <= t1);
    expect(at(10, 10).map((c) => c.recipe)).toEqual(['mock.weapon.single']);
    expect(at(20, 20).map((c) => c.recipe)).toEqual(['mock.weapon.single']);
    expect(at(29, 30).map((c) => c.recipe)).toEqual(Array(3).fill('mock.weapon.sil'));
    expect(at(39, 40).every((c) => c.recipe === 'mock.weapon.auto' && c.gainDb === -9)).toBe(true);
    expect(at(49, 50).map((c) => c.recipe)).toEqual(['mock.weapon.single', 'mock.weapon.single']);
    expect(at(49, 50)[0].t).toBeCloseTo(50 - MOCK_PLUG_CADENCE, 9); // WeaponSound.cadence
    // tails only for PLUG bursts (silenced MP5K + attenuated 416-C)
    expect(of(cues, 'burstEnd')).toHaveLength(2);
    // a silenced perspective player without a silenced recipe gets the attenuated 1P recipe
    const fp = buildSoundCues(withEvents([shot(40, 7, 2)]), m2, {
      footsteps: false,
      perspectivePlayer: 7,
      isSilenced: (w) => w.key === '416_c_carbine',
    });
    expect(of(fp, 'shot').every((c) => c.recipe === 'mock.weapon.player' && c.gainDb === -9)).toBe(true);
  });

  it('keeps the rounds of one multi-round event in one burst when its interval exceeds the cadence gap', () => {
    const cues = build([shot(30, 0, 5, { interval: 0.13 }), shot(30.13, 0, 1)]);
    expect(of(cues, 'shot').map((c) => c.slice)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(of(cues, 'burstEnd')).toHaveLength(1);
  });
});

describe('reloads', () => {
  const map: SoundMap = structuredClone(createMockSoundMap());
  for (const id of ['r.out', 'r.in', 'r.bolt'])
    map.recipes[id] = {
      ...map.recipes['mock.weapon.reload'],
      id,
      variants: map.recipes['mock.weapon.reload'].variants,
    };
  map.weapons['556xi'].reload = ['r.out', 'r.in', 'r.bolt'];
  map.weapons.mp7.reload = ['r.in'];
  const reload = (e: Partial<ReloadEventX>) => ({ kind: 'reload', player: 0, ...e }) as ReloadEventX;
  const build = (events: GameEvent[]) =>
    buildSoundCues(withEvents(events), map, { footsteps: false, ambience: false }).filter(
      (c) => c.kind === 'reload',
    );

  it('places tactical (start/t), empty (synthetic mag-out) and shell-by-shell reloads', () => {
    const r0 = createMockRound(1);
    const ent = r0.weapons[0].entityId; // player 0, 556XI
    const cues = build([
      shot(98, 0, 1, { weaponEntity: ent }),
      reload({ t: 100, start: 99, tactical: true, weaponEntity: ent }),
      shot(108, 0, 1, { weaponEntity: ent }),
      reload({ t: 109.5, weaponEntity: ent }), // mag-out at max(t − 1.2, last shot + 0.2) = 108.3
      reload({ t: 120, end: 122, rounds: 5, player: 8, slot: 2 }), // MP7 via loadout slot, 5 shells
      shot(130, 0, 1, { weaponEntity: ent }),
      reload({ t: 130.2, end: 130.8, weaponEntity: ent }), // no room for a mag-out; end = last part
    ]);
    expect(cues.map((c) => [c.t, c.recipe])).toEqual([
      [99, 'r.out'],
      [100, 'r.in'],
      [expect.closeTo(108.3, 9), 'r.out'],
      [109.5, 'r.in'],
      [120, 'r.in'],
      [120.5, 'r.in'],
      [121, 'r.in'],
      [121.5, 'r.in'],
      [122, 'r.in'],
      [130.2, 'r.in'],
      [130.8, 'r.bolt'],
    ]);
    expect(cues.every((c) => c.followPlayer === c.playerIndex)).toBe(true);
  });
});

describe('foot plants', () => {
  const HZ = 28.6;
  const gait = (n: number, noise = 0, period = 0.69) => {
    const rnd = mulberry32(3);
    const t = new Float32Array(n);
    const xyz = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      t[i] = i / HZ;
      const s = Math.sin((2 * Math.PI * t[i]) / period);
      xyz[i * 3 + 1] = 0.3 * s;
      xyz[i * 3 + 2] = 0.1 + 0.12 * Math.max(0, s) + noise * (rnd() * 2 - 1);
    }
    return { t, xyz };
  };

  it('finds one plant per gait cycle at the landing', () => {
    const { t, xyz } = gait(286); // 10 s
    const plants = detectFootPlants(t, xyz, 0);
    expect(plants.length).toBe(14);
    plants.forEach((p, k) => {
      const ideal = 0.345 + 0.69 * k;
      expect(Math.abs(p.t - ideal)).toBeLessThan(0.04);
      expect(p.foot).toBe(0);
    });
  });

  it('is robust to sensor noise and ignores a still foot', () => {
    const noisy = gait(286, 0.004);
    expect(detectFootPlants(noisy.t, noisy.xyz).length).toBe(14);
    const still = gait(286, 0.004, 1e9);
    expect(detectFootPlants(still.t, still.xyz).length).toBe(0);
  });

  it('falls back to speed × stance cadence without IK, with crouch / prone categories', () => {
    const map = createMockSoundMap();
    const round = createMockRound(1);
    for (const tr of round.tracks) tr.ik = undefined;
    const v = round.tracks[0].view as NonNullable<PlayerTrack['view']>;
    for (let i = 0; i < v.t.length; i++) if (v.t[i] >= 50 && v.t[i] < 55) v.stance[i] = 1;
    const cues = buildSoundCues(round, map);
    const walk = of(cues, 'footstep', (c) => c.playerIndex === 0 && c.t >= 45 && c.t < 49.95);
    const crouch = of(cues, 'footstep', (c) => c.playerIndex === 0 && c.t >= 50.05 && c.t < 55);
    expect(walk.every((c) => c.recipe === 'mock.footstep.walk')).toBe(true);
    expect(crouch.every((c) => c.recipe === 'mock.footstep.crouch')).toBe(true);
    // 15 m at 1.05 m / step standing (0.35 s), then 15 m at 0.9 m / step crouched (0.3 s)
    expect(walk.length).toBe(14);
    expect(crouch.length).toBeGreaterThanOrEqual(15);
    expect(crouch.length).toBeLessThanOrEqual(17);
  });

  /** Positions-only track (no view / IK) walking +X at `v` m/s; `hold` repeats every other position sample. */
  const positionsOnly = (v: number, hold: boolean, fall = false): PlayerTrack => {
    const n = 300;
    const t = new Float32Array(n);
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      t[i] = 100 + i / HZ;
      const k = hold ? i - (i % 2) : i;
      const tk = 100 + k / HZ;
      pos[i * 3] = v * (tk - 100);
      const df = Math.max(0, tk - 102);
      pos[i * 3 + 2] = fall ? Math.max(0, 3.4 - 0.5 * 9.81 * df * df) : 0;
    }
    return { playerIndex: 0, t, pos, bodyT: t, bodyQ: new Float32Array(0), presence: [] };
  };
  const only = (tr: PlayerTrack) =>
    buildSoundCues({ ...createMockRound(1), events: [], tracks: [tr], devices: [] }, createMockSoundMap());

  it('integrates distance from positions, robust to held (repeated) samples', () => {
    for (const hold of [false, true]) {
      const steps = of(only(positionsOnly(3, hold)), 'footstep');
      // 10.45 s × 3 m/s = 31.3 m at 1.05 m per step
      expect(steps.length).toBeGreaterThanOrEqual(28);
      expect(steps.length).toBeLessThanOrEqual(30);
      const gaps = steps.slice(1).map((s, i) => s.t - steps[i].t);
      for (const g of gaps) expect(g).toBeGreaterThan(0.3);
    }
    expect(of(only(positionsOnly(0.1, false)), 'footstep')).toHaveLength(0);
  });

  it('emits one landing after a fall, also with held samples', () => {
    for (const hold of [false, true]) {
      const land = of(
        only(positionsOnly(0, hold, true)),
        'footstep',
        (c) => c.recipe === 'mock.footstep.land',
      );
      expect(land).toHaveLength(1);
      expect(land[0].t).toBeCloseTo(102 + Math.sqrt((2 * 3.4) / 9.81), 1);
    }
  });

  it('fills IK gaps with distance steps', () => {
    const round = createMockRound(1);
    const ik = round.tracks[0].ik as NonNullable<PlayerTrack['ik']>;
    // IK frozen (no gait) from t = 50 on
    for (let i = 0; i < ik.t.length; i++) {
      if (ik.t[i] < 50) continue;
      ik.lFoot[i * 3 + 2] = 0.1;
      ik.rFoot[i * 3 + 2] = 0.1;
    }
    const steps = of(buildSoundCues(round, createMockSoundMap()), 'footstep', (c) => c.playerIndex === 0);
    const late = steps.filter((c) => c.t > 51 && c.t < 55);
    expect(late.length).toBeGreaterThanOrEqual(10); // 12 m at 1.05 m per step
  });
});

describe('robustness and performance', () => {
  it('handles empty rounds and sound maps without categories', () => {
    const base = createMockRound(1);
    const empty: RoundData = {
      ...base,
      events: [],
      tracks: [],
      devices: [],
      weapons: [],
      health: [],
      clock: undefined,
    };
    expect(() => buildSoundCues(empty, createMockSoundMap())).not.toThrow();
    const bare: SoundMap = { ...createMockSoundMap(), categories: {}, weapons: {} };
    expect(buildSoundCues(base, bare)).toEqual([]);
  });

  it('reads decoder fields defensively and ignores undefined tuning overrides', () => {
    const odd = withEvents([
      { kind: 'explosion', t: 30, gadget: 'frag_grenade', player: 4 } as unknown as GameEvent, // no pos
      { kind: 'detonate', t: 40 },
    ]);
    const opts = { footsteps: false, tuning: { perspectiveBoost: undefined, runSpeed: undefined } };
    const cues = buildSoundCues({ ...odd, devices: [] }, createMockSoundMap(), opts);
    const ex = of(cues, 'explosion');
    expect(ex.map((c) => [c.t, c.recipe])).toEqual([
      [30, 'mock.explosion.frag'],
      [40, 'mock.explosion.c4'],
    ]);
    expect(ex[0].pos).toBeDefined(); // thrower position fallback
    expect(cues.every((c) => Number.isFinite(c.priority))).toBe(true);
    // with the mock's frag projectile but no decoded explosion event, the blast comes from the device
    const fromDevice = of(buildSoundCues(withEvents([]), createMockSoundMap(), opts), 'explosion');
    expect(fromDevice.map((c) => [c.t, c.recipe, c.entityId])).toEqual([
      [143, 'mock.explosion.frag', String(0xf00c4000)],
    ]);
  });

  it('detects drone hops (not the deployment throw) and clamps engine loops to the spawn', () => {
    const base = createMockRound(1);
    const n = 120;
    const t = new Float32Array(n);
    const pos = new Float32Array(n * 3);
    const arc = (u: number) => (u > 0 && u < 0.6 ? 2.4 * u - 4 * u * u : 0);
    for (let i = 0; i < n; i++) {
      t[i] = 20 + i / 28.6;
      pos[i * 3] = i * 0.05;
      pos[i * 3 + 2] = 0.1 + arc(t[i] - 20) + arc(t[i] - 22); // throw arc at spawn, hop at 22
    }
    const drone: DeviceTrack = { entityId: '77', kind: 'drone', ownerPlayerIndex: 3, t, pos, spawn: 20.5 };
    const cues = buildSoundCues({ ...base, events: [], tracks: [], devices: [drone] }, createMockSoundMap());
    const jumps = of(cues, 'gadget', (c) => c.recipe === 'mock.drone.jump');
    expect(jumps).toHaveLength(1);
    expect(jumps[0].t).toBeCloseTo(22, 1);
    expect(of(cues, 'gadget', (c) => c.recipe === 'mock.drone.land')).toHaveLength(1);
    const loops = of(cues, 'loopStart');
    expect(loops).toHaveLength(1);
    expect(loops[0].t).toBe(20.5);
    expect(loops[0]).toMatchObject({ followEntity: '77', entityId: '77', playerIndex: 3 });
    expect(explosionCategory('FRAG_GRENADE')).toBe('explosion.frag');
    expect(explosionCategory('breach_charge')).toBe('explosion.breach');
    expect(explosionCategory('nitro_cell')).toBe('explosion.c4');
    expect(explosionCategory('claymore')).toBe('explosion.claymore');
    expect(explosionCategory(undefined)).toBe('explosion.generic');
  });

  it('builds a round with ~650 rounds fired in under 30 ms', () => {
    const base = createMockRound(1);
    const extra: GameEvent[] = [];
    for (let i = 0; i < 300; i++) {
      const p = i % 10;
      extra.push(shot(46 + i * 0.5, p, 1 + (i % 3), { weaponEntity: base.weapons[p].entityId }));
    }
    const round = withEvents([...base.events, ...extra], base);
    const total = round.events.reduce((s, e) => s + (e.kind === 'shot' ? e.count : 0), 0);
    expect(total).toBeGreaterThan(600);
    const map = createMockSoundMap();
    let best = Number.POSITIVE_INFINITY;
    let cues: SoundCue[] = [];
    for (let k = 0; k < 5; k++) {
      const t0 = performance.now();
      cues = buildSoundCues(round, map);
      best = Math.min(best, performance.now() - t0);
    }
    expect(of(cues, 'shot')).toHaveLength(total);
    expect(best).toBeLessThan(30);
  });
});

describe('drone motor spans (unit 131)', () => {
  /** A drone moving 2 m/s in [2, 4], jittering by 1 cm at 4.5 / 5.6, moving again in [6, 7], parked to 20. */
  function drone(): DeviceTrack {
    const t: number[] = [];
    const pos: number[] = [];
    let x = 0;
    for (let s = 0; s <= 20 + 1e-9; s += 1 / 30) {
      const moving = (s > 2 && s <= 4) || (s > 6 && s <= 7);
      if (moving) x += 2 / 30;
      const jitter = Math.abs(s - 4.5) < 0.02 || Math.abs(s - 5.6) < 0.02 ? 0.01 : 0;
      t.push(s);
      pos.push(x + jitter, 0, 0);
    }
    return {
      entityId: 'd9',
      kind: 'drone',
      t: new Float32Array(t),
      pos: new Float32Array(pos),
      spawn: 0,
      despawn: 20,
    };
  }
  function motorMap(shaped: boolean): SoundMap {
    const map = createMockSoundMap();
    const id = map.categories['drone.engine']?.[0] as string;
    const r = map.recipes[id];
    const rtpc: SoundRtpc[] = [
      {
        gp: 1,
        input: 'drone.velocity',
        param: 'volume',
        points: [
          [0, 0],
          [30, 1],
        ],
      },
    ];
    map.recipes[id] = { ...r, variants: r.variants.map((v) => v.map((l) => (shaped ? { ...l, rtpc } : l))) };
    return map;
  }
  const spans = (cues: SoundCue[]) =>
    of(cues, 'loopStart', (c) => c.followEntity === 'd9').map((a) => [
      a.t,
      of(cues, 'loopStop', (c) => c.loopKey === a.loopKey)[0]?.t ?? Number.NaN,
    ]);
  const round = { ...createMockRound(1), devices: [drone()] };

  it('a velocity-shaped motor runs one loop over the driving span, past the jitter, with a tail', () => {
    const s = spans(buildSoundCues(round, motorMap(true)));
    expect(s).toHaveLength(1);
    expect(s[0][0]).toBeCloseTo(2 - 0.1 + 1 / 30, 1);
    expect(s[0][1]).toBeCloseTo(7 + 1.5, 1);
  });

  it('without game-parameter curves (or with rtpc off) a loop per movement segment, as before', () => {
    const plain = spans(buildSoundCues(round, motorMap(false)));
    const off = spans(buildSoundCues(round, motorMap(true), { rtpc: false }));
    expect(off).toEqual(plain);
    // the 2–4 s drive (+ the 4.5 s twitch inside its hang), then a restart on the 1 cm twitch at 5.6 s
    expect(plain).toHaveLength(2);
    expect(plain[1][0]).toBeLessThan(5.7);
    expect(plain[0][1]).toBeLessThan(4.9); // 0.25 s after the twitch
  });

  it('ignores the deployment throw (the first second after the spawn)', () => {
    const thrown = drone();
    for (let i = 0; i < thrown.t.length && thrown.t[i] <= 0.9; i++)
      thrown.pos[i * 3] = -10 + 10 * thrown.t[i];
    const s = spans(buildSoundCues({ ...round, devices: [thrown] }, motorMap(true)));
    expect(s[0][0]).toBeGreaterThanOrEqual(1);
  });
});

describe('weapon switch and revive cues (unit 148)', () => {
  const map = createMockSoundMap();
  const sw = (t: number, player: number, extra: Record<string, unknown> = {}): GameEvent =>
    ({ kind: 'weaponSwitch', t, player, from: '100', to: '200', ...extra }) as GameEvent;

  it('plays the mock round revive at the revived player, attributed to the reviver', () => {
    const cues = buildSoundCues(createMockRound(1), map);
    const rv = of(cues, 'revive');
    expect(rv).toHaveLength(1);
    expect(rv[0]).toMatchObject({ t: 101, recipe: 'mock.player.revive', playerIndex: 4, followPlayer: 2 });
    expect(rv[0].pos).toBeDefined();
    // perspective of the reviver or the revived: boosted
    const boosted = of(buildSoundCues(createMockRound(1), map, { perspectivePlayer: 2 }), 'revive')[0];
    expect(boosted.priority).toBe((rv[0].priority ?? 0) + 10);
  });

  it('plays a switch at the draw, skipping the first item, re-creations, the dead and double triggers', () => {
    const base = createMockRound(1);
    const death = base.events.find((e) => e.kind === 'kill' && e.victim >= 0);
    const victim = death?.kind === 'kill' ? death.victim : 0;
    const deadAt = death?.t ?? 0;
    const alive = victim === 1 ? 2 : 1;
    const round = withEvents(
      [
        ...base.events.filter((e) => e.kind === 'kill' || e.kind === 'death'),
        sw(46, alive, { initial: true, from: undefined }),
        sw(50, alive),
        sw(50.1, alive), // within switchMinGap of the previous one
        sw(52, alive, { from: '200', to: '200' }), // the item in hand re-created
        sw(53, alive, { from: '200', to: '300', slot: 4 }),
        sw(deadAt + 1, victim),
      ],
      base,
    );
    const cues = of(buildSoundCues(round, map), 'weaponSwitch');
    expect(cues.map((c) => c.t)).toEqual([50, 53]);
    for (const c of cues) {
      expect(c).toMatchObject({ recipe: 'mock.weapon.switch', playerIndex: alive, followPlayer: alive });
      expect(c.pos?.[2]).toBeGreaterThan(1);
    }
    expect(of(buildSoundCues(round, map, { actions: false }), 'weaponSwitch')).toHaveLength(0);
  });

  it('emits nothing without the categories', () => {
    const bare: SoundMap = { ...map, categories: { ...map.categories } };
    delete bare.categories['weapon.switch'];
    delete bare.categories['player.revive'];
    const round = withEvents([...createMockRound(1).events, sw(50, 1)]);
    const cues = buildSoundCues(round, bare);
    expect(of(cues, 'weaponSwitch')).toHaveLength(0);
    expect(of(cues, 'revive')).toHaveLength(0);
  });
});
