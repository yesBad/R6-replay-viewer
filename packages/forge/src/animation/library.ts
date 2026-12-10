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
  AnimRappelLibrary,
} from '@r6/shared';
import { ANIM_CLIP_MAGIC, crc32 } from '@r6/shared';
import { forEachSubOfForge, readSub } from '../character/forgeRead';
import { translationOf } from '../character/math';
import { collectModel, resolveOperator } from '../character/resolve';
import { buildRig } from '../character/rig';
import { hex } from '../core/bytes';
import type { Forge } from '../core/forge';
import type { ForgeIndex } from '../core/forgeIndex';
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
import { KIND_STATE_MACHINE, type NamedClipRef, namedClipRefs } from './graph';
import { ACTION_TABLE, LOCO_MACHINE, LOCO_TABLE, measureLocoClip } from './locomotion';
import { RAPPEL_MACHINE, RAPPEL_TABLE } from './rappel';
import { clipPose, type PoseRig, poseRigFromNodes } from './sheet';

/**
 * Bump when the library output changes for the same install (readers treat other versions as stale).
 * 2 (unit 49): locomotion cycles, death clips and the reference skeleton.
 * 3 (unit 51): the death machine's clips and thresholds (`deaths`, `deathParams`), DBNO entry / idle /
 * crawl and revive actions.
 * 4 (unit 54): first person (`fp`): the FP skeleton, the generic FP clips and the FP melee clips.
 * 5 (unit 127): the rappel navigation clips (`rappel`), packed after every other clip.
 */
export const ANIM_LIBRARY_VERSION = 5;

/**
 * Hit zones the replay can't tell apart (it records only `headshot`): their clips are not packed, so the
 * standing Legs_Randomized group and the crouched Leg / arm groups never play.
 */
const UNSELECTABLE_ZONES = new Set(['legs', 'leftArm', 'rightArm']);
export const ANIM_LIBRARY_FILE = 'library.json';
export const ANIM_LIBRARY_BIN = 'clips.bin';

/** The melee state machine in the current build (datapc64.forge). */
export const MELEE_STATE_MACHINE = 0x3465065301n;
export const MELEE_NAMES = ['Knife_Start', 'Knife_Hit', 'Knife_Missed', 'GunButt_Start', 'Punch_Missed'];

const HIPS = crc32('Hips') >>> 0;

/**
 * Unit 123: what a state-machine scan covered, for the "not found" diagnosis: the forges asked for, those
 * missing from the index, assets read and failed (with the first error), state machines seen, and TOCs the
 * index walk left out of the scanned forges (with the first error).
 */
export interface StateMachineScan {
  forges: string[];
  notIndexed: string[];
  assets: number;
  failed: number;
  firstError?: string;
  machines: number;
  skippedTocs?: number;
  skipError?: string;
}

