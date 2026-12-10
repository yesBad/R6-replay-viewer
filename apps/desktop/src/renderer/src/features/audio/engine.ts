/**
 * Production WebAudio engine (unit 29). Design notes: docs/units/29-audio-engine.md.
 *
 * Graph per voice:
 *   AudioBufferSource → layer gain (layer + cue dB, PLUG edge fades, mono downmix for spatial)
 *     [→ layer lowpass] → env gain (steal / stop fades)
 *     → spatial: occlusion lowpass → distance × occlusion gain → PannerNode (HRTF | equal-power)
 *     → bus gain (settings.audio.buses) → master (settings.audio.master) → duck (scrub mute)
 *     → limiter (DynamicsCompressor) → destination
 *
 * Scheduling: `pump()` runs every rendered frame and on a 25 ms timer. Cues with t ≤ playhead +
 * LOOKAHEAD·speed are started at ctxTime(t) (TimelineClock, drift-corrected); cues more than STALE_S
 * late are dropped, never burst. Seek / pause / scrub release every voice and re-arm the cursor; loops
 * sounding at the new time restart at the right offset. The listener follows the active camera
 * (`updateSpatial()` once per frame with `ctx.listenerPose()`), in the replay frame (Z up).
 *
 * Occlusion rays go through `AudioFrame.raycast` (= `ctx.raycast`), so holes and broken walls open the
 * sound up once unit 35 makes that raycast hole-aware. A destruction cue (unit 40) marks every voice's
 * occlusion stale so the new opening is heard on the next frame (`invalidateOcclusion`).
 */
import {
  buildSoundCues,
  type CameraMode,
  type DeviceSnapshot,
  type DeviceTrack,
  type FloorInfo,
  type FloorKey,
  type ListenerPose,
  type PlugInfo,
  type PlugSlice,
  type RoundData,
  type SceneSnapshot,
  type Settings,
  type SoundBus,
  type SoundCue,
  type SoundCueKind,
  type SoundLayer,
  type SoundMap,
  type SoundRecipe,
  type U64,
  type Vec3,
} from '@r6/shared';
import type { AudioGraphStats } from '../../test/r6test';
import { recordFallback } from '../diagnostics/fallbacks';
import { snapshotSerial } from '../playback/scene';
import {
  BufferCache,
  type BufferCacheStats,
  bufferBytes,
  MediaFetchError,
  type SizedBuffer,
} from './bufferCache';
import { TimelineClock } from './clock';
import { CueTimeline, loopKeyOf } from './cueTimeline';
import {
  drivenLayer,
  droneInputs,
  hpfHz,
  type LayerShape,
  liveLayers,
  loopRtpcFlags,
  lpfHz,
  lpfValue,
  type RtpcInputs,
  shapeLayer,
  VARIATION_GAIN,
  VARIATION_PITCH,
  variation,
  viewInputs,
  viewLayers,
} from './loopRtpc';
import { mediaUrl, plugUrl } from './media';
import { parseMediaMeta } from './mediaMeta';
import {
  cueAllowed,
  DISCONTINUITY_S,
  FADE_LOOP_END_S,
  FADE_LOOP_START_S,
  FADE_LOOP_STOP_S,
  FADE_PAUSE_S,
  FADE_SEEK_S,
  FADE_STEAL_S,
  HOLD_HEAD_S,
  LOOKAHEAD_S,
  MIN_LEAD_S,
  PREFETCH_AHEAD_S,
  PREFETCH_PER_PUMP,
  RESYNC_CAP_MS,
  SCRUB_GAP_MS,
  SCRUB_RELEASE_MS,
  type SpeedPolicy,
  STALE_S,
  SUSPEND_AFTER_MS,
  speedPolicy,
  WARM_AHEAD_S,
  WARM_MAX_MEDIA,
  WARM_REST_MS,
} from './policy';
import {
  type DistanceModel,
  dbToGain,
  dist3,
  distanceDb,
  distanceModelFor,
  floorDifference,
  NO_OCCLUSION,
  type Occlusion,
  OPEN_CUTOFF_HZ,
  occlusionFor,
  toAudio,
} from './spatial';
import {
  DEFAULT_CAPS,
  groupFor,
  type PoolVoice,
  type VoiceCaps,
  type VoiceGroup,
  VoicePool,
} from './voicePool';
import { selectWarm } from './warmWindow';

export const BUSES: readonly SoundBus[] = ['weapons', 'foley', 'gadgets', 'ui', 'ambience', 'voice', 'music'];

const HRTF_MAX_VOICES = 24;
const HRTF_MAX_DIST = 30;
const OCC_REFRESH_MS = 100;
const LOOP_RETRY_MS = 500;
const RECENT_MAX = 48;
const MAX_CUES_PER_PUMP = 256;
const DEFAULT_RAYS_PER_FRAME = 12;
const PERSPECTIVE_DEBOUNCE_MS = 300;
/** A resume re-arms from the playhead where the clock started when that is at most this far back (s). */
const RESUME_CATCHUP_S = 0.5;
/** Unit 131: game-parameter updates of a loop at most this often (timeline s), smoothed with this time constant. */
const RTPC_STEP_S = 0.03;
const RTPC_TAU_S = 0.08;

/** Everything the engine reads from the host per call (built from EngineContext in index.ts). */
export interface AudioFrame {
  /** Playback time (s), read from playbackClock right before the call. */
  time: number;
  playing: boolean;
  speed: number;
  audio: Settings['audio'];
  snapshot: SceneSnapshot | null;
  cameraMode: CameraMode;
  followed: number;
  /** Active-camera listener (replay frame); required by updateSpatial. */
  listener?: ListenerPose;
  /**
   * Unit 148: the device (drone, camera) the camera looks through in the device view, else undefined. Loops that
   * follow it play their first-person (cockpit) layers.
   */
  viewDevice?: U64;
  floors?: FloorInfo[];
  raycast?: (origin: Vec3, dir: Vec3, maxDist: number) => { distance: number } | null;
  /**
   * The loading overlay holds playback for this round (unit 95): the context stays running (no idle
   * suspend) so the reveal starts in sync, and the hold's end counts as a resume (cues wait for the head).
   */
  hold?: boolean;
}

/** Progress of the warm window (unit 95). */
export interface WarmStatus {
  /** Playback time of the window (NaN until the first window was chosen). */
  t: number;
  total: number;
  done: number;
  complete: boolean;
  /** Media of the window that failed to load (counted in `total`, not in `done`). */
  failed: number;
  /** Wall ms (engine clock) when the window was chosen / finished decoding. */
  startedAt: number;
  doneAt?: number;
}

export interface WarmStats extends WarmStatus {
  /** Times cues waited for the head of the window after a seek / scrub release / reveal. */
  holds: number;
  /** Total wall ms cues waited. */
  holdMs: number;
  /** Holds that ended at RESYNC_CAP_MS with the head still decoding. */
  holdTimeouts: number;
  /** Cues passed over while holding (never scheduled late). */
  heldCues: number;
  /** Windows chosen so far. */
  windows: number;
}

/** Decoded media + metadata kept in the cache. */
export interface MediaBuffer extends SizedBuffer {
  buffer: AudioBuffer;
  /** Loop range (s) carried by the media (WAV smpl / Ogg LOOPSTART comments). */
  loop?: [number, number];
  mono?: AudioBuffer;
  stereo?: AudioBuffer;
}

export interface AudioEngineOptions {
  createContext?: () => AudioContext;
  fetchBytes?: (url: string) => Promise<ArrayBuffer>;
  fetchJson?: (url: string) => Promise<unknown>;
  /** Wall clock in ms, same base as performance.now(). */
  now?: () => number;
  budgetBytes?: number;
  maxConcurrentFetches?: number;
  caps?: VoiceCaps;
  lookahead?: number;
  maxRaysPerFrame?: number;
  /** Cue builder (default `buildSoundCues` from @r6/shared, unit 28). */
  buildCues?: typeof buildSoundCues;
  /**
   * Unit 111: runs a new round's cue build later (the system passes `afterNextFrame`): the round change fans
   * out to every system in one task, and the build (20–60 ms on a real round) need not add to it. The old
   * round's voices stop at once; until the build, the warm signal reports a window not started yet. Unset:
   * built in `setRound`.
   */
  roundSchedule?: (build: () => void) => void;
}

/** Unit 111: `engine.experiment({ audioRoundDefer })`: the round's cue build after the next frame. */
export const audioRoundFlags = { defer: true };

export interface RecentCue {
  t: number;
  /** Playback time when it was scheduled. */
  at: number;
  kind: SoundCueKind;
  recipe: string;
  /** How far ahead of the audio clock it was scheduled (ms; negative = started late). */
  leadMs: number;
}

export interface AudioEngineStats extends AudioGraphStats {
  time: number;
  playing: boolean;
  speed: number;
  rate: number;
  scrubbing: boolean;
  /** The timeline is being dragged (playback store `scrubbing`, unit 95). */
  scrubDrag?: boolean;
  lookaheadMs: number;
  driftMs: number;
  reanchors: number;
  outputLatencyMs: number;
  cuesTotal: number;
  cursor: number;
  cuesDropped: number;
  cuesSkipped: number;
  cuesCulled: number;
  cuesLate: number;
  cuesMissing: number;
  cuesUnavailable: number;
  voicesReleasing: number;
  voicesPeak: number;
  voicesStolen: number;
  voicesRejected: number;
  voicesByBus: Partial<Record<SoundBus, number>>;
  voicesByGroup: Partial<Record<VoiceGroup, number>>;
  loopsActive: number;
  loopsVirtual: number;
  hrtfVoices: number;
  occludedVoices: number;
  raysCast: number;
  /** Times a destruction cue marked every voice's occlusion stale (unit 40). */
  occlusionInvalidations?: number;
  seeks: number;
  scrubs: number;
  suspends: number;
  caps: VoiceCaps;
  buffers: BufferCacheStats;
  /** Warm window and resume holds (unit 95). */
  warm?: WarmStats;
  listener?: ListenerPose;
  recent: RecentCue[];
  /** Unit 148: cues scheduled per kind since the engine started (weapon switches, revives, …). */
  scheduledByKind?: Partial<Record<SoundCueKind, number>>;
}

