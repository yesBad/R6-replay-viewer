/**
 * Loading stage model (unit 32): pure function from the load signals (data/loading.ts), the round and the
 * engine's readiness to the stages the loading screen shows and the weighted overall progress.
 *
 * Stages, in order:
 *   round       library:getRound — cache lookup / parse worker steps / transfer           (gate)
 *   build       assets:ensureMapScene — cached, or a forge index + map scene build job    (gate)
 *   map         engine map system — textures, merge, shader compile; or the ghost map     (gate)
 *   characters  operator models — extraction job, then every GLB file and the animation library
 *               (characters/readiness.ts; readiness `characters`); failed-soft with a reason   (gate)
 *   equipment   unit 93: the round's gadget, held-item and weapon-part models, muzzles, fx / decal
 *               libraries, then their shader programs (characters/equipment.ts; items / groups counted) (gate)
 *   scene       first frames after everything else: waits until the renderer draws smoothly (shader
 *               programs of new materials link synchronously on first use, e.g. 3 s for the minimap's
 *               variants of a fresh map), so the screen never fades into a frozen frame              (gate)
 *   sound       sound map (readiness `audio`, `sound` job)                                 (background)
 *               — except the warm window (unit 95): decoding the cues of the first seconds at the start
 *               time gates the reveal (small weight, capped by the audio system); a bank build never does
 *
 * Every number shown comes from code doing the work (job / loader / worker progress); stages without a
 * measurable fraction are indeterminate. Weights are fixed per stage kind; a stage that turns out to be a
 * cache hit drops to a small weight at the moment it completes, which only moves the bar forward.
 * A step that reports no counts (a single-step phase, or silent work after a phase) sets `ceiling`, where
 * the stage will be when the step ends; the session moves the bar toward it while the step runs (unit 96).
 */
import type { JobKind, MapSceneBuildPhase } from '@r6/shared';
import type { JobSignal, MapLoadSignal, MapSceneSignal, RoundDelivery, RoundSignal } from '../../data';
import type { AudioWarmSignal } from '../audio/warm';
import type { CharacterLoadSignal } from '../characters/readiness';
import type { EquipmentSignal } from '../equipment/progress';

export type StageId = 'round' | 'build' | 'map' | 'characters' | 'equipment' | 'scene' | 'sound';
export type StageState = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface Stage {
  id: StageId;
  label: string;
  state: StageState;
  /** 0..1 within the stage; undefined = indeterminate (running) or not started. */
  progress?: number;
  /**
   * Progress at the end of the step running now, when that step reports nothing until it ends (a single-step
   * phase like the build's `placements`, or the silent work after `pack`). The session eases the bar toward
   * it while the step runs, never reaching it (unit 96). Undefined = no such step.
   */
  ceiling?: number;
  /** Current phase in words ("Decoding pawns", "Textures 120 / 860"). */
  detail?: string;
  /** Result note once finished ("From cache", "Built in 23 s", ghost map reason). */
  note?: string;
  error?: string;
  /** Weight in the overall bar (0 for background stages). */
  weight: number;
  /** Must finish before the round is shown. */
  gate: boolean;
  background?: boolean;
  /**
   * Unit 145: the stage's own extraction job waits in the main process's queue (behind the map scene build or
   * another job): its progress can't move, so its time left comes from its expected duration, not a rate.
   */
  queued?: boolean;
  /**
   * Unit 145: share of the stage's extraction still to do (1 queued, 1 − done / total running) while its job is
   * active and its progress does not count it (the equipment stage).
   */
  extractLeft?: number;
}