/** Everything the build reads (the default reads the install; tests inject synthetic data). */
export interface AnimBuildSource {
  read(uid: bigint): { kind: number; payload: Uint8Array } | undefined;
  kindOf(uid: bigint): number | undefined;
  /** State-machine records of the main data forge, for finding the melee machine when its uid moved. */
  stateMachines?(fn: (uid: bigint, payload: Uint8Array) => void): StateMachineScan | undefined | void;
  /**
   * Unit 123: state machines of the other core data forges (`MELEE_WIDE_FORGES`), scanned only when the main
   * data forge read cleanly and holds no melee machine.
   */
  moreStateMachines?(fn: (uid: bigint, payload: Uint8Array) => void): StateMachineScan | undefined | void;
  /** Unit 123: why `read(uid)` found nothing or the wrong kind (not indexed, read error, kind per forge). */
  explain?(uid: bigint): string;
  /** Unit 123: reads that threw so far (decompression, I/O), with the first error. */
  readErrors?(): { count: number; first?: string };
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

/** The main data forge (operators, animation graphs). */
export const DATA_FORGE = 'datapc64.forge';
/**
 * Unit 123: the other core data forges the melee machine is looked for in when `datapc64.forge` has none
 * (the on-demand forges hold clips too); map and bank forges are never scanned.
 */
export const MELEE_WIDE_FORGES = /^datapc64_ondemand(_set\d+|_playgo)?\.forge$/i;

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface ForgeAnimSourceOptions {
  /** Game build code of the install, stamped into the library (`gameBuild`). */
  gameBuild?: string;
}

export function forgeAnimSource(forge: Forge, opts: ForgeAnimSourceOptions = {}): AnimBuildSource {
  // unit 123: reads that throw are counted and the first is kept (they were skipped silently)
  const errors = { count: 0, first: undefined as string | undefined };
  const onError = (e: unknown, forgeName: string, asset: number) => {
    errors.count++;
    errors.first ??= `${forgeName} asset ${asset}: ${errText(e)}`;
  };
  const kinds = new Map<bigint, number | null>();
  const read = (uid: bigint) => {
    const s = readSub(forge, uid, undefined, onError);
    return s ? { kind: s.kind, payload: s.payload } : undefined;
  };
  const scan = (names: string[], fn: (uid: bigint, payload: Uint8Array) => void): StateMachineScan => {
    const r: StateMachineScan = { forges: names, notIndexed: [], assets: 0, failed: 0, machines: 0 };
    for (const name of names) {
      const fi = forge.index.forgeIndexOf(name);
      const info = fi >= 0 ? forge.index.forges[fi] : undefined;
      if (info?.skipped) {
        r.skippedTocs = (r.skippedTocs ?? 0) + info.skipped;
        r.skipError ??= info.skipError;
      }
      const ok = forEachSubOfForge(
        forge,
        name,
        (s) => {
          if (s.kind === KIND_STATE_MACHINE) {
            r.machines++;
            fn(s.uid, s.payload);
          }
        },
        (e, f, a) => {
          r.failed++;
          r.firstError ??= `${f} asset ${a}: ${errText(e)}`;
          onError(e, f, a);
        },
      );
      if (!ok) r.notIndexed.push(name);
      else for (const f of forge.index.d.assetForge) if (f === fi) r.assets++;
    }
    return r;
  };
  return {
    read,
    kindOf: (uid) => {
      // the verified kind of `kindOf`, through `read` so that failing reads are counted
      const hit = kinds.get(uid);
      if (hit !== undefined) return hit ?? undefined;
      const k = forge.index.has(uid) ? read(uid)?.kind : undefined;
      kinds.set(uid, k ?? null);
      return k;
    },
    stateMachines: (fn) => scan([DATA_FORGE], fn),
    moreStateMachines: (fn) =>
      scan(
        forge.index.forges.map((f) => f.name).filter((n) => MELEE_WIDE_FORGES.test(n)),
        fn,
      ),
    explain: (uid) => explainUid(forge, uid),
    readErrors: () => ({ ...errors }),
    rig: () => heroPoseRig(forge),
    gameBuild: opts.gameBuild,
  };
}

/**
 * Unit 123: forges to walk again before a library build: the data forge, when the melee machine's known uid is
 * not indexed and the forge's last walk left TOCs out. With the same Oodle DLL such gaps are kept for good
 * (`retrySkipped`), so a transient read error during indexing would otherwise fail every build.
 */
export function animRewalkForges(index: ForgeIndex): string[] {
  if (index.has(MELEE_STATE_MACHINE)) return [];
  const fi = index.forgeIndexOf(DATA_FORGE);
  return fi >= 0 && index.forges[fi].skipped ? [index.forges[fi].name] : [];
}

/** Unit 123: where `uid` is and what reading it gives, per location (for error messages). */
export function explainUid(forge: Forge, uid: bigint): string {
  const locs = forge.index.locations(uid);
  if (!locs.length) return 'not in the forge index';
  const out: string[] = [];
  for (const l of locs) {
    try {
      const s = forge.reader.readAsset(l.asset).subs.find((x) => x.uid === uid);
      out.push(s ? `kind ${hex(s.kind)} in ${l.forgeName}` : `not in its asset in ${l.forgeName}`);
    } catch (e) {
      out.push(`read failed in ${l.forgeName}: ${errText(e)}`);
    }
  }
  return out.join(', ');
}

/** Melee state names that must be present for a partial match (blocks start at `Knife_Start`). */
const MELEE_REQUIRED = 'Knife_Start';
/** Fewest of `MELEE_NAMES` a state machine must hold to be used when no machine holds them all. */
export const MELEE_MIN_NAMES = 3;

export interface MeleeMachineSearch {
  found?: { uid: bigint; payload: Uint8Array };
  /** The machine holds only some of `MELEE_NAMES` (`names` of them). */
  partial?: boolean;
  names?: number;
  /** One line per step that came back empty (known uid, data forge scan, wider scan). */
  why: string[];
}

/** Melee state names a payload holds (0 without `Knife_Start`). */
function meleeNameCount(p: Uint8Array): number {
  const text = Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString('latin1');
  if (!text.includes(MELEE_REQUIRED)) return 0;
  return MELEE_NAMES.filter((n) => text.includes(n)).length;
}

function describeScan(label: string, r: StateMachineScan | undefined | void, seen: number): string {
  if (!r) return `${label}: ${seen} state machines, none with the melee states`;
  if (r.notIndexed.length === r.forges.length)
    return `${label}: ${r.forges.length ? `${r.forges.join(', ')} not in the forge index` : 'no forge to scan'}`;
  let s = `${label}: ${r.machines} state machines in ${r.assets} assets of ${r.forges.length - r.notIndexed.length} forge(s), none with the melee states`;
  if (r.notIndexed.length) s += `; not in the index: ${r.notIndexed.join(', ')}`;
  if (r.failed) s += `; ${r.failed} assets failed to read (${r.firstError})`;
  if (r.skippedTocs)
    s += `; the index walk skipped ${r.skippedTocs} TOCs (${r.skipError ?? 'no error recorded'})`;
  return s;
}

/**
 * The melee state machine: the known uid, else the first state machine of the data forge holding every melee
 * state name, else (unit 123) of the other core forges when the data forge read cleanly, else the machine
 * holding the most of them (`Knife_Start` and at least MELEE_MIN_NAMES). `why` says what each step found.
 */
export function searchMeleeMachine(src: AnimBuildSource): MeleeMachineSearch {
  const why: string[] = [];
  const all = MELEE_NAMES.length;
  let best: { uid: bigint; payload: Uint8Array; n: number } | undefined;
  const known = src.read(MELEE_STATE_MACHINE);
  const k = hex(MELEE_STATE_MACHINE);
  if (known?.kind === KIND_STATE_MACHINE) {
    const n = meleeNameCount(known.payload);
    if (n === all) return { found: { uid: MELEE_STATE_MACHINE, payload: known.payload }, why };
    why.push(`known uid ${k}: ${n} of ${all} melee state names`);
    if (n >= MELEE_MIN_NAMES) best = { uid: MELEE_STATE_MACHINE, payload: known.payload, n };
  } else if (known) why.push(`known uid ${k}: kind ${hex(known.kind)}, not a state machine`);
  else why.push(`known uid ${k}: ${src.explain?.(MELEE_STATE_MACHINE) ?? 'not found'}`);

  let found: { uid: bigint; payload: Uint8Array } | undefined;
  const visit = (uid: bigint, payload: Uint8Array) => {
    if (found) return;
    const n = meleeNameCount(payload);
    if (n === all) found = { uid, payload: payload.slice() };
    else if (n >= MELEE_MIN_NAMES && (!best || n > best.n)) best = { uid, payload: payload.slice(), n };
  };
  let seen = 0;
  const counted = (uid: bigint, payload: Uint8Array) => {
    seen++;
    visit(uid, payload);
  };
  if (src.stateMachines) {
    const r = src.stateMachines(counted);
    if (found) return { found, why };
    why.push(describeScan(DATA_FORGE, r, seen));
    // a forge that fails to read fails the same way elsewhere: the wide scan would only cost time
    if (src.moreStateMachines && !(r && (r.failed || r.notIndexed.length))) {
      seen = 0;
      const w = src.moreStateMachines(counted);
      if (found) return { found, why };
      why.push(describeScan('on-demand forges', w, seen));
    }
  }
  if (best) return { found: { uid: best.uid, payload: best.payload }, partial: true, names: best.n, why };
  return { why };
}

/** The melee state machine (see `searchMeleeMachine`), or undefined. */
export function findMeleeMachine(src: AnimBuildSource): { uid: bigint; payload: Uint8Array } | undefined {
  return searchMeleeMachine(src).found;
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

/**
 * Build the library (manifest + packed clip bytes) from the install. A missing section (unit 123: the melee
 * machine too) leaves its list empty and says why in `warnings`.
 */
export function buildAnimLibrary(src: AnimBuildSource, opts: AnimBuildOptions = {}): AnimLibraryBuild {
  opts.progress?.('graph', 0, 1);
  const warnings: string[] = [];
  const search = searchMeleeMachine(src);
  const sm = search.found;
  if (!sm) warnings.push(`melee: state machine not found (${search.why.join('; ')})`);
  else if (search.partial)
    warnings.push(
      `melee: machine ${hex(sm.uid)} holds ${search.names} of ${MELEE_NAMES.length} melee state names (${search.why.join('; ')})`,
    );
  const isClip = (uid: bigint) => src.kindOf(uid) === KIND_ANIM_CLIP;
  const refs = sm ? namedClipRefs(sm.payload, isClip) : [];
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
  /** Unit 123: why a clip did not make it into the library. */
  const clipWhy = (uid: bigint): string => {
    const r = src.read(uid);
    const what = !r
      ? (src.explain?.(uid) ?? 'not found')
      : r.kind !== KIND_ANIM_CLIP
        ? `kind ${hex(r.kind)}, not a clip`
        : `${r.payload.length} B in an unknown clip layout`;
    return `clip ${hex(uid)}: ${what}`;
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
  if (sm && !melee.length)
    warnings.push(
      `melee: no clip (${refs.length} clip refs, ${sel.blocks} blocks${refs[0] ? `; ${clipWhy(refs[0].clip)}` : ''})`,
    );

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
  if (locomotion.length < LOCO_TABLE.length) {
    const miss = LOCO_TABLE.find((e) => !index.has(e.uid));
    warnings.push(
      `locomotion: ${locomotion.length} of ${LOCO_TABLE.length} clips${miss ? ` (${clipWhy(miss.uid)})` : ''}`,
    );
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
  if (!dm) warnings.push(`deaths: death machine not found (known uid ${hex(DEATH_MACHINE)})`);
  else if (!deaths.length) warnings.push('deaths: no clip');

  // unit 54: first person (skeleton, generic FP clips, FP melee)
  const fp = buildFpSection(src, add, isClip);
  if (!fp)
    warnings.push(
      `fp: skeleton ${hex(FP_SKELETON)} not found (${src.explain?.(FP_SKELETON) ?? 'no record'})`,
    );
  else if (!Object.keys(fp.clips).length) warnings.push('fp: no generic clip');

  // unit 127: rappel navigation clips (after every other clip, so the earlier clips keep their indices)
  const rappel = buildRappelSection(src, add, isClip);
  if (rappel.count < RAPPEL_TABLE.length) {
    const miss = RAPPEL_TABLE.find((e) => !index.has(e.uid));
    warnings.push(
      `rappel: ${rappel.count} of ${RAPPEL_TABLE.length} clips${miss ? ` (${clipWhy(miss.uid)})` : ''}`,
    );
  }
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
      meleeMachine: sm ? Number(sm.uid & 0xffffffffffffn) : 0,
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
  if (rappel.count) {
    library.rappel = rappel.lib;
    library.stats = { ...library.stats, rappel: rappel.count, rappelInMachine: rappel.inMachine };
  }
  if (refHips !== undefined) library.reference = { hips: round3(refHips) };
  // unit 123: reads that threw, and the sections that came out empty (absent when everything built)
  const errs = src.readErrors?.();
  if (errs?.count) {
    library.stats = { ...library.stats, readErrors: errs.count };
    warnings.push(`reads: ${errs.count} assets failed to read (first: ${errs.first})`);
  }
  if (warnings.length) library.warnings = warnings;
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

/** Unit 127: the rappel clips by stance and role, and how many of them the rappel machine references. */
function buildRappelSection(
  src: AnimBuildSource,
  add: (uid: bigint, name: string) => number | undefined,
  isClip: (uid: bigint) => boolean,
): { lib: AnimRappelLibrary; count: number; inMachine: number } {
  const lib: AnimRappelLibrary = { seated: {}, aussie: {} };
  const rm = src.read(RAPPEL_MACHINE);
  const refs = new Set<bigint>();
  if (rm?.kind === KIND_STATE_MACHINE) for (const r of namedClipRefs(rm.payload, isClip)) refs.add(r.clip);
  let count = 0;
  let inMachine = 0;
  for (const e of RAPPEL_TABLE) {
    if (!isClip(e.uid)) continue;
    const ci = add(e.uid, `rappel_${e.stance}_${e.role}`);
    if (ci === undefined) continue;
    lib[e.stance][e.role] = ci;
    count++;
    if (refs.has(e.uid)) inMachine++;
  }
  return { lib, count, inMachine };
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