/** The decode job of one warm window (unit 95). */
interface WarmJob {
  t: number;
  tl: CueTimeline;
  urls: Set<string>;
  head: string[];
  /** URLs still decoding (requested by this job). */
  pending: Set<string>;
  /** PLUG slice tables still loading. */
  plugs: Set<number>;
  /** The PLUG slice tables the head needs (a subset of the window's). */
  headPlugs: Set<number>;
  /** Media that failed to load. */
  failed: number;
  total: number;
  startedAt: number;
  doneAt?: number;
}

interface Layer {
  spec: SoundLayer;
  url: string;
  gain: GainNode;
  filter?: BiquadFilterNode;
  src?: AudioBufferSourceNode;
  state: 'pending' | 'started' | 'ended' | 'skipped';
  loops: boolean;
  pinned: boolean;
  /** Unit 131: game-parameter shaping (loop layers with driven curves, `soundRtpc` on). */
  shape?: LayerShape;
  /** The layer's static gain (layer + cue dB) the shape's factor multiplies. */
  baseGain?: number;
  /** High-pass for the shape's HPF (created only when a curve drives it). */
  hp?: BiquadFilterNode;
  /** Unit 148: this play's randomizer pitch offset (cents). */
  randCents: number;
}

interface Voice extends PoolVoice {
  id: number;
  cueIndex: number;
  cue: SoundCue;
  recipe: SoundRecipe;
  /** Scheduled context start time. */
  when: number;
  endCtx: number;
  rate: number;
  started: boolean;
  loop: boolean;
  loopKey?: string;
  loopStartT: number;
  layers: Layer[];
  env: GainNode;
  lpf?: BiquadFilterNode;
  att?: GainNode;
  panner?: PannerNode;
  spatial: boolean;
  follows: boolean;
  pos?: Vec3;
  feetZ: number;
  floor?: FloorKey;
  model?: DistanceModel;
  distance: number;
  distDb: number;
  occ: Occlusion;
  occHits: number;
  occNextAt: number;
  hrtf: boolean;
  releasing: boolean;
  done: boolean;
  /** Unit 131: the loop's game parameters, from its followed device's track. */
  rtpc?: { track?: DeviceTrack; inputs: RtpcInputs; lastT: number };
  /** Unit 148: a loop started in its device's first-person view (cockpit layers), and whether its layers care. */
  firstPerson: boolean;
  viewShaped: boolean;
}

interface LoopInst {
  key: string;
  cueIndex: number;
  cue: SoundCue;
  recipe: SoundRecipe;
  startT: number;
  voice?: Voice;
  retryAt: number;
}

interface Emitter {
  pos: Vec3;
  feetZ: number;
  floor?: FloorKey;
}

interface PlugTable {
  shots: PlugSlice[];
  tail?: PlugSlice;
}