export interface StageInput {
  /** The round request finished: the round is in the renderer. */
  roundLoaded: boolean;
  roundError?: string;
  roundSignal?: RoundSignal;
  /** World id of the round (header), or of its match before the round arrived. */
  worldId?: string;
  /** Hero ids of the round's operators (characters stage). */
  heroes: string[];
  /** A 3D engine exists (WebGL available). */
  engine: boolean;
  /** The engine runs this round (playback.load happened; its systems saw the `round` event). */
  attached: boolean;
  mapScene?: MapSceneSignal;
  map?: MapLoadSignal | null;
  jobs: Record<string, JobSignal>;
  /** Readiness flags (window.__r6test) — only meaningful once attached. */
  charactersReady: boolean;
  /** Unit 92: the characters system's report for this round (files, animation library, failures). */
  charactersLoad?: CharacterLoadSignal;
  audioReady: boolean;
  /**
   * Unit 93: the equipment prefetch of the attached round (equipment/progress.ts). `null`: tracked, not
   * started for this round yet; `undefined`: not tracked here (the stage is skipped).
   */
  equipment?: EquipmentSignal | null;
  /** The audio system's warm window for this round (unit 95); undefined = not attached / another round. */
  audioWarm?: AudioWarmSignal;
  /** Session start (performance.now()); jobs older than this are history, not this load. */
  since: number;
  /**
   * Frame pacing once every other gate is done (session.ts): `waiting` for smooth frames, `settled`, or
   * `timeout` (gave up after SETTLE_CAP_MS). Undefined = not measured (treated as settled).
   * Unit 94: `detail` / `progress` while waiting (lighting, programs and warm-ups left), `note` once finished
   * (the lighting fell back to the default sun and sky).
   */
  settle?: {
    state: 'waiting' | 'settled' | 'timeout';
    ms?: number;
    detail?: string;
    progress?: number;
    note?: string;
  };
  /**
   * Stages that already finished in this session (done / failed), used as they are: a finished stage never
   * goes back, e.g. when the engine reloads the map for a test scene or a quality change meanwhile.
   */
  latched?: Partial<Record<StageId, Stage>>;
  /**
   * The stages as last shown (session). A build phase without a share holds the stage at its last progress
   * instead of dropping back (a phase added to the forge builder before it got a share here).
   */
  previous?: Partial<Record<StageId, Stage>>;
}

export interface StageResult {
  stages: Stage[];
  /** Weighted overall progress (0..1), before the monotonic clamp of the session. */
  overall: number;
  /** All gate stages finished (done / skipped / failed-soft) and the round is loaded. */
  ready: boolean;
  /** Blocking failure: the round could not be loaded. */
  fatal?: { stage: StageId; message: string };
  /** A gate stage failed but the round can be watched anyway (ghost map). */
  degraded?: { stage: StageId; message: string };
  /** Hint line: what is happening right now. */
  phaseText: string;
}

export const STAGE_LABEL: Record<StageId, string> = {
  round: 'Replay data',
  build: 'Map scene',
  map: 'Map',
  characters: 'Operators',
  equipment: 'Equipment',
  scene: 'Renderer',
  sound: 'Sound',
};

/** Weights: a full parse vs a cold map build vs loading the scene on the GPU vs operator models. */
export const WEIGHTS = {
  round: 6,
  build: 45,
  buildCached: 3,
  map: 40,
  characters: 6,
  charactersExtract: 20,
  equipment: 4,
  equipmentExtract: 15,
  scene: 2,
} as const;

/**
 * A phase of a stage, the share of the stage's time it takes, and the share of silent work after it (time
 * between the phase's last report and the next phase's first, e.g. writing files).
 */
export type PhaseShare = readonly [phase: string, share: number, tail?: number];

/**
 * Map scene build phases (`MAP_SCENE_BUILD_PHASES`, reported by the forge map scene build as
 * `progress(phase, done, total)`) and their shares of the build. From the per-phase timings of 7 cold
 * builds (27-56 s; docs/units/96-loading-eta.md): `placements`, `lighting` and `emissive-bake` report one
 * step, and `pack` is followed by breakables and file writes, which report nothing (its tail).
 * stages.test.ts checks that every phase of MAP_SCENE_BUILD_PHASES has a share here.
 */
export const BUILD_PHASES: readonly (readonly [phase: MapSceneBuildPhase, share: number, tail?: number])[] = [
  ['placements', 0.15],
  ['meshes', 0.08],
  ['materials', 0.02],
  ['textures', 0.44],
  ['pack', 0.12, 0.01],
  ['lighting', 0.09],
  ['emissive-bake', 0.08],
  ['validate', 0.01],
];

