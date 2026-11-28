/**
 * Animation library build (unit 45): the game's melee state machine → the clips it plays per move,
 * posture and outcome → `<cacheDir>/anims/` (library.json + clips.bin, format in @r6/shared
 * contracts/animation.ts). Pure with respect to the filesystem except `writeAnimLibraryDir`, which
 * writes atomically (temp dir + rename, manifest last).
 *
 * Melee state machine (kind 0x49B72A1D, uid 0x3465065301 in datapc64.forge; found by state names when the
 * uid moves): clip states in blocks, each block starting at a `Knife_Start` state —
 *   block 1  standing   Knife_* / Punch_* / GunButt_* (+ _OneHanded, _OnShield_Hit)
 *   block 2  prone      (belly)          same families, Knife_Hit_Pawn
 *   block 3  prone back (supine)         GunButt_HitWall / _HitShield instead of _Hit
 *   blocks 4–6  standing knife-only variants (not used), then wall / floor breaking states.
 * The posture of a block comes from its knife clip's Hips height; lying blocks are belly then back
 * (graph order, checked visually with `character anim render`).
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AnimActionClip,
  AnimClipInfo,
  AnimDeathClip,
  AnimFpLibrary,
  AnimLibrary,
  AnimLocoClip,
  AnimMeleeClip,
  AnimMeleeKind,
  AnimMeleeOutcome,
  AnimPosture,
} from '@r6/shared';
import { ANIM_CLIP_MAGIC, crc32 } from '@r6/shared';
import { forEachSubOfForge, kindOf, readSub } from '../character/forgeRead';
import { translationOf } from '../character/math';
import { collectModel, resolveOperator } from '../character/resolve';
import { buildRig } from '../character/rig';
import type { Forge } from '../core/forge';
import {
  classifyDbno,
  classifyDeaths,
  DBNO_MACHINE,
  DBNO_NAMES,
  DEATH_MACHINE,
  DEATH_NAMES,
  deathParams,
  findMachines,
  measureFall,
  REVIVE_MACHINE,
  REVIVE_NAMES,
  stateGroups,
} from './actions';
import {
  type AnimClip,
  CLIP_TICK_RATE,
  type ClipTrack,
  clipEvents,
  clipPhases,
  KIND_ANIM_CLIP,
  parseClip,
} from './clip';
import {
  FP_BONES,
  FP_GENERIC,
  FP_MELEE_MACHINE,
  FP_NAV_MACHINE,
  FP_SKELETON,
  fpMeleeClips,
  fpSkeletonFrom,
  fpSprintSpeed,
} from './fp';
import { hasStateNames, KIND_STATE_MACHINE, type NamedClipRef, namedClipRefs } from './graph';
import { ACTION_TABLE, LOCO_MACHINE, LOCO_TABLE, measureLocoClip } from './locomotion';
import { clipPose, type PoseRig, poseRigFromNodes } from './sheet';

/**
 * Bump when the library output changes for the same install (readers treat other versions as stale).
 * 2 (unit 49): locomotion cycles, death clips and the reference skeleton.
 * 3 (unit 51): the death machine's clips and thresholds (`deaths`, `deathParams`), DBNO entry / idle /
 * crawl and revive actions.
 * 4 (unit 54): first person (`fp`): the FP skeleton, the generic FP clips and the FP melee clips.
 */
export const ANIM_LIBRARY_VERSION = 4;

/**
 * Hit zones the replay can't tell apart (it records only `headshot`): their clips are not packed, so the
 * standing Legs_Randomized group and the crouched Leg / arm groups never play.
 */
const UNSELECTABLE_ZONES = new Set(['legs', 'leftArm', 'rightArm']);
export const ANIM_LIBRARY_FILE = 'library.json';
export const ANIM_LIBRARY_BIN = 'clips.bin';

/** The melee state machine in the current build (datapc64.forge). */
export const MELEE_STATE_MACHINE = 0x3465065301n;
const MELEE_NAMES = ['Knife_Start', 'Knife_Hit', 'Knife_Missed', 'GunButt_Start', 'Punch_Missed'];

const HIPS = crc32('Hips') >>> 0;

