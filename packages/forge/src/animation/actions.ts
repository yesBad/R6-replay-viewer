/**
 * Death, DBNO and revive clips for the animation library (unit 51), read from the game's state machines
 * by their state names (docs/research/animation.md "Death machine", "DBNO machine").
 *
 * A state machine record (kind 0x49B72A1D) writes a state's clip references (`0A <u64 uid>`, 52 bytes
 * apart for the children of a random selector) before the state's name, and a parent's name after all of
 * its children (post-order). So each name closes a *group*: the clips since the previous name. A group's
 * ancestors are among the names that follow it; the classifiers below take, per level, the first
 * following name of a known set (e.g. the first of Explosion / Melee / Shotgun / Bullets / … is the
 * damage branch). Transition conditions are records `6A 4E 2D B8 03 60` then
 *   `00 08 <u32 value> <u32 2> <u32 variable>`                    (integer compare)
 *   `00 10 <f32 value> <u32 0> <u32 variable> <f32 …>`              (float compare)
 * with the variable names in a table at the end of the record: `<u32 hash> <u8 length> 01 <ASCII>`.
 *
 * Death machine 0xBD168A539: Explosion / Shotgun (by hit side), Melee (DefaultDeath), Bullets →
 * StandingStill → Standing (random UpperBody / Head / Legs groups) or Crouch → Cr_<side> → <zone>,
 * Bullets → Moving → death_Forward (Fast / Slow) / death_Backward (Slow), Incapacitated (finished while
 * down: Back / Front = the side the body lies on), Prone / Prone_Back (lying deaths of any cause).
 * DBNO machine 0x28C22BBC6B: Entry_Oriented (per entry posture, five random variants, all ending on the
 * DBNO idle pose), BasePose Idle_BackLt, Nav_BackLt crawl (Forward / Backward / Leftward / Rightward).
 * Revive machine 0x28C22BBC6A: Back_Pose → Incapacitated_Revive_Slave (the revived player).
 */
import type {
  AnimActionKind,
  AnimDeathCause,
  AnimDeathMotion,
  AnimDeathParams,
  AnimDeathPosture,
  AnimHitSide,
  AnimHitZone,
} from '@r6/shared';
import { crc32 } from '@r6/shared';
import { translationOf } from '../character/math';
import type { AnimClip } from './clip';
import { hasStateNames, KIND_STATE_MACHINE, namedClipRefs } from './graph';
import { DEATH_MACHINE } from './locomotion';
import { clipPose, type PoseRig } from './sheet';

export { DEATH_MACHINE };
export const DBNO_MACHINE = 0x28c22bbc6bn;
export const REVIVE_MACHINE = 0x28c22bbc6an;
export const DEATH_NAMES = ['UpperBody_Randomized', 'Head_Randomized', 'Cr_Front', 'death_Forward'];
export const DBNO_NAMES = ['Entry_Oriented', 'Idle_BackLt', 'Nav_BackLt'];
export const REVIVE_NAMES = ['Incapacitated_Revive_Slave', 'Back_Pose'];

// ── record structure ──

export interface StateName {
  at: number;
  name: string;
}

export interface StateGroup {
  /** The state name that closes the group. */
  name: string;
  at: number;
  /** Index of the name in `names`. */
  index: number;
  /** Clip references between the previous name and this one, in record order. */
  clips: bigint[];
}

/** Every `FF FF FF FF <len> 01 <ASCII>` state name of a record, in order. */
export function stateNames(p: Uint8Array): StateName[] {
  const out: StateName[] = [];
  for (let q = 0; q + 6 < p.length; q++) {
    if (p[q] !== 0xff || p[q + 1] !== 0xff || p[q + 2] !== 0xff || p[q + 3] !== 0xff || p[q + 5] !== 1)
      continue;
    const n = p[q + 4];
    if (!n || q + 6 + n > p.length) continue;
    let s = '';
    let ok = true;
    for (let i = 0; i < n; i++) {
      const c = p[q + 6 + i];
      if (c < 0x20 || c > 0x7e) {
        ok = false;
        break;
      }
      s += String.fromCharCode(c);
    }
    if (!ok) continue;
    out.push({ at: q, name: s });
    q += 5 + n;
  }
  return out;
}