/**
 * Renderer map load phases (engine/mapLoader `onProgress` + the map system's `compile`) and their share.
 * Textures stream from the start (fetch + decode + upload, concurrent with buffers / meshes), then the
 * merge of static geometry, then shader compilation. Calibrated on Outback (docs/units/32-loading.md).
 */
export const MAP_PHASES: readonly PhaseShare[] = [
  ['textures', 0.83],
  ['merge', 0.13],
  ['compile', 0.04],
];

const ACTIVE = new Set(['queued', 'running']);

/** Share of the operators stage taken by the extraction job when there is one (the GLB loads take the rest). */
export const CHARACTERS_EXTRACT_SHARE = 0.6;

/** Fraction of the stage at `done / total` of `phase`; undefined for a phase without a share. */
export function phaseFraction(
  phases: readonly PhaseShare[],
  phase: string,
  done: number,
  total: number,
): number | undefined {
  return phaseSpan(phases, phase, done, total)?.progress;
}

/**
 * Fraction of the stage at `done / total` of `phase`, and its `ceiling`: where the stage will be when the
 * step running now reports again (the phase's end for a single-step phase, the end of its silent tail once
 * the phase is complete, the next count otherwise). Undefined for a phase without a share.
 */
export function phaseSpan(
  phases: readonly PhaseShare[],
  phase: string,
  done: number,
  total: number,
): { progress: number; ceiling?: number } | undefined {
  let acc = 0;
  for (const [p, share, tail = 0] of phases) {
    if (p === phase) {
      const f = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
      const progress = acc + share * f;
      const ceiling =
        f >= 1
          ? acc + share + tail
          : total <= 1
            ? acc + share
            : acc + share * Math.min(1, (Math.max(0, done) + 1) / total);
      return ceiling > progress + 1e-9 ? { progress, ceiling } : { progress };
    }
    acc += share + tail;
  }
  return undefined;
}

const DECODER_LABEL: Record<string, string> = {
  possession: 'possession',
  pawns: 'player movement',
  matchEvents: 'match events',
  weapons: 'weapons',
  devices: 'gadgets',
  health: 'health',
  loadouts: 'loadouts',
  misc: 'map objects',
};

function mb(bytes: number | undefined): string {
  return bytes ? ` (${(bytes / 1048576).toFixed(1)} MB)` : '';
}

/**
 * The request that delivered the round in this session: the first one that finished in it, else the current
 * one. Main's own prefetch of the launch round can request it again after the player's request finished; that
 * later request must not hide where the round came from. Undefined = no request in this session: the
 * renderer's request cache had the round.
 */
export function deliveredBy(sig: RoundSignal | undefined, since: number): RoundDelivery | undefined {
  if (!sig) return undefined;
  const first = sig.earlier?.find((e) => e.at >= since);
  if (first) return first;
  return sig.at >= since ? sig : undefined;
}

/**
 * Where the round came from. No request in this session (no signal, or only an earlier request's) means the
 * renderer had the round already: its request cache answered without asking the main process.
 */
export function roundNote(sig: RoundSignal | undefined, since: number): string {
  const d = deliveredBy(sig, since);
  if (!d) return 'From memory cache';
  switch (d.source) {
    case 'memory':
      return 'Already in memory';
    case 'disk':
      return 'From round cache';
    case 'parse':
      return `Parsed${mb(d.bytes)}`;
    case 'mock':
      return 'Mock round';
    default:
      return 'Received from the library';
  }
}