/** Everything the build reads (the default reads the install; tests inject synthetic data). */
export interface AnimBuildSource {
  read(uid: bigint): { kind: number; payload: Uint8Array } | undefined;
  kindOf(uid: bigint): number | undefined;
  /** State-machine records of the main data forge, for finding the melee machine when its uid moved. */
  stateMachines?(fn: (uid: bigint, payload: Uint8Array) => void): void;
  /** Reference skeleton the locomotion clips are measured on (unit 49; Thermite's body rig). */
  rig?(): PoseRig | undefined;
  gameBuild?: string;
}

/** Hero whose body skeleton measures the locomotion clips (the rig of the clip contact sheets). */
export const REFERENCE_HERO = '423855929';

/** Body rig of a hero (undefined when the hero or its body model can't be resolved). */
export function heroPoseRig(forge: Forge, hero = REFERENCE_HERO): PoseRig | undefined {
  try {
    const op = resolveOperator(forge, hero);
    const body = op?.items.find((i) => i.slot === 0);
    if (!body?.groups[0]) return undefined;
    const m = collectModel(forge, body.groups[0]);
    return poseRigFromNodes(buildRig(m.bindings, m.skeletons).nodes);
  } catch {
    return undefined;
  }
}

/** Bind Hips height of a rig (m). */
export function rigHipsHeight(rig: PoseRig): number | undefined {
  const i = rig.name.indexOf('Hips');
  if (i < 0) return undefined;
  const bind = clipPose(rig, { duration: 0, tracks: [] } as unknown as AnimClip, 0);
  return translationOf(bind[i])[2];
}

export function forgeAnimSource(forge: Forge): AnimBuildSource {
  return {
    read: (uid) => {
      const s = readSub(forge, uid);
      return s ? { kind: s.kind, payload: s.payload } : undefined;
    },
    kindOf: (uid) => kindOf(forge, uid),
    stateMachines: (fn) => {
      forEachSubOfForge(forge, 'datapc64.forge', (s) => {
        if (s.kind === KIND_STATE_MACHINE) fn(s.uid, s.payload);
      });
    },
    rig: () => heroPoseRig(forge),
  };
}

/** The melee state machine: the known uid, else the state machine holding the melee state names. */
export function findMeleeMachine(src: AnimBuildSource): { uid: bigint; payload: Uint8Array } | undefined {
  const known = src.read(MELEE_STATE_MACHINE);
  if (known?.kind === KIND_STATE_MACHINE && hasStateNames(known.payload, MELEE_NAMES))
    return { uid: MELEE_STATE_MACHINE, payload: known.payload };
  let found: { uid: bigint; payload: Uint8Array } | undefined;
  src.stateMachines?.((uid, payload) => {
    if (!found && hasStateNames(payload, MELEE_NAMES)) found = { uid, payload: payload.slice() };
  });
  return found;
}

/** Move family, outcome and preference (lower wins) of a melee state name. */
export function meleeStateOf(
  name: string,
): { kind: AnimMeleeKind; outcome: AnimMeleeOutcome; rank: number } | undefined {
  const m = /^(Knife|Punch|GunButt)_(Start|Hit|Hit_Pawn|HitWall|Missed)(_OneHanded)?$/.exec(name);
  if (!m) return undefined;
  const kind: AnimMeleeKind =
    m[1] === 'Knife' ? 'knife' : m[1] === 'Punch' ? 'punch' : m[3] ? 'gunButtOneHanded' : 'gunButt';
  if (m[2] === 'Missed') return { kind, outcome: 'miss', rank: 0 };
  const rank = m[2] === 'Hit' ? 0 : m[2] === 'Hit_Pawn' ? 1 : m[2] === 'Start' ? 2 : 3;
  return { kind, outcome: 'hit', rank };
}

/** Hips height (m) at the first key of a clip, or undefined without a Hips translation track. */
export function hipsHeight(c: AnimClip): number | undefined {
  const t = c.tracks.find((x) => x.bone === HIPS && x.kind === 'pos');
  return t ? t.values[2] : undefined;
}