/** The record's groups: each state name with the clip references since the previous name. */
export function stateGroups(
  p: Uint8Array,
  isClip: (uid: bigint) => boolean,
): { names: StateName[]; groups: StateGroup[] } {
  const names = stateNames(p);
  const refs = namedClipRefs(p, isClip);
  const groups: StateGroup[] = [];
  let r = 0;
  for (const [index, n] of names.entries()) {
    const clips: bigint[] = [];
    while (r < refs.length && refs[r].at < n.at) clips.push(refs[r++].clip);
    groups.push({ name: n.name, at: n.at, index, clips });
  }
  return { names, groups };
}

/** The first name after `index` that is one of `set` (the group's ancestor at that level), else undefined. */
export function scopeOf(
  names: readonly StateName[],
  index: number,
  set: ReadonlySet<string>,
): string | undefined {
  for (let i = index + 1; i < names.length; i++) if (set.has(names[i].name)) return names[i].name;
  return undefined;
}

/** Variable name → hash from the record's variable table (`<u32 hash> <u8 length> 01 <ASCII>`). */
export function machineVariables(p: Uint8Array): Map<string, number> {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out = new Map<string, number>();
  for (let q = 0; q + 6 < p.length; q++) {
    const n = p[q + 4];
    if (p[q + 5] !== 1 || n < 3 || q + 6 + n > p.length) continue;
    const h = d.getUint32(q, true);
    if (h === 0xffffffff) continue;
    let s = '';
    let ok = true;
    for (let i = 0; i < n; i++) {
      const c = p[q + 6 + i];
      if (c < 0x20 || c > 0x7e) {
        ok = false;
        break;
      }
      s += String.fromCharCode(c);
    }
    if (!ok || !/^[A-Za-z][A-Za-z0-9_]+$/.test(s)) continue;
    // the table names the variable by the CRC32 of its name
    if (crc32(s) >>> 0 === h) out.set(s, h);
  }
  return out;
}

const COND = [0x6a, 0x4e, 0x2d, 0xb8, 0x03, 0x60];

/** Values of the record's float compare conditions on a variable, in record order. */
export function floatConditions(p: Uint8Array, variable: number): number[] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: number[] = [];
  for (let o = 0; o + 28 <= p.length; o++) {
    if (p[o] !== COND[0] || !COND.every((b, i) => p[o + i] === b)) continue;
    if (p[o + 6] !== 0 || p[o + 7] !== 0x10) continue;
    if (d.getUint32(o + 16, true) === variable >>> 0) out.push(d.getFloat32(o + 8, true));
  }
  return out;
}

/** Thresholds of the death machine (undefined when its variables or conditions are missing). */
export function deathParams(p: Uint8Array): AnimDeathParams | undefined {
  const vars = machineVariables(p);
  const speedVar = vars.get('PawnSpeed_CachedHighSpeed');
  const yawVar = vars.get('PawnRotation_Move_yaw');
  if (speedVar === undefined || yawVar === undefined) return undefined;
  const speeds = floatConditions(p, speedVar).filter((v) => Number.isFinite(v) && v > 0);
  const yaws = floatConditions(p, yawVar).filter(Number.isFinite);
  if (speeds.length < 2 || !yaws.length) return undefined;
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    moving: r(Math.min(...speeds)),
    fast: r(Math.max(...speeds)),
    backward: r(Math.max(...yaws.map(Math.abs))),
  };
}

// ── death machine ──

export interface DeathEntry {
  uid: bigint;
  cause?: AnimDeathCause;
  posture?: AnimDeathPosture;
  side?: AnimHitSide;
  zone?: AnimHitZone;
  motion?: AnimDeathMotion;
  state: string;
}

const set = (...s: string[]) => new Set(s);
const BRANCHES = set(
  'Explosion',
  'Melee',
  'Shotgun',
  'Bullets',
  'Incapacitated',
  'FreeRagdoll',
  'BearTrap',
  'Aussie',
  'Seated',
  'Rope',
  'Ladders',
  'Prone_NoDeathAnims',
  'Freeze_Deaths',
);
const CAUSE: Record<string, AnimDeathCause> = {
  Explosion: 'explosion',
  Melee: 'melee',
  Shotgun: 'shotgun',
  Bullets: 'bullet',
};
const SIDE: Record<string, AnimHitSide> = { Front: 'front', Back: 'back', Left: 'left', Right: 'right' };
const CR_SIDES = set('Cr_Front', 'Cr_Back', 'Cr_Left', 'Cr_Right');
const STAND_ZONE: Record<string, AnimHitZone> = {
  UpperBody_Randomized: 'upperBody',
  Head_Randomized: 'head',
  Legs_Randomized: 'legs',
};
const CROUCH_ZONE: Record<string, AnimHitZone> = {
  Head: 'head',
  Leg: 'legs',
  Chest: 'chest',
  RightArm: 'rightArm',
  LeftArm: 'leftArm',
};
const LYING: Record<string, AnimDeathPosture> = { Prone: 'prone', Prone_Back: 'proneBack' };