function roundStage(i: StageInput): Stage {
  const s: Stage = {
    id: 'round',
    label: STAGE_LABEL.round,
    state: 'running',
    weight: WEIGHTS.round,
    gate: true,
  };
  const sig = i.roundSignal;
  if (i.roundError) return { ...s, state: 'failed', error: i.roundError, progress: sig?.progress };
  if (i.roundLoaded) return { ...s, state: 'done', progress: 1, note: roundNote(sig, i.since) };
  if (!sig) return { ...s, progress: 0, detail: 'Opening replay' };
  const detail =
    sig.phase === 'queued'
      ? 'Opening replay'
      : sig.phase === 'cache'
        ? sig.source === 'disk'
          ? 'Reading round cache'
          : 'Checking round cache'
        : sig.phase === 'read'
          ? `Reading replay${mb(sig.bytes)}`
          : sig.phase === 'container'
            ? 'Decompressing frames'
            : sig.phase === 'decode'
              ? `Decoding ${DECODER_LABEL[sig.step ?? ''] ?? sig.step ?? 'channels'}`
              : sig.phase === 'assemble'
                ? 'Assembling round'
                : sig.phase === 'transfer'
                  ? 'Receiving round data'
                  : sig.phase === 'error'
                    ? (sig.message ?? 'Failed')
                    : 'Opening replay';
  return { ...s, progress: sig.progress, detail };
}

/** Jobs of `kind` seen during this session (optionally for `key`). */
function jobsOf(i: StageInput, kind: JobKind, match?: (key: string | undefined) => boolean): JobSignal[] {
  return Object.values(i.jobs).filter((j) => j.kind === kind && j.at >= i.since && (!match || match(j.key)));
}

const JOB_LABEL: Record<JobKind, string> = {
  index: 'game file index',
  ui: 'menu art',
  mapScene: 'another map',
  characters: 'operator models',
  sound: 'sound bank',
  gadgets: 'gadget models',
  attachments: 'weapon attachments',
};

/** " (mapart 3 / 27)" / " (40%)": what the job ahead in the queue is doing. */
function queueCounts(j: JobSignal): string {
  const named = j.phase && j.phase !== j.kind && j.phase !== 'running';
  if (named && j.total > 1) return ` (${j.phase} ${j.done} / ${j.total})`;
  if (j.total > 0) return ` (${Math.round((100 * j.done) / j.total)}%)`;
  return named ? ` (${j.phase})` : '';
}