async function defaultFetchBytes(url: string): Promise<ArrayBuffer> {
  const r = await fetch(url);
  if (!r.ok) throw new MediaFetchError(url, r.status);
  return r.arrayBuffer();
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const r = await fetch(url);
  if (!r.ok) throw new MediaFetchError(url, r.status);
  return r.json();
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function setParam(p: AudioParam, v: number, now: number, tau: number, snap: boolean): void {
  if (!Number.isFinite(v)) return;
  if (snap) {
    p.cancelScheduledValues(now);
    p.setValueAtTime(v, now);
  } else p.setTargetAtTime(v, now, tau);
}

/** Unit 148: the device whose loops play first person (the device view with `soundRtpc` on), else undefined. */
function viewDeviceOf(f: AudioFrame): U64 | undefined {
  return loopRtpcFlags.on && f.cameraMode === 'device' ? f.viewDevice : undefined;
}

/** Fade of a loop at its loopStop (unit 131: longer with `soundRtpc`). */
function loopEndFade(): number {
  return loopRtpcFlags.on ? FADE_LOOP_END_S : FADE_LOOP_STOP_S;
}

function emitHeight(stance: number): number {
  return stance === 2 ? 0.35 : stance === 1 ? 0.9 : 1.4;
}

function normalize(v: Vec3): Vec3 | undefined {
  const l = Math.hypot(v[0], v[1], v[2]);
  if (!(l > 1e-6)) return undefined;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Downmix to mono (average of non-LFE channels) or stereo (3 ch: L/R + −3 dB centre; else even/odd). */
export function downmix(ctx: BaseAudioContext, b: AudioBuffer, target: 1 | 2): AudioBuffer {
  const n = b.numberOfChannels;
  const len = b.length;
  const out = ctx.createBuffer(target, len, b.sampleRate);
  const ch: Float32Array[] = [];
  for (let c = 0; c < n; c++) ch.push(b.getChannelData(c));
  if (target === 1) {
    const use = ch.filter((_, i) => !(n === 6 && i === 3));
    const k = 1 / Math.max(1, use.length);
    const o = out.getChannelData(0);
    for (const d of use) for (let i = 0; i < len; i++) o[i] += d[i] * k;
    return out;
  }
  const L = out.getChannelData(0);
  const R = out.getChannelData(1);
  if (n === 3) {
    for (let i = 0; i < len; i++) {
      L[i] = ch[0][i] + Math.SQRT1_2 * ch[2][i];
      R[i] = ch[1][i] + Math.SQRT1_2 * ch[2][i];
    }
    return out;
  }
  const even = ch.filter((_, i) => i % 2 === 0);
  const odd = ch.filter((_, i) => i % 2 === 1);
  for (const d of even) for (let i = 0; i < len; i++) L[i] += d[i] / even.length;
  for (const d of odd) for (let i = 0; i < len; i++) R[i] += d[i] / Math.max(1, odd.length);
  return out;
}

export class AudioEngine {
  readonly ctx: AudioContext;
  readonly cache: BufferCache<MediaBuffer>;
  readonly pool: VoicePool<Voice>;
  private readonly limiter: DynamicsCompressorNode;
  private readonly duck: GainNode;
  private readonly master: GainNode;
  private readonly buses = new Map<SoundBus, GainNode>();
  private readonly busLevel = new Map<SoundBus, number>();
  private readonly releasing = new Set<Voice>();
  private readonly loops = new Map<string, LoopInst>();
  private readonly clock = new TimelineClock();
  private readonly now: () => number;
  private readonly fetchBytes: (url: string) => Promise<ArrayBuffer>;
  private readonly fetchJson: (url: string) => Promise<unknown>;
  private readonly lookahead: number;
  private readonly maxRays: number;
  private readonly buildCues: typeof buildSoundCues;
  private readonly roundSchedule: AudioEngineOptions['roundSchedule'];
  /** Unit 111: the round's cues are still to be built (`roundSchedule`). */
  private rebuildPending = false;
  private timeline: CueTimeline | null = null;
  private map: SoundMap | null = null;
  private round: RoundData | null = null;
  private perspective: number | undefined;
  private frame: AudioFrame | null = null;
  private wasPlaying = false;
  private policyKey = '';
  /** Last scheduled horizon (timeline s) and where a soft rebuild resumes. */
  private horizonT = Number.NEGATIVE_INFINITY;
  private resumeAfterT = Number.NEGATIVE_INFINITY;
  private perspectivePending: { want: number | undefined; since: number } | null = null;
  private lastT = Number.NaN;
  private lastPerf = 0;
  private lastSeekPerf = Number.NEGATIVE_INFINITY;
  private scrubbing = false;
  /** The playback store says the timeline is being dragged (unit 95). */
  private scrubDrag = false;
  /** Cues resume after a seek / scrub release / reveal once the window head is decoded (unit 95). */
  private resyncArmed = false;
  /** Wall ms of the first resume attempt (the hold's cap counts from here) and the playhead then. */
  private holdStart = Number.NaN;
  private resyncFromT = Number.NaN;
  private held = false;
  private warmJob: WarmJob | null = null;
  private warmCounters = { holds: 0, holdMs: 0, holdTimeouts: 0, heldCues: 0, windows: 0 };
  private idleSince = 0;
  private resumePending = false;
  private suspendPending = false;
  private nextResumeAt = 0;
  private seq = 0;
  private hrtfCount = 0;
  private rayBudget = 0;
  private disposed = false;
  private mix = { master: Number.NaN, hrtf: true };
  private listener = {
    pos: [0, 0, 0] as Vec3,
    feetZ: 0,
    floor: undefined as FloorKey | undefined,
    mode: 'fpv' as CameraMode,
    valid: false,
    pose: undefined as ListenerPose | undefined,
  };
  private plugInfos = new Map<number, PlugInfo | null | 'loading'>();
  private plugTables = new WeakMap<PlugSlice[], PlugTable>();
  /**
   * Devices by entity of one snapshot: the engine's snapshot is rewritten in place every tick (unit 104), so the
   * map is keyed by the snapshot and its `snapshotSerial`, and rebuilt when either changes.
   */
  private deviceIdx = new Map<string, DeviceSnapshot>();
  private deviceIdxOf: SceneSnapshot | null = null;
  private deviceIdxSerial = -1;
  /** Unit 131: device tracks of the round by entity (the loops' game parameters), and the switch epoch the cues were built at. */
  private deviceTracks = new Map<string, DeviceTrack>();
  /** Unit 148: the device the camera looked through at the last pump (first-person loop layers). */
  private viewDevice: U64 | undefined;
  private rtpcEpoch = loopRtpcFlags.epoch;
  private warnedResume = false;
  private recent: RecentCue[] = [];
  private readonly scheduledByKind: Partial<Record<SoundCueKind, number>> = {};
  lastCueT: number | undefined;
  private counters = {
    started: 0,
    scheduled: 0,
    dropped: 0,
    skipped: 0,
    culled: 0,
    late: 0,
    missing: 0,
    unavailable: 0,
    rays: 0,
    occlusionInvalidations: 0,
    seeks: 0,
    scrubs: 0,
    suspends: 0,
    cuesTotal: 0,
  };

  constructor(opts: AudioEngineOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.fetchBytes = opts.fetchBytes ?? defaultFetchBytes;
    this.fetchJson = opts.fetchJson ?? defaultFetchJson;
    this.lookahead = opts.lookahead ?? LOOKAHEAD_S;
    this.maxRays = opts.maxRaysPerFrame ?? DEFAULT_RAYS_PER_FRAME;
    this.buildCues = opts.buildCues ?? buildSoundCues;
    this.roundSchedule = opts.roundSchedule;
    const ctx = (opts.createContext ?? (() => new AudioContext({ latencyHint: 'interactive' })))();
    this.ctx = ctx;
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -3;
    this.limiter.knee.value = 4;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.2;
    this.limiter.connect(ctx.destination);
    this.duck = ctx.createGain();
    this.duck.connect(this.limiter);
    this.master = ctx.createGain();
    this.master.connect(this.duck);
    for (const b of BUSES) {
      const g = ctx.createGain();
      g.connect(this.master);
      this.buses.set(b, g);
    }
    this.cache = new BufferCache<MediaBuffer>({
      load: (url) => this.loadMedia(url),
      budgetBytes: opts.budgetBytes,
      maxConcurrent: opts.maxConcurrentFetches ?? 4,
      now: this.now,
      onError: (url, e) => {
        console.warn('[audio] media unavailable', url, errText(e));
        recordFallback('sound', 'sound media', 'silent cue', errText(e)); // unit 124: counted per file
      },
    });
    this.pool = new VoicePool<Voice>(opts.caps ?? DEFAULT_CAPS);
  }

  // ── inputs ──

  setSoundMap(map: SoundMap | null): void {
    this.map = map;
    this.rebuild();
  }

  setRound(round: RoundData | null): void {
    this.round = round;
    this.deviceTracks = new Map((round?.devices ?? []).map((d) => [d.entityId, d]));
    if (!this.roundSchedule || !audioRoundFlags.defer || !round || !this.map) {
      this.rebuild();
      return;
    }
    // unit 111: the old round stops now; its cues are built after the round change's task
    this.clearTimeline(false);
    this.rebuildPending = true;
    this.roundSchedule(() => {
      if (this.rebuildPending && !this.disposed) this.rebuild();
    });
  }

  /** Playback discontinuity (seek event). Rapid seeks = scrubbing (keyboard fallback, unit 95). */
  seek(t: number): void {
    if (this.disposed) return;
    this.discontinuity(t, this.now(), true);
  }

  /**
   * Timeline drag (the playback store's `scrubbing`, unit 95). While dragging: quiet (the duck, unless
   * settings.audio.muteWhenScrubbing is off; playback is paused anyway), no grains, and the window under
   * the playhead is decoded once it rests (WARM_REST_MS). Release: cues resume at the final time once the
   * head of that window is decoded (RESYNC_CAP_MS at most).
   */
  setScrubbing(on: boolean): void {
    if (this.disposed || on === this.scrubDrag) return;
    this.scrubDrag = on;
    if (on) {
      if (this.frame?.audio?.muteWhenScrubbing !== false) this.beginScrub();
      this.releaseAll(FADE_SEEK_S);
      this.loops.clear();
      this.clock.invalidate();
      this.wasPlaying = false;
      return;
    }
    this.endScrub();
    this.wasPlaying = false;
    this.armResync();
  }

  /** Resume a suspended / interrupted context (call from a user gesture). */
  unlock(): void {
    const st = this.ctx.state as string;
    if (this.disposed || st === 'running' || st === 'closed') return;
    if (!this.frame?.playing) return;
    this.ctx.resume().catch(() => undefined);
  }

  // ── scheduler ──

  pump(f: AudioFrame): void {
    if (this.disposed) return;
    const perf = this.now();
    this.frame = f;
    // unit 111: playing before the round's deferred cue build ran: build it now, before anything is scheduled
    if (this.rebuildPending && f.playing) this.rebuild();
    // unit 131: `soundRtpc` switched: the drone spans differ, so the cues are built again
    else if (this.rtpcEpoch !== loopRtpcFlags.epoch && !this.rebuildPending) this.rebuild();
    // the loading overlay let go: the reveal is a resume (cues wait for the head of the window)
    const hold = !!f.hold;
    if (this.held && !hold) this.armResync();
    this.held = hold;
    this.applyMix(f.audio);
    this.updatePerspective(f, perf);
    this.prune();
    if (this.scrubbing && !this.scrubDrag && perf - this.lastSeekPerf >= SCRUB_RELEASE_MS) this.endScrub();
    const policy = speedPolicy(f.speed);
    const tl = this.timeline;
    if (!f.playing || policy.silent || !tl) {
      if (this.wasPlaying) this.stopPlayback(perf);
      // a hold cut short by a pause starts over at the next resume
      if (this.resyncArmed) this.armResync();
      // paused (loading overlay, drag, pause): decode the window at the playhead once it rests
      if (!f.playing && tl && perf - this.lastSeekPerf >= WARM_REST_MS) this.warmAt(f.time, f, perf, policy);
      if (hold || this.scrubDrag) {
        // the reveal / the drag's release start from a running context (a resume takes tens of ms: the
        // first cues would be late)
        this.idleSince = 0;
        this.ensureRunning(perf);
      } else this.maybeSuspend(perf, f.playing);
      this.lastT = f.time;
      this.lastPerf = perf;
      return;
    }
    this.idleSince = 0;
    if (this.ctx.state !== 'running') {
      if (this.wasPlaying) this.stopPlayback(perf);
      this.ensureRunning(perf);
      this.lastT = f.time;
      this.lastPerf = perf;
      return;
    }
    const t = f.time;
    if (this.wasPlaying && perf > this.lastPerf) {
      const expected = this.lastT + ((perf - this.lastPerf) / 1000) * f.speed;
      if (Math.abs(t - expected) > DISCONTINUITY_S) this.discontinuity(t, perf, false);
    }
    // where the clock started when this pump (re)starts playback: the paused playhead / seek target
    const prevT = this.lastT;
    this.lastT = t;
    this.lastPerf = perf;
    const ctxNow = this.audioNow(perf);
    const pkey = `${policy.rate}|${policy.minPriority}|${policy.keyOnly}`;
    if (!this.wasPlaying) {
      // from where the clock started (unit 95): cues due between play() and this pump still start when at
      // most STALE_S late (the stale rule drops the rest); never earlier than the paused playhead
      const from = prevT <= t && t - prevT <= RESUME_CATCHUP_S * f.speed ? prevT : t;
      // after a seek / scrub release / reveal: wait for the head of the window (not after a soft rebuild)
      if (!this.scrubbing && this.resumeAfterT < t && this.holdForWarm(t, from, f, perf, policy)) return;
      this.wasPlaying = true;
      this.policyKey = pkey;
      this.clock.reset(t, ctxNow, f.speed);
      let loopsAt = t;
      // after a soft rebuild, cues up to the previous horizon are already scheduled
      if (this.resumeAfterT >= t) {
        tl.rearm(this.resumeAfterT);
        while (tl.cursor < tl.length && tl.cues[tl.cursor].t <= this.resumeAfterT) tl.cursor++;
        tl.prefetchCursor = tl.cursor;
      } else {
        tl.rearm(from);
        // the loops sounding at `from`: the cursor starts (and stops) the ones in [from, t) itself
        loopsAt = from;
      }
      this.resumeAfterT = Number.NEGATIVE_INFINITY;
      if (!this.scrubbing) this.restoreLoops(loopsAt, perf, policy, f);
    } else {
      this.clock.sync(t, ctxNow, f.speed);
      if (pkey !== this.policyKey) {
        this.policyKey = pkey;
        this.restartLoops();
      }
    }
    if (this.scrubbing) {
      tl.rearm(t);
      if (perf - this.lastSeekPerf >= WARM_REST_MS) this.warmAt(t, f, perf, policy);
      return;
    }
    this.updateView(f);
    this.retryLoops(perf, policy, f);
    this.updateRtpc(t);
    const horizon = t + this.lookahead * f.speed;
    this.horizonT = horizon;
    const staleT = STALE_S * f.speed;
    let n = 0;
    while (tl.cursor < tl.length && tl.cues[tl.cursor].t <= horizon && n++ < MAX_CUES_PER_PUMP) {
      const i = tl.cursor++;
      this.processCue(i, tl.cues[i], t, staleT, policy, f, perf);
    }
    this.prefetch(t + PREFETCH_AHEAD_S * Math.max(1, f.speed));
  }

  private processCue(
    i: number,
    cue: SoundCue,
    t: number,
    staleT: number,
    policy: SpeedPolicy,
    f: AudioFrame,
    perf: number,
  ): void {
    if (cue.kind === 'loopStop') {
      this.stopLoop(cue, i);
      return;
    }
    const recipe = this.map?.recipes[cue.recipe];
    if (!recipe?.variants.length) {
      this.counters.missing++;
      return;
    }
    if (cue.kind === 'loopStart') {
      this.beginLoop(i, cue, recipe, perf, policy, f, t);
      return;
    }
    if (t - cue.t > staleT) {
      this.counters.dropped++;
      return;
    }
    if (!cueAllowed(policy, cue.kind, cue.priority ?? recipe.priority) || this.busMuted(recipe.bus)) {
      this.counters.skipped++;
      return;
    }
    const when = this.clock.toCtx(cue.t);
    if (this.startVoice(i, cue, recipe, when, policy, f)) this.noteScheduled(cue, t, when);
  }

  private noteScheduled(cue: SoundCue, t: number, when: number) {
    this.counters.scheduled++;
    this.lastCueT = cue.t;
    this.recent.push({
      t: cue.t,
      at: t,
      kind: cue.kind,
      recipe: cue.recipe,
      leadMs: (when - this.ctx.currentTime) * 1000,
    });
    if (this.recent.length > RECENT_MAX) this.recent.shift();
    this.scheduledByKind[cue.kind] = (this.scheduledByKind[cue.kind] ?? 0) + 1;
  }

  private prefetch(tEnd: number) {
    const tl = this.timeline;
    const map = this.map;
    if (!tl || !map) return;
    let j = Math.max(tl.prefetchCursor, tl.cursor);
    let issued = 0;
    scan: while (j < tl.length && tl.cues[j].t <= tEnd && issued < PREFETCH_PER_PUMP) {
      const cue = tl.cues[j];
      const r = map.recipes[cue.recipe];
      if (r && cue.kind !== 'loopStop') {
        if (r.plug && !r.plug.slices?.length) this.plugInfo(r.plug.mediaId);
        const layers = liveLayers(
          r.variants[tl.variants[j]] ?? r.variants[0] ?? [],
          cue.kind === 'loopStart',
        );
        for (const l of layers) {
          const res = this.cache.prefetch(mediaUrl(l.mediaId, l.kind));
          // queue full: retry this cue on a later pump (don't skip past it)
          if (res === 'full') break scan;
          if (res === 'queued') issued++;
        }
      }
      j++;
    }
    tl.prefetchCursor = j;
  }

  // ── transport ──

  private discontinuity(t: number, perf: number, fromSeek: boolean) {
    this.counters.seeks++;
    if (fromSeek) {
      const gap = perf - this.lastSeekPerf;
      this.lastSeekPerf = perf;
      if (gap < SCRUB_GAP_MS && this.frame?.audio?.muteWhenScrubbing !== false) this.beginScrub();
    }
    this.releaseAll(FADE_SEEK_S);
    this.loops.clear();
    this.timeline?.rearm(t);
    this.clock.invalidate();
    this.resumeAfterT = Number.NEGATIVE_INFINITY;
    this.lastT = t;
    this.lastPerf = perf;
    // the old position's window is not the one to wait for (the loading screen must not see it done);
    // its queued loads go with the voices
    this.dropWarm(true);
    // the next active pump re-anchors the clock at t and restores loops sounding at t, once the head of
    // the window at t is decoded
    this.wasPlaying = false;
    this.armResync();
  }

  private armResync() {
    this.resyncArmed = true;
    this.holdStart = Number.NaN;
    this.resyncFromT = Number.NaN;
  }

  /**
   * Resume rule (unit 95): after a seek / scrub release / reveal, cue scheduling waits until the head of
   * the window at t (loops sounding at t, cues within HOLD_HEAD_S) is decoded, at most RESYNC_CAP_MS.
   * Cues the playhead passes meanwhile (before `from`, where the cursor restarts) are passed over
   * (warm.heldCues), never started late. When the window was decoded while paused (or is cached) nothing
   * waits. True = keep waiting.
   */
  private holdForWarm(t: number, from: number, f: AudioFrame, perf: number, policy: SpeedPolicy): boolean {
    if (!this.resyncArmed) return false;
    const job = this.warmAt(t, f, perf, policy);
    if (Number.isNaN(this.holdStart)) {
      this.holdStart = perf;
      this.resyncFromT = t;
    }
    const ready = !job || this.headReady(job);
    const waited = perf - this.holdStart;
    if (!ready && waited < RESYNC_CAP_MS) return true;
    this.resyncArmed = false;
    const tl = this.timeline;
    if (tl && t > this.resyncFromT) {
      // only a wait that actually happened is a hold (a seek while paused rests long enough to warm)
      const passed = Math.max(0, tl.lowerBound(from) - tl.lowerBound(this.resyncFromT));
      this.warmCounters.holds++;
      this.warmCounters.holdMs += waited;
      this.warmCounters.heldCues += passed;
      if (!ready) this.warmCounters.holdTimeouts++;
    }
    return false;
  }

  private headReady(job: WarmJob): boolean {
    for (const id of job.headPlugs) if (job.plugs.has(id)) return false;
    for (const u of job.head) if (job.pending.has(u)) return false;
    return true;
  }

  /**
   * The warm window at t (unit 95): keeps the current one while t stays inside it (playing) / at it (paused),
   * else chooses a new one
   * (selectWarm) and requests its media at urgent priority (needed before cues resume). The previous
   * window's loads that have not started and are not needed any more are withdrawn (see dropWarm).
   */
  private warmAt(t: number, f: AudioFrame, perf: number, policy: SpeedPolicy): WarmJob | null {
    const tl = this.timeline;
    const map = this.map;
    if (!tl || !map) {
      this.dropWarm();
      return null;
    }
    const speed = clamp(Number.isFinite(f.speed) ? f.speed : 1, 1, 4);
    const ahead = WARM_AHEAD_S * speed;
    const cur = this.warmJob;
    // playing (a resume hold): the playhead runs on inside the window; paused: any move is a new rest point
    const keep = f.playing ? ahead / 2 : 0.05;
    if (cur && cur.tl === tl && t >= cur.t - 0.05 && t - cur.t <= keep) {
      this.refreshWarm(cur, perf);
      return cur;
    }
    const sel = policy.silent
      ? { urls: [], head: [], plugs: [], headPlugs: [], cues: 0 }
      : selectWarm(tl, map, t, {
          ahead,
          head: HOLD_HEAD_S * speed,
          max: WARM_MAX_MEDIA,
          allowed: (cue, r) =>
            cueAllowed(policy, cue.kind, cue.priority ?? r.priority) && !this.busMuted(r.bus),
        });
    const job: WarmJob = {
      t,
      tl,
      urls: new Set(sel.urls),
      head: sel.head,
      pending: new Set(),
      plugs: new Set(),
      headPlugs: new Set(sel.headPlugs),
      failed: 0,
      total: sel.urls.length + sel.plugs.length,
      startedAt: perf,
    };
    this.dropWarm(false, job.urls);
    for (const u of sel.urls) {
      if (this.cache.has(u) || this.cache.isBlocked(u)) continue;
      job.pending.add(u);
      void this.cache.request(u, 'urgent').then((b) => {
        if (job.pending.delete(u) && !b) job.failed++;
      });
    }
    for (const id of sel.plugs) {
      this.plugInfo(id);
      if (this.plugInfos.get(id) === 'loading') job.plugs.add(id);
    }
    this.warmJob = job;
    this.warmCounters.windows++;
    this.refreshWarm(job, perf);
    return job;
  }

  /**
   * Forget the warm window and withdraw its loads that have not started (`keep`: still wanted by the next
   * window). While cues play (not scrubbing) voices may wait on the same loads: those stay unless `force`.
   */
  private dropWarm(force = false, keep?: ReadonlySet<string>) {
    const j = this.warmJob;
    this.warmJob = null;
    if (!j || (!force && this.wasPlaying && !this.scrubbing)) return;
    for (const u of j.pending) if (!keep?.has(u)) this.cache.cancelQueued(u);
  }

  private refreshWarm(job: WarmJob, perf: number) {
    for (const id of job.plugs) if (this.plugInfos.get(id) !== 'loading') job.plugs.delete(id);
    if (job.doneAt === undefined && job.pending.size === 0 && job.plugs.size === 0) job.doneAt = perf;
  }

  /** The current warm window (unit 95); null without a cue timeline (no sound map / no cues). */
  warmStatus(): WarmStatus | null {
    const tl = this.timeline;
    // unit 111: a round whose cues are still to be built is a window not started yet (the loading screen waits)
    if (!tl && !this.rebuildPending) return null;
    const j = this.warmJob;
    if (!tl || !j || j.tl !== tl)
      return { t: Number.NaN, total: 0, done: 0, complete: false, failed: 0, startedAt: Number.NaN };
    this.refreshWarm(j, this.now());
    return {
      t: j.t,
      total: j.total,
      done: j.total - j.pending.size - j.plugs.size - j.failed,
      complete: j.doneAt !== undefined,
      failed: j.failed,
      startedAt: j.startedAt,
      doneAt: j.doneAt,
    };
  }

  private stopPlayback(perf: number) {
    this.releaseAll(FADE_PAUSE_S);
    this.loops.clear();
    this.clock.invalidate();
    this.wasPlaying = false;
    this.idleSince = perf;
  }

  private beginScrub() {
    if (this.scrubbing) return;
    this.scrubbing = true;
    this.counters.scrubs++;
    setParam(this.duck.gain, 0, this.ctx.currentTime, 0.004, false);
  }

  private endScrub() {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    setParam(this.duck.gain, 1, this.ctx.currentTime, 0.03, false);
    this.wasPlaying = false;
    this.armResync();
  }

  private maybeSuspend(perf: number, playing: boolean) {
    if (playing || this.ctx.state !== 'running' || this.pool.size || this.releasing.size) {
      if (playing) this.idleSince = 0;
      return;
    }
    if (!this.idleSince) {
      this.idleSince = perf;
      return;
    }
    if (perf - this.idleSince < SUSPEND_AFTER_MS || this.suspendPending) return;
    this.suspendPending = true;
    this.counters.suspends++;
    this.ctx
      .suspend()
      .catch(() => undefined)
      .finally(() => {
        this.suspendPending = false;
      });
  }

  private ensureRunning(perf: number) {
    const st = this.ctx.state as string;
    if (st === 'running' || st === 'closed' || this.resumePending || perf < this.nextResumeAt) return;
    this.resumePending = true;
    this.ctx
      .resume()
      .catch((e) => {
        if (!this.warnedResume) {
          this.warnedResume = true;
          console.warn('[audio] AudioContext resume failed', errText(e));
        }
      })
      .finally(() => {
        this.resumePending = false;
        this.nextResumeAt = this.now() + 250;
      });
  }

  /** Audio-clock time of the sample being heard at wall time `perf` (output-latency aware). */
  private audioNow(perf: number): number {
    const ctx = this.ctx;
    const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : undefined;
    if (ts?.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) {
      const est = ts.contextTime + (perf - ts.performanceTime) / 1000;
      if (est <= ctx.currentTime + 0.05 && est > ctx.currentTime - 0.5) return est;
    }
    return ctx.currentTime;
  }

  // ── loops ──

  private beginLoop(
    i: number,
    cue: SoundCue,
    recipe: SoundRecipe,
    perf: number,
    policy: SpeedPolicy,
    f: AudioFrame,
    t: number,
  ) {
    const key = this.timeline?.loopKeyAt.get(i) ?? loopKeyOf(cue);
    const prev = this.loops.get(key);
    if (prev?.voice) this.releaseVoice(prev.voice, this.clock.toCtx(cue.t), loopEndFade());
    const inst: LoopInst = { key, cueIndex: i, cue, recipe, startT: cue.t, retryAt: 0 };
    this.loops.set(key, inst);
    if (this.realizeLoop(inst, perf, policy, f)) this.noteScheduled(cue, t, this.clock.toCtx(cue.t));
  }

  private realizeLoop(inst: LoopInst, perf: number, policy: SpeedPolicy, f: AudioFrame): boolean {
    inst.retryAt = perf + LOOP_RETRY_MS;
    const prio = inst.cue.priority ?? inst.recipe.priority;
    if (!cueAllowed(policy, 'loopStart', prio) || this.busMuted(inst.recipe.bus)) return false;
    const when = Math.max(this.clock.toCtx(inst.startT), this.ctx.currentTime + MIN_LEAD_S);
    const v = this.startVoice(inst.cueIndex, inst.cue, inst.recipe, when, policy, f, inst);
    if (!v) return false;
    inst.voice = v;
    return true;
  }

  private stopLoop(cue: SoundCue, i: number) {
    // the timeline resolved which loopStart this stop pairs with (loopKey, else same emitter)
    const key = this.timeline?.loopKeyAt.get(i);
    if (key === undefined) return;
    const inst = this.loops.get(key);
    if (!inst) return;
    this.loops.delete(key);
    if (inst.voice) this.releaseVoice(inst.voice, this.clock.toCtx(cue.t), loopEndFade());
  }

  private restoreLoops(t: number, perf: number, policy: SpeedPolicy, f: AudioFrame) {
    const tl = this.timeline;
    const map = this.map;
    if (!tl || !map) return;
    for (const span of tl.activeLoopsAt(t)) {
      const cue = tl.cues[span.start];
      const recipe = map.recipes[cue.recipe];
      if (!recipe?.variants.length) continue;
      const inst: LoopInst = {
        key: span.key,
        cueIndex: span.start,
        cue,
        recipe,
        startT: span.startT,
        retryAt: 0,
      };
      this.loops.set(span.key, inst);
      this.realizeLoop(inst, perf, policy, f);
    }
  }

  private retryLoops(perf: number, policy: SpeedPolicy, f: AudioFrame) {
    for (const inst of this.loops.values()) {
      if (!inst.voice && perf >= inst.retryAt) this.realizeLoop(inst, perf, policy, f);
    }
  }

  /**
   * Unit 148: the camera entered or left a device's view. The loops following that device whose layers have a
   * first-person curve restart (100 ms fade in, at the loop's offset) with the cockpit or the third-person
   * layers; nothing else is touched.
   */
  private updateView(f: AudioFrame) {
    const want = viewDeviceOf(f);
    if (want === this.viewDevice) return;
    const prev = this.viewDevice;
    this.viewDevice = want;
    for (const inst of this.loops.values()) {
      const v = inst.voice;
      const id = inst.cue.followEntity;
      if (!v || !v.viewShaped || id === undefined || (id !== prev && id !== want)) continue;
      if (v.firstPerson === (id === want)) continue;
      inst.voice = undefined;
      inst.retryAt = 0;
      this.releaseVoice(v, this.ctx.currentTime, FADE_LOOP_STOP_S);
    }
  }

  /** Re-create loop voices (rate / policy changed). */
  private restartLoops() {
    for (const inst of this.loops.values()) {
      const v = inst.voice;
      inst.voice = undefined;
      inst.retryAt = 0;
      if (v) this.releaseVoice(v, this.ctx.currentTime, FADE_LOOP_STOP_S);
    }
  }

  /**
   * Unit 131: follow each shaped loop's game parameters (drone velocity, RPM, …) at playback time `t`: every
   * layer's gain, pitch and filters glide to the curves' values, so the motor swells, sustains and dies away
   * with the drone instead of being restarted.
   */
  private updateRtpc(t: number) {
    const now = this.ctx.currentTime;
    for (const v of this.pool.voices) {
      const r = v.rtpc;
      if (!r || v.releasing || v.done || Math.abs(t - r.lastT) < RTPC_STEP_S) continue;
      r.lastT = t;
      if (r.track) droneInputs(r.track, t, r.inputs);
      for (const L of v.layers) {
        const s = L.shape;
        const curves = L.spec.rtpc;
        if (!s || !curves || L.baseGain === undefined) continue;
        shapeLayer(curves, r.inputs, s);
        setParam(L.gain.gain, L.baseGain * s.gain, now, RTPC_TAU_S, false);
        if (L.src)
          setParam(L.src.detune, (L.spec.pitchCents ?? 0) + L.randCents + s.cents, now, RTPC_TAU_S, false);
        if (L.hp) setParam(L.hp.frequency, Math.max(10, hpfHz(s.hpf)), now, RTPC_TAU_S, false);
        if (L.filter)
          setParam(L.filter.frequency, lpfHz(lpfValue(L.spec.lpfHz) + s.lpf), now, RTPC_TAU_S, false);
      }
    }
  }

  // ── voices ──

  private startVoice(
    i: number,
    cue: SoundCue,
    recipe: SoundRecipe,
    when: number,
    policy: SpeedPolicy,
    f: AudioFrame,
    loop?: LoopInst,
  ): Voice | null {
    const tl = this.timeline;
    const variants = recipe.variants;
    const picked = variants[Math.min(tl?.variants[i] ?? 0, variants.length - 1)] ?? variants[0];
    // unit 131: a loop's layers muted by a game parameter held at 0 (first person, barbed wire) never start
    const shaped = !!loop && loopRtpcFlags.on;
    // unit 148: a loop on the device the camera looks through plays its cockpit layers (not the 3P ones)
    const view = shaped ? viewDeviceOf(f) : undefined;
    const firstPerson = cue.followEntity !== undefined && view !== undefined && cue.followEntity === view;
    const layers = picked && liveLayers(picked, !!loop, firstPerson);
    if (!layers?.length) {
      this.counters.missing++;
      return null;
    }
    // decide whether any layer can start *before* admission, so nothing is stolen for a voice that
    // would finish immediately (404'd media, PLUG slice table still loading)
    const playable = layers.some(
      (l) => !this.cache.isBlocked(mediaUrl(l.mediaId, l.kind)) && this.sliceFor(recipe, cue, l) !== null,
    );
    if (!playable) {
      this.counters.unavailable++;
      return null;
    }
    const em = recipe.spatial ? this.emitter(cue, f.snapshot) : undefined;
    const model = em ? distanceModelFor(recipe) : undefined;
    let distance = 0;
    let distDb = 0;
    if (em && model && this.listener.valid) {
      distance = this.listenerDistance(em.pos);
      distDb = distanceDb(model, distance);
      if (distDb === Number.NEGATIVE_INFINITY) {
        if (!loop) this.counters.culled++;
        return null;
      }
    }
    const cueDb = cue.gainDb ?? 0;
    const followed = (cue.followPlayer ?? cue.playerIndex) === f.followed;
    const priority =
      (cue.priority ?? recipe.priority) +
      clamp(cueDb + (layers[0].gainDb ?? 0), -12, 12) * 0.5 -
      (model ? 20 * Math.min(1, distance / model.maxDistance) : 0) +
      (followed ? 10 : 0);
    const group: VoiceGroup = loop ? 'loop' : groupFor(cue.kind, recipe.bus);
    const source = cue.followEntity ?? cue.entityId ?? (cue.followPlayer ?? cue.playerIndex)?.toString();
    const adm = this.pool.admit({ bus: recipe.bus, group, source, priority });
    if (!adm.ok) {
      this.pool.rejects++;
      return null;
    }
    for (const s of adm.steal) {
      this.pool.steals++;
      this.releaseVoice(s, this.ctx.currentTime, FADE_STEAL_S);
    }

    const ctx = this.ctx;
    const bus = this.buses.get(recipe.bus) ?? this.master;
    const env = ctx.createGain();
    const v: Voice = {
      id: ++this.seq,
      seq: this.seq,
      cueIndex: i,
      cue,
      recipe,
      bus: recipe.bus,
      group,
      source,
      priority,
      when,
      endCtx: when,
      rate: policy.rate,
      started: false,
      loop: !!loop,
      loopKey: loop?.key,
      loopStartT: loop?.startT ?? cue.t,
      layers: [],
      env,
      spatial: !!em,
      follows: cue.followEntity !== undefined || cue.followPlayer !== undefined,
      pos: em?.pos,
      feetZ: em?.feetZ ?? 0,
      floor: em?.floor,
      model,
      distance,
      distDb,
      occ: NO_OCCLUSION,
      occHits: 0,
      occNextAt: 0,
      hrtf: false,
      releasing: false,
      done: false,
      firstPerson,
      viewShaped: shaped && viewLayers(picked),
    };
    if (em) {
      const lpf = ctx.createBiquadFilter();
      lpf.type = 'lowpass';
      lpf.Q.value = Math.SQRT1_2;
      const att = ctx.createGain();
      const panner = ctx.createPanner();
      const useHrtf = f.audio?.hrtf !== false && distance < HRTF_MAX_DIST && this.hrtfCount < HRTF_MAX_VOICES;
      panner.panningModel = useHrtf ? 'HRTF' : 'equalpower';
      panner.distanceModel = 'linear';
      panner.refDistance = 1;
      panner.maxDistance = 10000;
      panner.rolloffFactor = 0;
      panner.coneInnerAngle = 360;
      panner.coneOuterAngle = 360;
      panner.coneOuterGain = 1;
      const ap = this.audioPos(em.pos);
      panner.positionX.value = ap[0];
      panner.positionY.value = ap[1];
      panner.positionZ.value = ap[2];
      env.connect(lpf);
      lpf.connect(att);
      att.connect(panner);
      panner.connect(bus);
      v.lpf = lpf;
      v.att = att;
      v.panner = panner;
      v.hrtf = useHrtf;
      if (useHrtf) this.hrtfCount++;
      if (this.occlusionOn(f)) {
        v.occ = this.computeOcclusion(v, f, this.rayBudget >= 3);
        v.occNextAt = this.now() + OCC_REFRESH_MS;
      }
      att.gain.value = dbToGain(distDb + v.occ.db);
      lpf.frequency.value = v.occ.cutoffHz;
    } else {
      env.connect(bus);
      // spatial recipe without a resolvable emitter: play unspatialised, a little quieter
      if (recipe.spatial) env.gain.value = dbToGain(-3);
    }
    if (shaped) {
      // unit 131: a loop fades in (restored mid-file, it would start on a click)
      const g = env.gain;
      const target = g.value;
      const t0 = Math.max(when, ctx.currentTime);
      g.setValueAtTime(0, t0);
      g.linearRampToValueAtTime(target, t0 + FADE_LOOP_START_S);
    }
    this.pool.add(v);
    if (cue.kind === 'destruction') this.invalidateOcclusion();

    // unit 131: the loop's game parameters at its start (the layers start at their shaped level)
    if (shaped && layers.some((l) => drivenLayer(l.rtpc))) {
      const track = cue.followEntity !== undefined ? this.deviceTracks.get(cue.followEntity) : undefined;
      const t0 = this.clock.toTimeline(Math.max(when, ctx.currentTime));
      const inputs = track ? droneInputs(track, t0) : {};
      inputs['view.firstPerson'] = viewInputs(firstPerson)['view.firstPerson'];
      v.rtpc = { track, inputs, lastT: t0 };
    }
    const anyLoopLayer = layers.some((l) => l.loop);
    for (let li = 0; li < layers.length; li++) {
      const spec = layers[li];
      const url = mediaUrl(spec.mediaId, spec.kind);
      const gain = ctx.createGain();
      // unit 148: this play's Wwise randomizer draw (seeded by the cue, so a seek replays the same values)
      const randDb = variation(spec.gainRandDb, i, li, VARIATION_GAIN);
      const randCents = variation(spec.pitchRandCents, i, li, VARIATION_PITCH);
      const baseGain = dbToGain((spec.gainDb ?? 0) + cueDb + randDb);
      gain.gain.value = baseGain;
      // unit 148: a shaped loop's curves apply from its start, the ones without a driven input at the game's
      // defaults and the voice's view (fixed for its life); driven voices then follow their inputs
      const shape =
        shaped && spec.rtpc?.length
          ? shapeLayer(spec.rtpc, v.rtpc?.inputs ?? viewInputs(firstPerson))
          : undefined;
      let filter: BiquadFilterNode | undefined;
      let hp: BiquadFilterNode | undefined;
      let out: AudioNode = gain;
      if (shape) {
        gain.gain.value = baseGain * shape.gain;
        if (spec.rtpc?.some((c) => c.param === 'hpf')) {
          hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = Math.max(10, hpfHz(shape.hpf));
          out.connect(hp);
          out = hp;
        }
      }
      if (
        (spec.lpfHz && spec.lpfHz > 0 && spec.lpfHz < OPEN_CUTOFF_HZ) ||
        (shape && spec.rtpc?.some((c) => c.param === 'lpf'))
      ) {
        filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = shape
          ? lpfHz(lpfValue(spec.lpfHz) + shape.lpf)
          : (spec.lpfHz ?? OPEN_CUTOFF_HZ);
        out.connect(filter);
        out = filter;
      }
      out.connect(env);
      const L: Layer = {
        spec,
        url,
        gain,
        filter,
        state: 'pending',
        loops: !!loop && (anyLoopLayer ? spec.loop : true),
        pinned: false,
        randCents,
      };
      if (shape) {
        L.shape = shape;
        L.baseGain = baseGain;
        L.hp = hp;
      }
      v.layers.push(L);
      const mb = this.cache.get(url);
      if (mb) this.startLayer(v, L, mb);
      else void this.cache.request(url, 'urgent').then((b) => this.onBuffer(v, L, b));
    }
    this.checkDone(v);
    return v.done ? null : v;
  }

  private onBuffer(v: Voice, L: Layer, mb: MediaBuffer | null) {
    if (L.state !== 'pending') return;
    if (!mb || v.done || v.releasing) {
      L.state = 'skipped';
      this.checkDone(v);
      return;
    }
    if (!L.loops) {
      const late = this.ctx.currentTime - (v.when + L.spec.delayMs / 1000 / v.rate);
      if (late > STALE_S) {
        this.counters.late++;
        L.state = 'skipped';
        this.checkDone(v);
        return;
      }
    }
    this.startLayer(v, L, mb);
    this.checkDone(v);
  }

  private startLayer(v: Voice, L: Layer, mb: MediaBuffer) {
    const ctx = this.ctx;
    const slice = this.sliceFor(v.recipe, v.cue, L.spec);
    if (slice === null) {
      L.state = 'skipped';
      return;
    }
    const buf = this.fitChannels(mb, v.spatial, L);
    if (!(buf.duration > 0)) {
      L.state = 'skipped';
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = v.rate;
    const cents = (L.spec.pitchCents ?? 0) + L.randCents + (L.shape?.cents ?? 0);
    if (cents) src.detune.value = cents;
    const delay = (L.spec.delayMs ?? 0) / 1000;
    const at = Math.max(v.when + delay / v.rate, ctx.currentTime + MIN_LEAD_S);
    const segStart = slice?.offset ?? 0;
    const segDur = slice ? slice.dur : buf.duration;
    let end: number;
    if (L.loops) {
      src.loop = true;
      let ls = segStart;
      let le = Math.min(buf.duration, segStart + segDur);
      if (!slice && mb.loop) {
        ls = clamp(mb.loop[0], 0, buf.duration);
        le = clamp(mb.loop[1], 0, buf.duration);
      }
      if (le - ls > 0.005) {
        src.loopStart = ls;
        src.loopEnd = le;
      } else {
        ls = 0;
        le = buf.duration;
      }
      // timeline seconds since the loop started → buffer seconds at the current rate / speed
      const elapsed = Math.max(0, this.clock.toTimeline(at) - v.loopStartT - delay);
      let offset = segStart + (elapsed * v.rate) / (this.clock.speed || 1);
      if (offset >= le) offset = ls + ((offset - ls) % (le - ls));
      src.start(at, offset);
      end = Number.POSITIVE_INFINITY;
    } else {
      if (segStart >= buf.duration || segDur <= 0) {
        L.state = 'skipped';
        return;
      }
      if (slice) {
        const dur = Math.min(segDur, buf.duration - segStart);
        src.start(at, segStart, dur);
        end = at + dur / v.rate;
        // 3 ms / 4 ms edge fades so back-to-back slices don't click
        const g = L.gain.gain;
        const lv = g.value;
        const d = dur / v.rate;
        if (d > 0.012) {
          g.setValueAtTime(0, at);
          g.linearRampToValueAtTime(lv, at + 0.003);
          g.setValueAtTime(lv, at + d - 0.004);
          g.linearRampToValueAtTime(0, at + d);
        }
      } else {
        src.start(at);
        end = at + buf.duration / v.rate;
      }
    }
    src.connect(L.gain);
    src.onended = () => this.onLayerEnded(v, L);
    L.src = src;
    L.state = 'started';
    this.cache.pin(L.url);
    L.pinned = true;
    v.endCtx = Math.max(v.endCtx, end);
    if (!v.started) {
      v.started = true;
      this.counters.started++;
    }
  }

  /** Buffer to play for a layer: spatial voices are mono (graph downmix for 2/4/6 ch, else buffer). */
  private fitChannels(mb: MediaBuffer, spatial: boolean, L: Layer): AudioBuffer {
    const b = mb.buffer;
    const n = b.numberOfChannels;
    if (n <= 1) return b;
    const standard = n === 2 || n === 4 || n === 6;
    if (spatial) {
      if (standard) {
        L.gain.channelCount = 1;
        L.gain.channelCountMode = 'explicit';
        L.gain.channelInterpretation = 'speakers';
        return b;
      }
      if (!mb.mono) {
        mb.mono = downmix(this.ctx, b, 1);
        this.cache.grow(L.url, bufferBytes(mb.mono));
      }
      return mb.mono;
    }
    if (standard) return b;
    if (!mb.stereo) {
      mb.stereo = downmix(this.ctx, b, 2);
      this.cache.grow(L.url, bufferBytes(mb.stereo));
    }
    return mb.stereo;
  }

  /** PLUG slice for a layer: undefined = not a PLUG layer, null = slice table not available (yet). */
  private sliceFor(
    recipe: SoundRecipe,
    cue: SoundCue,
    spec: SoundLayer,
  ): { offset: number; dur: number } | undefined | null {
    const plug = recipe.plug;
    if (!plug || (spec.kind !== 'plug' && spec.mediaId !== plug.mediaId)) return undefined;
    let slices = plug.slices;
    let rate = plug.rate;
    if (!slices?.length) {
      const info = this.plugInfo(plug.mediaId);
      if (!info) return null;
      slices = info.slices;
      rate = info.rate;
    }
    let table = this.plugTables.get(slices);
    if (!table) {
      table = { shots: slices.filter((s) => s.kind === 'shot'), tail: slices.find((s) => s.kind === 'tail') };
      this.plugTables.set(slices, table);
    }
    let s: PlugSlice | undefined;
    if (cue.kind === 'burstEnd') s = table.tail ?? table.shots[table.shots.length - 1];
    else if (table.shots.length) {
      const n = table.shots.length;
      const k = Math.trunc(cue.slice ?? 0);
      s = table.shots[((k % n) + n) % n];
    }
    if (!s) return null;
    const r = rate > 0 ? rate : 48000;
    return { offset: s.start / r, dur: Math.max(0, s.end - s.start) / r };
  }

  /** Cached PLUG slice table from r6snd://plug/<id>.json (fetched on first use). */
  private plugInfo(id: number): PlugInfo | undefined {
    const cur = this.plugInfos.get(id);
    if (cur && cur !== 'loading') return cur;
    if (cur === undefined) {
      this.plugInfos.set(id, 'loading');
      this.fetchJson(plugUrl(id)).then(
        (j) => {
          const info = j as PlugInfo;
          this.plugInfos.set(id, Array.isArray(info?.slices) ? info : null);
        },
        (e) => {
          this.plugInfos.set(id, null);
          console.warn('[audio] plug table unavailable', id, errText(e));
          recordFallback('sound', 'sound plug tables', 'first variation', errText(e)); // unit 124
        },
      );
    }
    return undefined;
  }

  private onLayerEnded(v: Voice, L: Layer) {
    if (L.state === 'ended') return;
    L.state = 'ended';
    if (L.pinned) {
      this.cache.unpin(L.url);
      L.pinned = false;
    }
    try {
      L.src?.disconnect();
    } catch {
      /* already disconnected */
    }
    this.checkDone(v);
  }

  private checkDone(v: Voice) {
    if (v.done) return;
    for (const L of v.layers) if (L.state === 'pending' || L.state === 'started') return;
    this.finalize(v);
  }

  private finalize(v: Voice) {
    v.done = true;
    this.pool.remove(v);
    this.releasing.delete(v);
    if (v.hrtf) {
      this.hrtfCount--;
      v.hrtf = false;
    }
    for (const L of v.layers) {
      if (L.pinned) {
        this.cache.unpin(L.url);
        L.pinned = false;
      }
      for (const n of [L.src, L.gain, L.filter, L.hp]) {
        try {
          n?.disconnect();
        } catch {
          /* noop */
        }
      }
    }
    for (const n of [v.env, v.lpf, v.att, v.panner]) {
      try {
        n?.disconnect();
      } catch {
        /* noop */
      }
    }
    if (v.loopKey) {
      const inst = this.loops.get(v.loopKey);
      if (inst?.voice === v) {
        inst.voice = undefined;
        inst.retryAt = this.now() + LOOP_RETRY_MS;
      }
    }
  }

  /** Fade a voice out from `at` and stop it; it no longer counts against caps. */
  private releaseVoice(v: Voice, at: number, fade: number) {
    if (v.releasing || v.done) return;
    v.releasing = true;
    this.pool.remove(v);
    this.releasing.add(v);
    const t0 = Math.max(at, this.ctx.currentTime);
    const g = v.env.gain;
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t0);
    else {
      g.cancelScheduledValues(t0);
      g.setValueAtTime(g.value, t0);
    }
    g.linearRampToValueAtTime(0, t0 + fade);
    const stopAt = t0 + fade + 0.005;
    for (const L of v.layers) {
      if (L.state === 'pending') L.state = 'skipped';
      else if (L.state === 'started' && L.src) {
        try {
          L.src.stop(stopAt);
        } catch {
          /* already stopped */
        }
      }
    }
    v.endCtx = Math.min(v.endCtx, stopAt);
    this.checkDone(v);
  }

  private releaseAll(fade: number) {
    const now = this.ctx.currentTime;
    for (const v of [...this.pool.voices]) this.releaseVoice(v, now, fade);
  }

  /** Safety net: finish voices whose sources should have ended (missed `ended` events). */
  private prune() {
    const now = this.ctx.currentTime;
    for (const v of [...this.pool.voices, ...this.releasing]) {
      if (v.done || !v.started || now < v.endCtx + 1) continue;
      for (const L of v.layers) if (L.state === 'started') this.onLayerEnded(v, L);
    }
  }

  // ── spatial ──

  /**
   * Re-raycast every voice's occlusion on the next `updateSpatial` (instead of after OCC_REFRESH_MS): the
   * map geometry changed (a destruction cue started, or the host reports a new hole).
   */
  invalidateOcclusion(): void {
    for (const v of this.pool.voices) v.occNextAt = 0;
    this.counters.occlusionInvalidations++;
  }

  /** Per rendered frame (after the camera update): listener, moving emitters, attenuation, occlusion. */
  updateSpatial(f: AudioFrame): void {
    if (this.disposed || !f.listener) return;
    this.frame = f;
    const perf = this.now();
    const now = this.ctx.currentTime;
    this.rayBudget = this.maxRays;
    const modeChanged = this.updateListener(f, now);
    const occOn = this.occlusionOn(f);
    for (const v of [...this.pool.voices]) {
      if (!v.panner || !v.att) continue;
      let jumped = modeChanged;
      if (v.follows) {
        const em = this.emitter(v.cue, f.snapshot);
        if (em) {
          if (!v.pos || dist3(v.pos, em.pos) > 3) jumped = true;
          v.pos = em.pos;
          v.feetZ = em.feetZ;
          v.floor = em.floor ?? v.floor;
        }
      }
      if (!v.pos) continue;
      const ap = this.audioPos(v.pos);
      setParam(v.panner.positionX, ap[0], now, 0.012, jumped);
      setParam(v.panner.positionY, ap[1], now, 0.012, jumped);
      setParam(v.panner.positionZ, ap[2], now, 0.012, jumped);
      v.distance = this.listenerDistance(v.pos);
      v.distDb = v.model ? distanceDb(v.model, v.distance) : 0;
      if (v.loop && v.distDb === Number.NEGATIVE_INFINITY) {
        // inaudible loop → virtual (finalize schedules a retry)
        this.releaseVoice(v, now, FADE_LOOP_STOP_S);
        continue;
      }
      if (!occOn) {
        v.occ = NO_OCCLUSION;
        v.occHits = 0;
      } else if (perf >= v.occNextAt) {
        v.occ = this.computeOcclusion(v, f, this.rayBudget >= 3);
        v.occNextAt = perf + OCC_REFRESH_MS;
      }
      setParam(v.att.gain, dbToGain(v.distDb + v.occ.db), now, 0.04, jumped);
      if (v.lpf) setParam(v.lpf.frequency, v.occ.cutoffHz, now, 0.06, jumped);
    }
  }

  private updateListener(f: AudioFrame, now: number): boolean {
    const lp = f.listener;
    if (!lp) return false;
    const fwd = normalize(toAudio(lp.forward));
    const up = normalize(toAudio(lp.up));
    const p = lp.position;
    if (!fwd || !up || !p.every(Number.isFinite)) return false;
    const L = this.listener;
    const modeChanged = L.valid && L.mode !== f.cameraMode;
    const snap = !L.valid || modeChanged || dist3(L.pos, p) > 4;
    L.pos = [p[0], p[1], p[2]];
    L.mode = f.cameraMode;
    L.valid = true;
    L.pose = { position: [p[0], p[1], p[2]], forward: fwd, up };
    L.floor = undefined;
    L.feetZ = p[2] - 1.6;
    if (f.cameraMode === 'fpv' || f.cameraMode === 'follow3p') {
      const pl = f.snapshot?.players[f.followed];
      if (pl) {
        L.feetZ = pl.pos[2];
        L.floor = pl.floor;
      }
    } else if (f.cameraMode === 'device') L.feetZ = p[2] - 0.3;
    const ap = toAudio(p);
    const l = this.ctx.listener;
    if (l.positionX) {
      setParam(l.positionX, ap[0], now, 0.008, snap);
      setParam(l.positionY, ap[1], now, 0.008, snap);
      setParam(l.positionZ, ap[2], now, 0.008, snap);
      setParam(l.forwardX, fwd[0], now, 0.008, snap);
      setParam(l.forwardY, fwd[1], now, 0.008, snap);
      setParam(l.forwardZ, fwd[2], now, 0.008, snap);
      setParam(l.upX, up[0], now, 0.008, snap);
      setParam(l.upY, up[1], now, 0.008, snap);
      setParam(l.upZ, up[2], now, 0.008, snap);
    } else {
      l.setPosition(ap[0], ap[1], ap[2]);
      l.setOrientation(fwd[0], fwd[1], fwd[2], up[0], up[1], up[2]);
    }
    return modeChanged;
  }

  private occlusionOn(f: AudioFrame): boolean {
    return f.audio?.occlusion !== false && f.cameraMode !== 'overhead' && this.listener.valid;
  }

  private computeOcclusion(v: Voice, f: AudioFrame, rays: boolean): Occlusion {
    if (!v.pos || v.distance < 1.5) {
      v.occHits = 0;
      return NO_OCCLUSION;
    }
    const L = this.listener;
    const floorDiff =
      f.cameraMode === 'free' ? 0 : floorDifference(f.floors, L.feetZ, v.feetZ, L.floor, v.floor);
    if (rays && f.raycast) v.occHits = this.countHits(L.pos, v.pos, v.distance, f.raycast);
    return occlusionFor(floorDiff, v.occHits);
  }

  /** Map surfaces between listener and source (≤ 3), marching past each hit. */
  private countHits(o: Vec3, p: Vec3, d: number, raycast: NonNullable<AudioFrame['raycast']>): number {
    const dir: Vec3 = [(p[0] - o[0]) / d, (p[1] - o[1]) / d, (p[2] - o[2]) / d];
    let from: Vec3 = [o[0], o[1], o[2]];
    let remaining = d - 0.3;
    let hits = 0;
    while (hits < 3 && remaining > 0.2 && this.rayBudget > 0) {
      this.rayBudget--;
      this.counters.rays++;
      let h: { distance: number } | null;
      try {
        h = raycast(from, dir, remaining);
      } catch {
        break;
      }
      if (!h || !(h.distance >= 0) || h.distance > remaining) break;
      hits++;
      const adv = h.distance + 0.3;
      from = [from[0] + dir[0] * adv, from[1] + dir[1] * adv, from[2] + dir[2] * adv];
      remaining -= adv;
    }
    return hits;
  }

  private emitter(cue: SoundCue, snap: SceneSnapshot | null): Emitter | undefined {
    if (cue.followEntity !== undefined && snap) {
      const d = this.devices(snap).get(cue.followEntity);
      if (d) return { pos: [d.pos[0], d.pos[1], d.pos[2]], feetZ: d.pos[2] };
    }
    const pi = cue.followPlayer ?? (cue.pos ? undefined : cue.playerIndex);
    if (pi !== undefined && snap) {
      const p = snap.players[pi];
      if (p)
        return {
          pos: [p.pos[0], p.pos[1], p.pos[2] + emitHeight(p.stance)],
          feetZ: p.pos[2],
          floor: p.floor,
        };
    }
    if (cue.pos) {
      const floor = cue.playerIndex !== undefined ? snap?.players[cue.playerIndex]?.floor : undefined;
      return { pos: [cue.pos[0], cue.pos[1], cue.pos[2]], feetZ: cue.pos[2] - 0.5, floor };
    }
    return undefined;
  }

  private devices(snap: SceneSnapshot): Map<string, DeviceSnapshot> {
    const m = this.deviceIdx;
    const serial = snapshotSerial(snap);
    if (snap !== this.deviceIdxOf || serial !== this.deviceIdxSerial) {
      m.clear();
      for (const d of snap.devices) m.set(d.entityId, d);
      this.deviceIdxOf = snap;
      this.deviceIdxSerial = serial;
    }
    return m;
  }

  /** Overhead: horizontal distance (the camera hovers far above the action). */
  private listenerDistance(pos: Vec3): number {
    const L = this.listener;
    if (!L.valid) return 0;
    if (L.mode === 'overhead') return Math.hypot(pos[0] - L.pos[0], pos[1] - L.pos[1]);
    return dist3(pos, L.pos);
  }

  /** Source position in audio space; overhead flattens sources to the camera height (pure panning). */
  private audioPos(pos: Vec3): Vec3 {
    const L = this.listener;
    const out = toAudio(pos);
    if (L.valid && L.mode === 'overhead') out[2] = L.pos[2];
    return out;
  }

  // ── mix / settings ──

  private applyMix(a: Settings['audio'] | undefined) {
    const now = this.ctx.currentTime;
    const m = clamp(a?.master ?? 1, 0, 1);
    if (m !== this.mix.master) {
      setParam(this.master.gain, m, now, 0.02, Number.isNaN(this.mix.master));
      this.mix.master = m;
    }
    for (const b of BUSES) {
      const lv = clamp(a?.buses?.[b] ?? 1, 0, 2);
      if (lv !== this.busLevel.get(b)) {
        const g = this.buses.get(b);
        if (g) setParam(g.gain, lv, now, 0.02, !this.busLevel.has(b));
        this.busLevel.set(b, lv);
      }
    }
    const hrtf = a?.hrtf !== false;
    if (hrtf !== this.mix.hrtf) {
      this.mix.hrtf = hrtf;
      if (!hrtf) {
        for (const v of this.pool.voices) {
          if (v.panner && v.hrtf) {
            v.panner.panningModel = 'equalpower';
            v.hrtf = false;
            this.hrtfCount--;
          }
        }
      }
    }
    if (a?.muteWhenScrubbing === false && this.scrubbing) this.endScrub();
  }

  private busMuted(b: SoundBus): boolean {
    return (this.busLevel.get(b) ?? 1) <= 0 || this.mix.master <= 0;
  }

  /**
   * Player perspective (1P sounds of the followed player) needs cues rebuilt when the followed player
   * changes. Debounced (cycling players doesn't rebuild per step) and soft: one-shots keep playing and
   * the new timeline resumes after the horizon already scheduled, so nothing doubles.
   */
  private updatePerspective(f: AudioFrame, perf: number) {
    const want = f.audio?.perspective === 'player' ? f.followed : undefined;
    if (want === this.perspective) {
      this.perspectivePending = null;
      return;
    }
    if (!this.round || !this.map) {
      this.perspective = want;
      return;
    }
    if (!this.perspectivePending || this.perspectivePending.want !== want) {
      this.perspectivePending = { want, since: perf };
      return;
    }
    if (perf - this.perspectivePending.since < PERSPECTIVE_DEBOUNCE_MS) return;
    this.perspectivePending = null;
    this.perspective = want;
    this.rebuild(true);
  }

  private rebuild(soft = false) {
    this.clearTimeline(soft);
    this.rebuildPending = false;
    this.rtpcEpoch = loopRtpcFlags.epoch;
    let cues: SoundCue[] = [];
    if (this.round && this.map) {
      try {
        cues = this.buildCues(this.round, this.map, {
          ...(this.perspective !== undefined ? { perspectivePlayer: this.perspective } : {}),
          rtpc: loopRtpcFlags.on, // unit 131: game-parameter loops run over whole driving spans
        });
      } catch (e) {
        console.warn('[audio] buildSoundCues failed', errText(e));
        recordFallback('sound', 'round sound cues', 'no positional sound', errText(e)); // unit 124
      }
    }
    this.timeline = this.map && cues.length ? new CueTimeline(cues, this.map) : null;
    this.counters.cuesTotal = this.timeline?.length ?? 0;
  }

  /** Stop the current timeline's sounds and drop it (and its warm window) before a new one is built. */
  private clearTimeline(soft: boolean) {
    if (soft) {
      for (const inst of this.loops.values()) {
        if (inst.voice) this.releaseVoice(inst.voice, this.ctx.currentTime, FADE_LOOP_STOP_S);
      }
      this.resumeAfterT = this.wasPlaying ? this.horizonT : Number.NEGATIVE_INFINITY;
    } else {
      this.releaseAll(FADE_SEEK_S);
      this.resumeAfterT = Number.NEGATIVE_INFINITY;
    }
    this.loops.clear();
    this.timeline = null;
    this.counters.cuesTotal = 0;
    // a new timeline: the old window's queued loads go (a soft rebuild while playing keeps the voices')
    this.dropWarm(!soft);
    this.wasPlaying = false;
  }

  private async loadMedia(url: string): Promise<MediaBuffer> {
    const ab = await this.fetchBytes(url);
    const meta = parseMediaMeta(ab);
    const buffer = await this.ctx.decodeAudioData(ab);
    let loop: [number, number] | undefined;
    if (meta.loopStart !== undefined && meta.loopEnd !== undefined) {
      const rate = meta.rate || buffer.sampleRate;
      loop = [meta.loopStart / rate, meta.loopEnd / rate];
    }
    return { buffer, loop, length: buffer.length, numberOfChannels: buffer.numberOfChannels };
  }

  // ── stats / lifecycle ──

  stats(): AudioEngineStats {
    const f = this.frame;
    let loopsVirtual = 0;
    for (const l of this.loops.values()) if (!l.voice) loopsVirtual++;
    let occluded = 0;
    for (const v of this.pool.voices) if (v.occ.db < 0) occluded++;
    const ctx = this.ctx;
    return {
      contextState: ctx.state,
      voicesActive: this.pool.size,
      voicesStarted: this.counters.started,
      buffersLoaded: this.cache.stats().loaded,
      cuesScheduled: this.counters.scheduled,
      lastCueT: this.lastCueT,
      masterGain: (Number.isNaN(this.mix.master) ? 1 : this.mix.master) * (this.scrubbing ? 0 : 1),
      time: this.lastT,
      playing: this.wasPlaying,
      speed: f?.speed ?? 1,
      rate: speedPolicy(f?.speed ?? 1).rate,
      scrubbing: this.scrubbing,
      scrubDrag: this.scrubDrag,
      lookaheadMs: this.lookahead * 1000,
      driftMs: this.clock.driftMs,
      reanchors: this.clock.reanchors,
      outputLatencyMs: ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000,
      cuesTotal: this.counters.cuesTotal,
      cursor: this.timeline?.cursor ?? 0,
      cuesDropped: this.counters.dropped,
      cuesSkipped: this.counters.skipped,
      cuesCulled: this.counters.culled,
      cuesLate: this.counters.late,
      cuesMissing: this.counters.missing,
      cuesUnavailable: this.counters.unavailable,
      voicesReleasing: this.releasing.size,
      voicesPeak: this.pool.peak,
      voicesStolen: this.pool.steals,
      voicesRejected: this.pool.rejects,
      voicesByBus: this.pool.countBy((v) => v.bus),
      voicesByGroup: this.pool.countBy((v) => v.group),
      loopsActive: this.loops.size - loopsVirtual,
      loopsVirtual,
      hrtfVoices: this.hrtfCount,
      occludedVoices: occluded,
      raysCast: this.counters.rays,
      occlusionInvalidations: this.counters.occlusionInvalidations,
      seeks: this.counters.seeks,
      scrubs: this.counters.scrubs,
      suspends: this.counters.suspends,
      caps: this.pool.caps,
      buffers: this.cache.stats(),
      warm: {
        ...(this.warmStatus() ?? {
          t: Number.NaN,
          total: 0,
          done: 0,
          complete: false,
          failed: 0,
          startedAt: Number.NaN,
        }),
        ...this.warmCounters,
      },
      listener: this.listener.pose,
      recent: [...this.recent],
      scheduledByKind: { ...this.scheduledByKind },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loops.clear();
    this.cache.dispose();
    this.ctx.close().catch(() => undefined);
  }
}