/** Classify the death machine's clip groups (one entry per distinct clip and branch). */
export function classifyDeaths(names: readonly StateName[], groups: readonly StateGroup[]): DeathEntry[] {
  const out: DeathEntry[] = [];
  const seen = new Set<string>();
  const push = (g: StateGroup, e: Omit<DeathEntry, 'uid' | 'state'>, path: (string | undefined)[]) => {
    const state = [g.name, ...path.filter((x): x is string => !!x)].join('/');
    for (const uid of g.clips) {
      const key = `${uid}|${e.cause}|${e.posture}|${e.side}|${e.zone}|${e.motion}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ uid, ...e, state });
    }
  };
  for (const g of groups) {
    if (!g.clips.length) continue;
    const lying = LYING[g.name];
    const branch = scopeOf(names, g.index, BRANCHES);
    if (lying && branch !== 'Bullets' && branch !== 'Incapacitated') {
      push(g, { posture: lying }, []);
      continue;
    }
    if (!branch) continue;
    const cause = CAUSE[branch];
    if (branch === 'Incapacitated') {
      const side = SIDE[g.name];
      if (side) push(g, { posture: 'dbno', side }, [branch]);
      continue;
    }
    if (!cause) continue;
    if (cause === 'explosion' || cause === 'shotgun') {
      const side = SIDE[g.name];
      if (side) push(g, { cause, side }, [branch]);
      continue;
    }
    if (cause === 'melee') {
      push(g, { cause }, [branch]);
      continue;
    }
    // bullets
    const motion = scopeOf(names, g.index, set('StandingStill', 'Moving'));
    if (motion === 'StandingStill') {
      const posture = scopeOf(names, g.index, set('Standing', 'Crouch'));
      if (posture === 'Standing') {
        const zone = STAND_ZONE[g.name];
        if (zone) push(g, { cause, posture: 'stand', zone, motion: 'still' }, ['Standing', motion, branch]);
      } else if (posture === 'Crouch') {
        const zone = CROUCH_ZONE[g.name];
        const cr = scopeOf(names, g.index, CR_SIDES);
        const side = cr ? SIDE[cr.slice(3)] : undefined;
        if (zone && side)
          push(g, { cause, posture: 'crouch', side, zone, motion: 'still' }, [cr, 'Crouch', motion, branch]);
      }
    } else if (motion === 'Moving') {
      if (g.name !== 'Fast' && g.name !== 'Slow') continue; // Reorient_* are turn transitions
      const dir = scopeOf(names, g.index, set('death_Forward', 'death_Backward'));
      const m: AnimDeathMotion | undefined =
        dir === 'death_Backward'
          ? 'backward'
          : dir === 'death_Forward'
            ? g.name === 'Fast'
              ? 'fast'
              : 'slow'
            : undefined;
      if (m) push(g, { cause, motion: m }, [dir, motion, branch]);
    }
  }
  return out;
}

// ── DBNO and revive machines ──

export interface DbnoEntry {
  uid: bigint;
  action: AnimActionKind;
  posture?: AnimDeathPosture;
  dir?: number;
  state: string;
}

const ENTRY_POSTURE: Record<string, AnimDeathPosture> = {
  Stand: 'stand',
  Crouch: 'crouch',
  Prone_Back: 'proneBack',
  Prone_Belly: 'prone',
};
const ENTRIES = set('Entry_Oriented', 'DBNO', 'BearTrap', 'Tased', 'Entry_Dash', 'Entry');
const CRAWL: Record<string, number> = { Forward: 0, Backward: 180, Leftward: -90, Rightward: 90 };

/** Classify the DBNO machine (entry / idle / crawl) and the revive machine (the revived player). */
export function classifyDbno(
  dbno: { names: readonly StateName[]; groups: readonly StateGroup[] } | undefined,
  revive: { names: readonly StateName[]; groups: readonly StateGroup[] } | undefined,
): DbnoEntry[] {
  const out: DbnoEntry[] = [];
  const seen = new Set<string>();
  const push = (uid: bigint, e: Omit<DbnoEntry, 'uid'>) => {
    const key = `${uid}|${e.action}|${e.posture}|${e.dir}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ uid, ...e });
  };
  if (dbno) {
    const { names, groups } = dbno;
    for (const g of groups) {
      if (!g.clips.length) continue;
      const posture = ENTRY_POSTURE[g.name];
      if (posture && scopeOf(names, g.index, ENTRIES) === 'Entry_Oriented') {
        for (const uid of g.clips)
          push(uid, { action: 'dbnoEntry', posture, state: `${g.name}/Entry_Oriented` });
      } else if (g.name === 'Idle_BackLt') {
        push(g.clips[0], { action: 'dbnoIdle', state: 'Idle_BackLt/BasePose' });
      } else if (g.name in CRAWL && scopeOf(names, g.index, set('Nav_BackLt', 'Nav')) === 'Nav_BackLt') {
        push(g.clips[0], { action: 'dbnoCrawl', dir: CRAWL[g.name], state: `${g.name}/Nav_BackLt` });
      }
    }
  }
  if (revive) {
    const { names, groups } = revive;
    for (const g of groups) {
      if (g.name !== 'Incapacitated_Revive_Slave' || !g.clips.length) continue;
      if (scopeOf(names, g.index, set('Front_Pose', 'Back_Pose', 'BearTrap')) !== 'Back_Pose') continue;
      push(g.clips[0], { action: 'revive', state: 'Incapacitated_Revive_Slave/Back_Pose' });
    }
  }
  return out;
}