function buildStage(i: StageInput): Stage {
  const s: Stage = {
    id: 'build',
    label: STAGE_LABEL.build,
    state: 'pending',
    weight: WEIGHTS.build,
    gate: true,
  };
  if (!i.engine) return { ...s, state: 'skipped', weight: 0, note: '3D view unavailable' };
  if (!i.attached) return s;
  if (!i.worldId)
    return { ...s, state: 'skipped', weight: WEIGHTS.buildCached, note: 'No map id in this replay' };
  const own = jobsOf(i, 'mapScene', (k) => k === i.worldId);
  const index = jobsOf(i, 'index');
  const built = own.find((j) => j.state !== 'cancelled' && j.phase !== 'cached');
  const ms = i.mapScene;
  const ensureOld = !ms || ms.startedAt < i.since;
  const mapHere = i.map && i.map.worldId === i.worldId;
  if (ensureOld) {
    // the engine kept this world's map (same-map round switch): nothing to ensure
    if (mapHere && i.map?.state !== 'loading')
      return { ...s, state: 'done', progress: 1, weight: WEIGHTS.buildCached, note: 'Already loaded' };
    if (mapHere && i.map?.phase !== 'ensure')
      return { ...s, state: 'done', progress: 1, weight: WEIGHTS.buildCached, note: 'Already built' };
    // an ensure from an earlier session says nothing about this load: wait for the map system's own
    // (it resets the record's start), so a finished stage is never premature (finished stages latch)
    return { ...s, state: 'running', detail: 'Checking map cache' };
  }
  if (ms && (ms.state === 'manifest' || ms.state === 'ready')) {
    const secs = built ? Math.round((built.at - built.startedAt) / 1000) : 0;
    return built
      ? { ...s, state: 'done', progress: 1, note: secs >= 1 ? `Built in ${secs} s` : 'Built' }
      : { ...s, state: 'done', progress: 1, weight: WEIGHTS.buildCached, note: 'From asset cache' };
  }
  if (ms?.state === 'unavailable') {
    const failed = own.find((j) => j.state === 'error') ?? index.find((j) => j.state === 'error');
    if (failed)
      return {
        ...s,
        state: 'failed',
        progress: 1,
        error: `Map build failed: ${failed.message ?? 'unknown error'}`,
        weight: built ? WEIGHTS.build : WEIGHTS.buildCached,
      };
    return {
      ...s,
      state: 'skipped',
      progress: 1,
      weight: WEIGHTS.buildCached,
      note: 'Map scene not available',
    };
  }
  if (ms?.state === 'error')
    return { ...s, state: 'failed', progress: 1, error: ms.error ?? 'Map scene failed' };
  // ensuring: a build may be queued or running behind the forge index
  const idx = index.find((j) => ACTIVE.has(j.state));
  const job = own.find((j) => ACTIVE.has(j.state)) ?? built;
  const usedIndex = index.length > 0;
  const idxShare = usedIndex ? 0.3 : 0;
  if (idx && idx.state === 'running') {
    const f = idx.total > 0 ? idx.done / idx.total : 0;
    return {
      ...s,
      state: 'running',
      progress: idxShare * f,
      detail: `Indexing game files ${idx.done} / ${idx.total || '?'}`,
    };
  }
  if (job && job.state === 'running') {
    const span =
      job.phase === 'cached' || job.phase === 'done'
        ? { progress: 1 }
        : phaseSpan(BUILD_PHASES, job.phase, job.done, job.total);
    const counts = job.total > 1 ? ` ${job.done} / ${job.total}` : '';
    const detail =
      job.phase === 'cached'
        ? 'Map scene cached'
        : job.phase === 'index'
          ? // unit 108: the worker walks the map's package forge (or every forge) again before building
            `Updating the game file index${counts}`
          : `Building map scene: ${job.phase}${counts}`;
    const scale = (f: number) => idxShare + (1 - idxShare) * f;
    if (!span) {
      // a phase without a share: hold where the stage was
      const prev = i.previous?.build;
      const held = prev?.state === 'running' && prev.progress !== undefined ? prev.progress : idxShare;
      return { ...s, state: 'running', progress: held, detail };
    }
    return {
      ...s,
      state: 'running',
      progress: scale(span.progress),
      ...(span.ceiling !== undefined ? { ceiling: scale(span.ceiling) } : {}),
      detail,
    };
  }
  if (job && job.state === 'queued') {
    // the job running now (the most recently updated one; the runner works through its queue in order)
    const other = Object.values(i.jobs)
      .filter((j) => j.state === 'running' && j.jobId !== job.jobId)
      .sort((a, b) => b.at - a.at)[0];
    return {
      ...s,
      state: 'running',
      // after the forge index its share is done; while the index itself waits, nothing is
      progress: idx ? 0 : idxShare,
      detail: other ? `Queued behind ${JOB_LABEL[other.kind]}${queueCounts(other)}` : 'Queued',
    };
  }
  return { ...s, state: 'running', detail: 'Checking map cache' };
}

function mapStage(i: StageInput, build: Stage): Stage {
  const s: Stage = { id: 'map', label: STAGE_LABEL.map, state: 'pending', weight: WEIGHTS.map, gate: true };
  if (!i.engine) return { ...s, state: 'skipped', weight: 0, note: '3D view unavailable' };
  const m = i.map;
  if (!i.attached || !m || m.worldId !== i.worldId) return s;
  if (m.state === 'done')
    return {
      ...s,
      state: 'done',
      progress: 1,
      note: build.note === 'Already loaded' ? 'Already loaded' : undefined,
    };
  if (m.state === 'ghost' || m.state === 'error') {
    const why =
      m.state === 'error'
        ? `Map failed to load: ${m.error ?? 'unknown error'}`
        : !i.worldId
          ? 'No map id in this replay'
          : build.error
            ? build.error
            : build.state === 'skipped'
              ? 'Map scene not available (game files not extracted)'
              : 'The map scene is empty';
    return m.state === 'error'
      ? { ...s, state: 'failed', progress: 1, error: why }
      : { ...s, state: 'done', progress: 1, note: `Ghost map — ${why}` };
  }
  // loading: the ensure step belongs to the build stage
  if (m.phase === 'ensure')
    return build.state === 'done' ? { ...s, state: 'running', progress: 0, detail: 'Fetching map scene' } : s;
  const span = phaseSpan(MAP_PHASES, m.phase, m.done, m.total);
  const detail =
    m.detail ??
    (m.phase === 'textures'
      ? `Textures ${m.done} / ${m.total}`
      : m.phase === 'merge'
        ? `Building geometry ${m.done} / ${m.total}`
        : m.phase === 'compile'
          ? 'Compiling shaders'
          : m.phase);
  return {
    ...s,
    state: 'running',
    progress: span?.progress ?? 0,
    ...(span?.ceiling !== undefined ? { ceiling: span.ceiling } : {}),
    detail,
  };
}