export interface MeleeSelection {
  kind: AnimMeleeKind;
  posture: AnimPosture;
  outcome: AnimMeleeOutcome;
  clip: bigint;
  name: string;
}

/**
 * Pick one clip per (move, posture, outcome) from the melee machine's named clip states (graph order).
 * `postureOf` classifies a block's knife clip ('stand' / 'lying' / undefined = unknown).
 */
export function selectMeleeClips(
  refs: readonly NamedClipRef[],
  postureOf: (clip: bigint) => 'stand' | 'lying' | undefined,
): { picks: MeleeSelection[]; blocks: number; variants: number } {
  // blocks start at each Knife_Start state; wall / floor states end the melee part
  const blocks: NamedClipRef[][] = [];
  for (const r of refs) {
    if (r.name === 'Knife_Start') blocks.push([]);
    if (/^(Breakable|Unbreakable)_/.test(r.name)) break;
    blocks[blocks.length - 1]?.push(r);
  }
  const picks = new Map<string, MeleeSelection & { rank: number }>();
  const used = new Set<AnimPosture>();
  let lying = 0;
  let variants = 0;
  for (const b of blocks) {
    const knife = b.find((r) => r.name === 'Knife_Start') ?? b[0];
    const pc = knife ? postureOf(knife.clip) : undefined;
    let posture: AnimPosture | undefined;
    if (pc === 'stand') posture = 'stand';
    else if (pc === 'lying') {
      lying++;
      posture = lying === 1 ? 'prone' : lying === 2 ? 'proneBack' : undefined;
    }
    if (!posture || used.has(posture)) {
      variants++;
      continue;
    }
    used.add(posture);
    for (const r of b) {
      const st = meleeStateOf(r.name);
      if (!st) continue;
      const key = `${st.kind}.${posture}.${st.outcome}`;
      const prev = picks.get(key);
      if (!prev || st.rank < prev.rank)
        picks.set(key, {
          kind: st.kind,
          posture,
          outcome: st.outcome,
          clip: r.clip,
          name: r.name,
          rank: st.rank,
        });
    }
  }
  return {
    picks: [...picks.values()].map(({ rank: _r, ...p }) => p),
    blocks: blocks.length,
    variants,
  };
}

// ── packing ──

const PACK_KIND = { rot: 0, pos: 1, scalar: 2 } as const;
const PACK_WIDTH = [4, 3, 1];

/** Pack a decoded game clip (rot / pos / scalar tracks) into the library clip format (`decodeAnimClip`). */
/** The parts of a clip that are packed (decoded game clips, or procedural mock clips). */
export interface PackableClip {
  duration: number;
  tracks: readonly Pick<ClipTrack, 'bone' | 'kind' | 'ticks' | 'values'>[];
}

export function packClip(c: PackableClip): Uint8Array {
  const tracks = c.tracks.filter((t) => t.kind === 'rot' || t.kind === 'pos' || t.kind === 'scalar');
  let size = 12;
  for (const t of tracks) {
    const k = PACK_KIND[t.kind as keyof typeof PACK_KIND];
    size += 8;
    size = ((size + 2 * t.ticks.length + 3) & ~3) + 4 * t.ticks.length * PACK_WIDTH[k];
  }
  const out = new Uint8Array(size);
  const d = new DataView(out.buffer);
  d.setUint32(0, ANIM_CLIP_MAGIC, true);
  d.setFloat32(4, c.duration, true);
  d.setUint16(8, tracks.length, true);
  d.setUint16(10, CLIP_TICK_RATE, true);
  let o = 12;
  for (const t of tracks) {
    const k = PACK_KIND[t.kind as keyof typeof PACK_KIND];
    const w = PACK_WIDTH[k];
    const K = t.ticks.length;
    d.setUint32(o, t.bone >>> 0, true);
    out[o + 4] = k;
    d.setUint16(o + 6, K, true);
    o += 8;
    for (let j = 0; j < K; j++) d.setUint16(o + 2 * j, t.ticks[j], true);
    o = (o + 2 * K + 3) & ~3;
    for (let j = 0; j < K * w; j++) d.setFloat32(o + 4 * j, t.values[j], true);
    o += 4 * K * w;
  }
  return out;
}

