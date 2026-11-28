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
import { crc32 } from '@r6/shared';
import type {
  AnimClipInfo,
  AnimLibrary,
  AnimMeleeClip,
  AnimMeleeKind,
  AnimMeleeOutcome,
  AnimPosture,
} from '../../../shared/src/contracts/animation';
import { ANIM_CLIP_MAGIC } from '../../../shared/src/contracts/animation';
import { forEachSubOfForge, kindOf, readSub } from '../character/forgeRead';
import type { Forge } from '../core/forge';
import { type AnimClip, CLIP_TICK_RATE, type ClipTrack, clipPhases, KIND_ANIM_CLIP, parseClip } from './clip';
import { hasStateNames, KIND_STATE_MACHINE, type NamedClipRef, namedClipRefs } from './graph';

/** Bump when the library output changes for the same install (readers treat other versions as stale). */
export const ANIM_LIBRARY_VERSION = 1;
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
  gameBuild?: string;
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
  for (const [i, p] of sel.picks.entries()) {
    opts.signal?.throwIfAborted();
    let ci = index.get(p.clip);
    if (ci === undefined) {
      const c = clipOf(p.clip);
      if (!c) continue;
      const bytes = packClip(c);
      ci = clips.length;
      index.set(p.clip, ci);
      clips.push({
        uid: p.clip.toString(),
        name: p.name,
        duration: c.duration,
        offset,
        length: bytes.length,
        tracks: c.tracks.length,
        phases: clipPhases(c).map((x) => x.tick / CLIP_TICK_RATE),
      });
      parts.push(bytes);
      offset += bytes.length; // packed clips are 4-byte multiples
    }
    melee.push({ kind: p.kind, posture: p.posture, outcome: p.outcome, clip: ci });
    opts.progress?.('clips', i + 1, sel.picks.length);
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
    stats: {
      meleeMachine: Number(sm.uid & 0xffffffffffffn),
      clipRefs: refs.length,
      namedRefs: refs.filter((r) => r.name).length,
      blocks: sel.blocks,
      variantBlocks: sel.variants,
      clips: clips.length,
      bytes: bin.length,
    },
  };
  if (src.gameBuild) library.gameBuild = src.gameBuild;
  if (opts.fingerprint) library.fingerprint = opts.fingerprint;
  return { library, bin };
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