function charactersStage(i: StageInput): Stage {
  const s: Stage = {
    id: 'characters',
    label: STAGE_LABEL.characters,
    state: 'pending',
    weight: WEIGHTS.characters,
    gate: true,
  };
  if (!i.engine) return { ...s, state: 'skipped', weight: 0, note: '3D view unavailable' };
  if (!i.attached) return s;
  const n = i.heroes.length;
  const jobs = jobsOf(i, 'characters', (k) => !!k && k.split(',').some((h) => i.heroes.includes(h)));
  const extracting = jobs.some((j) => j.phase !== 'cached');
  const weight = extracting ? WEIGHTS.charactersExtract : WEIGHTS.characters;
  const load = i.charactersLoad;
  if (i.charactersReady) {
    // unit 92: something did not load (or the safety cap ended the wait): failed-soft, with the reason
    if (load?.state === 'failed')
      return { ...s, state: 'failed', progress: 1, weight, error: load.error ?? 'Operator models failed' };
    // what an earlier round already reported missing is a note (shown once as a failure, not every round)
    return {
      ...s,
      state: 'done',
      progress: 1,
      weight,
      note: load?.note ?? (n ? `${n} operator${n === 1 ? '' : 's'}` : undefined),
    };
  }
  // the main process extracts first (its job's progress), then the files and the animation library load
  const ext = extracting ? CHARACTERS_EXTRACT_SHARE : 0;
  if (load && load.phase !== 'ensure')
    return {
      ...s,
      state: 'running',
      weight,
      progress: ext + (1 - ext) * load.progress,
      detail:
        load.phase === 'models'
          ? `Loading operator models${load.files.total ? ` ${load.files.done} / ${load.files.total}` : ''}`
          : load.phase === 'anims'
            ? 'Loading animation library'
            : 'Operators ready',
    };
  const job = jobs.find((j) => ACTIVE.has(j.state));
  if (job && job.state === 'running' && job.total > 0)
    return {
      ...s,
      state: 'running',
      weight,
      progress: (load ? ext : 0.8) * (job.done / job.total),
      detail: `Extracting operator models ${job.done} / ${job.total}`,
    };
  if (job)
    return { ...s, state: 'running', weight, progress: 0, detail: 'Operator models queued', queued: true };
  if (load) return { ...s, state: 'running', weight, progress: ext, detail: 'Checking operator models' };
  // no report from the characters system: indeterminate
  return {
    ...s,
    state: 'running',
    weight,
    progress: extracting ? 0.8 : undefined,
    detail: `Loading ${n || ''} operator models`.replace('  ', ' '),
  };
}

/**
 * Unit 93: the round's equipment (characters/equipment.ts): its items settled / total, then its shader
 * groups compiled / planned. Extraction jobs (`gadgets`, `attachments`) show their own counts. A failed
 * extraction job ends the stage failed-soft (like a failed map build: the round is watched with proxies);
 * models that simply do not exist are a note. The prefetch never holds the screen past its caps.
 */