// ── measurement ──

const HIPS = crc32('Hips') >>> 0;

/**
 * Where a death clip lands: `fall` = body-frame heading (deg) of the head's final position from the Hips'
 * first position (on the rig; without one, of the Hips travel), `travel` = Hips travel (m), `rest` = final
 * Hips height (m). The crouched head groups land away from the shot (Cr_Front 134…−175°, Cr_Back −36…62°,
 * Cr_Left 61–109°, Cr_Right −58…−103°); the standing random groups land all around.
 */
export function measureFall(c: AnimClip, rig?: PoseRig): { fall: number; travel: number; rest: number } {
  const t = c.tracks.find((x) => x.bone === HIPS && x.kind === 'pos');
  if (!t || t.values.length < 3) return { fall: 0, travel: 0, rest: 0 };
  const n = t.values.length / 3;
  const x0 = t.values[0];
  const y0 = t.values[1];
  let dx = t.values[3 * (n - 1)] - x0;
  let dy = t.values[3 * (n - 1) + 1] - y0;
  const travel = Math.hypot(dx, dy);
  const head = rig ? rig.name.indexOf('Head') : -1;
  if (rig && head >= 0) {
    const h = translationOf(clipPose(rig, c, c.duration)[head]);
    dx = h[0] - x0;
    dy = h[1] - y0;
  }
  const r = (x: number, k = 1000) => Math.round(x * k) / k;
  return {
    fall: Math.hypot(dx, dy) > 1e-3 ? r((Math.atan2(dx, dy) * 180) / Math.PI, 10) : 0,
    travel: r(travel),
    rest: r(t.values[3 * (n - 1) + 2]),
  };
}

// ── lookup ──

export interface MachineSource {
  read(uid: bigint): { kind: number; payload: Uint8Array } | undefined;
  stateMachines?(fn: (uid: bigint, payload: Uint8Array) => void): void;
}

/**
 * State machines by known uid, else by their state names (one scan of the data forge for all that moved).
 * Returns the payload per requested key (undefined when not found).
 */
export function findMachines<K extends string>(
  src: MachineSource,
  wanted: Record<K, { uid: bigint; names: readonly string[] }>,
): Record<K, { uid: bigint; payload: Uint8Array } | undefined> {
  const out = {} as Record<K, { uid: bigint; payload: Uint8Array } | undefined>;
  const missing: K[] = [];
  for (const k of Object.keys(wanted) as K[]) {
    const w = wanted[k];
    const r = src.read(w.uid);
    if (r?.kind === KIND_STATE_MACHINE && hasStateNames(r.payload, w.names))
      out[k] = { uid: w.uid, payload: r.payload };
    else missing.push(k);
  }
  if (missing.length && src.stateMachines)
    src.stateMachines((uid, payload) => {
      for (const k of missing)
        if (!out[k] && hasStateNames(payload, wanted[k].names)) out[k] = { uid, payload: payload.slice() };
    });
  return out;
}