// ── build ──

export interface AnimBuildOptions {
  fingerprint?: string;
  signal?: AbortSignal;
  progress?: (phase: string, done: number, total: number) => void;
}

export interface AnimLibraryBuild {
  library: AnimLibrary;
  bin: Uint8Array;
}

/** Build the library (manifest + packed clip bytes) from the install. Throws when the melee machine is missing. */
export function buildAnimLibrary(src: AnimBuildSource, opts: AnimBuildOptions = {}): AnimLibraryBuild {
  opts.progress?.('graph', 0, 1);
  const sm = findMeleeMachine(src);
  if (!sm) throw new Error('animation: melee state machine not found');
  const isClip = (uid: bigint) => src.kindOf(uid) === KIND_ANIM_CLIP;
  const refs = namedClipRefs(sm.payload, isClip);
  const parsed = new Map<bigint, AnimClip | null>();
  const clipOf = (uid: bigint): AnimClip | undefined => {
    let c = parsed.get(uid);
    if (c === undefined) {
      const r = src.read(uid);
      c = (r && r.kind === KIND_ANIM_CLIP ? parseClip(r.payload) : undefined) ?? null;
      parsed.set(uid, c);
    }
    return c ?? undefined;
  };
  const sel = selectMeleeClips(refs, (uid) => {
    const c = clipOf(uid);
    const h = c ? hipsHeight(c) : undefined;
    return h === undefined ? undefined : h > 0.55 ? 'stand' : 'lying';
  });
  opts.progress?.('clips', 0, sel.picks.length);

  const clips: AnimClipInfo[] = [];
  const index = new Map<bigint, number>();
  const parts: Uint8Array[] = [];
  let offset = 0;
  const melee: AnimMeleeClip[] = [];
  const add = (uid: bigint, name: string): number | undefined => {
    let ci = index.get(uid);
    if (ci === undefined) {
      const c = clipOf(uid);
      if (!c) return undefined;
      const bytes = packClip(c);
      ci = clips.length;
      index.set(uid, ci);
      const info: AnimClipInfo = {
        uid: uid.toString(),
        name,
        duration: c.duration,
        offset,
        length: bytes.length,
        tracks: c.tracks.length,
        phases: clipPhases(c).map((x) => x.tick / CLIP_TICK_RATE),
      };
      // unit 54: FP clips carry their event keys (reload ammo refill)
      const ev = name.startsWith('fp_') ? clipEvents(c) : [];
      if (ev.length) info.events = ev.map((e) => ({ t: e.tick / CLIP_TICK_RATE, id: e.id }));
      clips.push(info);
      parts.push(bytes);
      offset += bytes.length; // packed clips are 4-byte multiples
    }
    return ci;
  };
  for (const [i, p] of sel.picks.entries()) {
    opts.signal?.throwIfAborted();
    const ci = add(p.clip, p.name);
    if (ci === undefined) continue;
    melee.push({ kind: p.kind, posture: p.posture, outcome: p.outcome, clip: ci });
    opts.progress?.('clips', i + 1, sel.picks.length);
  }

  // unit 49: locomotion cycles (measured on the reference rig when there is one) and death clips
  opts.progress?.('locomotion', 0, LOCO_TABLE.length);
  const rig = src.rig?.();
  const refHips = rig ? rigHipsHeight(rig) : undefined;
  const locoRefs = new Set<bigint>();
  const lm = src.read(LOCO_MACHINE);
  if (lm?.kind === KIND_STATE_MACHINE)
    for (const r of namedClipRefs(lm.payload, isClip)) locoRefs.add(r.clip);
  const locomotion: AnimLocoClip[] = [];
  const measured = LOCO_TABLE.map((e) => {
    const c = clipOf(e.uid);
    return c && rig ? measureLocoClip(rig, c, e.dir) : undefined;
  });
  // ground: standing / crouched clips put their lowest joint where the standing idle has it; lying
  // cycles take the Hips height of their set's idle (the crawl clips sit ~0.25 m lower in their root)
  const idleOf = (set: string) => LOCO_TABLE.findIndex((e) => e.set === set && e.gait === 'idle');
  const ground0 = measured[idleOf('stand')]?.ground;
  const liftOf = (i: number): number => {
    const m = measured[i];
    if (!m || ground0 === undefined) return 0;
    const own = ground0 - m.ground;
    const e = LOCO_TABLE[i];
    if (e.set !== 'prone' || e.gait === 'idle') return own;
    const idle = measured[idleOf(e.set)];
    return idle ? ground0 - idle.ground + idle.hips - m.hips : own;
  };
  for (const [i, e] of LOCO_TABLE.entries()) {
    opts.signal?.throwIfAborted();
    const ci = add(e.uid, `${e.set}_${e.gait}_${e.dir}`);
    if (ci === undefined) continue;
    const m = measured[i];
    locomotion.push({
      set: e.set,
      gait: e.gait,
      dir: e.dir,
      speed: e.gait === 'idle' ? 0 : round3(m?.speed ?? e.speed),
      lead: round3(m?.lead ?? 0),
      lift: round3(liftOf(i)),
      clip: ci,
    });
    opts.progress?.('locomotion', i + 1, LOCO_TABLE.length);
  }
  const actions: AnimActionClip[] = [];
  for (const a of ACTION_TABLE) {
    const ci = add(a.uid, a.name);
    if (ci !== undefined) actions.push({ action: a.action, clip: ci });
  }

  // unit 51: the death machine (cause × posture × hit side × zone × motion) and the DBNO / revive machines
  opts.progress?.('deaths', 0, 1);
  const machines = findMachines(src, {
    death: { uid: DEATH_MACHINE, names: DEATH_NAMES },
    dbno: { uid: DBNO_MACHINE, names: DBNO_NAMES },
    revive: { uid: REVIVE_MACHINE, names: REVIVE_NAMES },
  });
  const deaths: AnimDeathClip[] = [];
  const dm = machines.death;
  const params = dm ? deathParams(dm.payload) : undefined;
  if (dm) {
    const g = stateGroups(dm.payload, isClip);
    for (const e of classifyDeaths(g.names, g.groups)) {
      opts.signal?.throwIfAborted();
      if (e.zone && UNSELECTABLE_ZONES.has(e.zone)) continue;
      const c = clipOf(e.uid);
      const ci = c ? add(e.uid, e.state) : undefined;
      if (!c || ci === undefined) continue;
      const { uid: _u, ...fields } = e;
      deaths.push({ ...fields, ...measureFall(c, rig), clip: ci });
    }
  }
  const dbnoG = machines.dbno ? stateGroups(machines.dbno.payload, isClip) : undefined;
  const reviveG = machines.revive ? stateGroups(machines.revive.payload, isClip) : undefined;
  let dbnoActions = 0;
  for (const e of classifyDbno(dbnoG, reviveG)) {
    const ci = add(e.uid, e.state);
    if (ci === undefined) continue;
    const a: AnimActionClip = { action: e.action, clip: ci, state: e.state };
    if (e.posture) a.posture = e.posture;
    if (e.dir !== undefined) a.dir = e.dir;
    actions.push(a);
    dbnoActions++;
  }
  opts.progress?.('deaths', 1, 1);

  // unit 54: first person (skeleton, generic FP clips, FP melee)
  const fp = buildFpSection(src, add, isClip);
  const bin = new Uint8Array(offset);
  let o = 0;
  for (const p of parts) {
    bin.set(p, o);
    o += p.length;
  }
  const library: AnimLibrary = {
    format: 'r6-anims',
    version: ANIM_LIBRARY_VERSION,
    builtAt: new Date().toISOString(),
    bin: ANIM_LIBRARY_BIN,
    clips,
    melee,
    locomotion,
    actions,
    deaths,
    stats: {
      meleeMachine: Number(sm.uid & 0xffffffffffffn),
      clipRefs: refs.length,
      namedRefs: refs.filter((r) => r.name).length,
      blocks: sel.blocks,
      variantBlocks: sel.variants,
      clips: clips.length,
      bytes: bin.length,
      locomotion: locomotion.length,
      locoInMachine: LOCO_TABLE.filter((e) => locoRefs.has(e.uid)).length,
      actions: actions.length,
      measured: measured.filter(Boolean).length,
      deaths: deaths.length,
      dbnoActions,
      deathMachine: dm ? Number(dm.uid & 0xffffffffffffn) : 0,
    },
  };
  if (params) library.deathParams = params;
  if (fp) {
    library.fp = fp;
    library.stats = { ...library.stats, fpClips: Object.keys(fp.clips).length, fpMelee: fp.melee.length };
  }
  if (refHips !== undefined) library.reference = { hips: round3(refHips) };
  if (src.gameBuild) library.gameBuild = src.gameBuild;
  if (opts.fingerprint) library.fingerprint = opts.fingerprint;
  return { library, bin };
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Unit 54: the FP part of the library (undefined when the FP skeleton is missing). */
function buildFpSection(
  src: AnimBuildSource,
  add: (uid: bigint, name: string) => number | undefined,
  isClip: (uid: bigint) => boolean,
): AnimFpLibrary | undefined {
  const sr = src.read(FP_SKELETON);
  const sk = sr ? fpSkeletonFrom(FP_SKELETON, sr.payload) : undefined;
  if (!sk) return undefined;
  const clips: AnimFpLibrary['clips'] = {};
  for (const g of FP_GENERIC) {
    if (!isClip(g.uid)) continue;
    const ci = add(g.uid, `fp_${g.role}`);
    if (ci !== undefined) clips[g.role] = ci;
  }
  const melee: AnimMeleeClip[] = [];
  const mm = src.read(FP_MELEE_MACHINE);
  if (mm?.kind === KIND_STATE_MACHINE) {
    for (const p of fpMeleeClips(mm.payload, isClip)) {
      const ci = add(p.clip, `fp_${p.state}`);
      if (ci !== undefined) melee.push({ kind: p.kind, posture: 'stand', outcome: p.outcome, clip: ci });
    }
  }
  const out: AnimFpLibrary = {
    skeleton: { uid: sk.uid.toString(), hash: sk.hash, parent: sk.parent, t: sk.t, q: sk.q },
    bones: { ...FP_BONES },
    clips,
    melee,
  };
  const nav = src.read(FP_NAV_MACHINE);
  const sprint = nav?.kind === KIND_STATE_MACHINE ? fpSprintSpeed(nav.payload) : undefined;
  if (sprint !== undefined) out.sprintSpeed = sprint;
  return out;
}

function rmQuiet(p: string) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

/** Write a built library into `dir` atomically (temp dir + rename, manifest last). */
export function publishAnimLibrary(dir: string, build: AnimLibraryBuild): void {
  const tmp = `${dir}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.mkdirSync(tmp, { recursive: true });
  try {
    fs.writeFileSync(path.join(tmp, build.library.bin), build.bin);
    fs.writeFileSync(path.join(tmp, ANIM_LIBRARY_FILE), JSON.stringify(build.library));
    const old = `${dir}.old-${process.pid}-${Date.now().toString(36)}`;
    const had = fs.existsSync(dir);
    if (had) fs.renameSync(dir, old);
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      if (had) fs.renameSync(old, dir);
      throw e;
    }
    if (had) rmQuiet(old);
  } catch (e) {
    rmQuiet(tmp);
    throw e;
  }
}

/** Build from the install into `<cacheDir>/anims/`. */
export function writeAnimLibraryDir(
  src: AnimBuildSource,
  cacheDir: string,
  opts: AnimBuildOptions = {},
): AnimLibrary {
  const build = buildAnimLibrary(src, opts);
  opts.signal?.throwIfAborted();
  publishAnimLibrary(path.join(cacheDir, 'anims'), build);
  return build.library;
}

/** Read a published library (undefined when missing or unreadable). */
export function readAnimLibrary(cacheDir: string): AnimLibrary | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, 'anims', ANIM_LIBRARY_FILE), 'utf8'));
    return j && j.format === 'r6-anims' && Array.isArray(j.clips) ? (j as AnimLibrary) : undefined;
  } catch {
    return undefined;
  }
}