function equipmentStage(i: StageInput): Stage {
  const s: Stage = {
    id: 'equipment',
    label: STAGE_LABEL.equipment,
    state: 'pending',
    weight: WEIGHTS.equipment,
    gate: true,
  };
  if (!i.engine) return { ...s, state: 'skipped', weight: 0, note: '3D view unavailable' };
  if (i.equipment === undefined) return { ...s, state: 'skipped', weight: 0 };
  if (!i.attached) return s;
  const jobs = [...jobsOf(i, 'gadgets'), ...jobsOf(i, 'attachments')];
  const extracting = jobs.some((j) => j.phase !== 'cached');
  const weight = extracting ? WEIGHTS.equipmentExtract : WEIGHTS.equipment;
  const e = i.equipment;
  if (!e) return { ...s, state: 'running', weight, progress: 0, detail: 'Preparing equipment' };
  if (e.complete) {
    // only a failed extraction of this round's own models (the prefetch matches the jobs' uids)
    if (e.error)
      return { ...s, state: 'failed', weight, progress: 1, error: `Equipment build failed: ${e.error}` };
    const n = e.total;
    const note = e.timedOut
      ? `Continuing, ${e.timedOut} still loading`
      : n === 0
        ? 'Nothing to load'
        : `${n} item${n === 1 ? '' : 's'}${e.missing ? `, ${e.missing} without a model` : ''}`;
    return { ...s, state: 'done', weight, progress: 1, note };
  }
  const units = e.total + e.warmTotal;
  const progress = Math.min(0.99, e.progress ?? (units > 0 ? (e.done + e.warmDone) / units : 0));
  const job = jobs.find((j) => ACTIVE.has(j.state));
  const what = (j: JobSignal) => (j.kind === 'gadgets' ? 'gadget models' : 'weapon attachments');
  const detail =
    job?.state === 'running' && job.total > 0
      ? `Extracting ${what(job)} ${job.done} / ${job.total}`
      : job
        ? `${what(job).replace(/^./, (c) => c.toUpperCase())} queued`
        : (e.detail ?? 'Loading equipment');
  const extractLeft =
    job?.state === 'queued'
      ? 1
      : job?.state === 'running' && job.total > 0
        ? 1 - job.done / job.total
        : undefined;
  return {
    ...s,
    state: 'running',
    weight,
    progress,
    detail,
    ...(job?.state === 'queued' ? { queued: true } : {}),
    ...(extractLeft !== undefined ? { extractLeft } : {}),
  };
}
/** Weight of the sound stage while it gates the reveal (warm window, unit 95). */
const SOUND_WARM_WEIGHT = 1;

function soundStage(i: StageInput): Stage {
  const s: Stage = {
    id: 'sound',
    label: STAGE_LABEL.sound,
    state: 'pending',
    weight: 0,
    gate: false,
    background: true,
  };
  if (!i.engine) return { ...s, state: 'skipped', note: '3D view unavailable' };
  if (!i.attached) return s;
  const job = Object.values(i.jobs).find((j) => j.kind === 'sound' && ACTIVE.has(j.state));
  // the warm window (unit 95): the cues of the first seconds decode before the reveal
  const w = i.audioWarm;
  const gate = { gate: true, background: false, weight: SOUND_WARM_WEIGHT };
  if (w?.gate && w.state === 'warming')
    return {
      ...s,
      ...gate,
      state: 'running',
      progress: w.total > 0 ? w.done / w.total : undefined,
      detail: w.total > 0 ? `Decoding sounds ${w.done} / ${w.total}` : 'Decoding sounds',
    };
  if (w?.gate && w.state === 'done') {
    const secs = w.ms !== undefined && w.ms >= 1000 ? ` in ${(w.ms / 1000).toFixed(1)} s` : '';
    // done < total: some media failed to load (they play as unavailable, nothing to wait for)
    const miss = w.total - w.done;
    const note =
      w.note ??
      (w.total > 0 ? `${w.done} sounds ready${secs}${miss > 0 ? ` (${miss} unavailable)` : ''}` : undefined);
    return { ...s, ...gate, state: 'done', progress: 1, note };
  }
  if (i.audioReady) return { ...s, state: 'done', progress: 1, note: w?.note };
  if (job?.state === 'running')
    return {
      ...s,
      state: 'running',
      progress: job.total > 0 ? job.done / job.total : undefined,
      detail: `Extracting sound bank${job.total > 1 ? ` ${job.done} / ${job.total}` : ''}`,
    };
  // the sound map JSON itself (no bank build): a short wait the audio system caps
  if (!job && w?.gate && w.state === 'map')
    return { ...s, ...gate, state: 'running', detail: 'Loading sound map' };
  return { ...s, state: 'running', detail: job ? 'Sound bank queued' : 'Loading sound map' };
}

const TERMINAL: ReadonlySet<StageState> = new Set(['done', 'failed', 'skipped']);

/** The last gate: smooth frames once everything else is in place (see the header). */
function sceneStage(i: StageInput, before: Stage[]): Stage {
  const s: Stage = {
    id: 'scene',
    label: STAGE_LABEL.scene,
    state: 'pending',
    weight: WEIGHTS.scene,
    gate: true,
  };
  if (!i.engine) return { ...s, state: 'skipped', weight: 0, note: '3D view unavailable' };
  const othersDone = before.every((st) => !st.gate || TERMINAL.has(st.state));
  if (!othersDone || !i.attached || before.some((st) => st.id === 'round' && st.state === 'failed')) return s;
  const st = i.settle;
  if (st?.state === 'waiting')
    return { ...s, state: 'running', detail: st.detail ?? 'Compiling shaders', progress: st.progress };
  const secs = st?.ms !== undefined && st.ms >= 1000 ? ` after ${(st.ms / 1000).toFixed(1)} s` : '';
  const pacing =
    st?.state === 'timeout' ? `Still busy${secs}, continuing` : secs ? `Smooth${secs}` : undefined;
  const note = [st?.note, pacing].filter(Boolean).join(' · ') || undefined;
  return { ...s, state: 'done', progress: 1, note };
}

/** Weighted progress of the stages (finished ones count as complete). */
export function overallOf(stages: readonly Pick<Stage, 'state' | 'progress' | 'weight'>[]): number {
  let num = 0;
  let den = 0;
  for (const st of stages) {
    if (!st.weight) continue;
    den += st.weight;
    const p = TERMINAL.has(st.state) ? 1 : (st.progress ?? 0);
    num += st.weight * p;
  }
  return den > 0 ? num / den : 0;
}

export function computeStages(i: StageInput): StageResult {
  const pick = (id: StageId, make: () => Stage): Stage => i.latched?.[id] ?? make();
  const round = pick('round', () => roundStage(i));
  const build = pick('build', () => buildStage(i));
  const map = pick('map', () => mapStage(i, build));
  const characters = pick('characters', () => charactersStage(i));
  const equipment = pick('equipment', () => equipmentStage(i));
  const scene = pick('scene', () => sceneStage(i, [round, build, map, characters, equipment]));
  const sound = pick('sound', () => soundStage(i));
  const stages = [round, build, map, characters, equipment, scene, sound];
  const overall = overallOf(stages);
  const fatal =
    round.state === 'failed' ? { stage: 'round' as const, message: round.error ?? 'Failed' } : undefined;
  const failedGate = stages.find((st) => st.gate && st.state === 'failed' && st.id !== 'round');
  const degraded = failedGate ? { stage: failedGate.id, message: failedGate.error ?? 'Failed' } : undefined;
  const gatesDone = stages.every((st) => !st.gate || TERMINAL.has(st.state));
  const ready = !fatal && i.roundLoaded && (!i.engine || i.attached) && gatesDone;
  const current =
    stages.find((st) => st.gate && st.state === 'running') ?? stages.find((st) => st.state === 'running');
  const phaseText = fatal
    ? fatal.message
    : current
      ? (current.detail ?? current.label)
      : ready
        ? 'Ready'
        : 'Preparing the scene';
  return { stages, overall: ready ? 1 : Math.min(overall, 0.995), ready, fatal, degraded, phaseText };
}
