/**
 * Playback store (FROZEN API; OWNER of internals: unit 22).
 *   usePlayback(selector)          zustand store: round, playing, speed, time (UI rate ~10 Hz), followed,
 *                                  cameraMode, floor, hudVisible, controlsVisible, scoreboardOpen
 *                                  + (additive) scrubbing, ended, autoAdvance, roundMenuOpen, zoom
 *   playback.<action>()            imperative actions (load, play, pause, toggle, seek, setSpeed, follow…)
 *   playbackClock.getTime()        exact current time for per-frame consumers (engine, audio)
 *   onSeek(cb)                     discontinuity listener (audio/engine reset)
 *   onEnded(cb)                    (additive) the clock reached the end of the round
 *
 * Clock: `time = baseT + (wall − baseWall) · speed`, rebased on every play / pause / seek / speed change,
 * clamped to [0, duration]. A 10 Hz ticker (only while playing) publishes `time` for the UI and stops the
 * clock at the end of the round (`ended`, onEnded → auto-advance is handled by the player screen).
 * Scrubbing (`beginScrub` → `scrubTo`… → `endScrub`) pauses the clock, flags `scrubbing` (audio mutes
 * when settings.audio.muteWhenScrubbing) and resumes playback afterwards if it was playing.
 */
import type { CameraMode, FloorKey, RoundData } from '@r6/shared';
import { create } from 'zustand';
import { getSceneAt, roundFloors } from './scene';
import { playerAtSlot, playerSlots } from './slots';

/** The in-game speed cycle (K). */
export const SPEEDS = [0.5, 1, 1.5, 2] as const;
/** (additive) The slower / faster ladder (− / =); K keeps the in-game cycle above. */
export const SPEED_LADDER = [0.25, 0.5, 1, 1.5, 2, 4] as const;
/** (additive) One frame step (, / .): a 60 fps frame. The tracks are sampled at about 28.6 Hz, so a
 * step lands between samples about half the time; positions and animations are interpolated there. */
export const FRAME_STEP_S = 1 / 60;
export const MIN_SPEED = 0.1;
export const MAX_SPEED = 8;
export const ZOOM_STEP = 1.25;
export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 8;
/** UI publish interval of `time` while playing (ms). */
export const TICK_MS = 100;
/** Within this many seconds of the end counts as "at the end" (play restarts from 0). */
const END_EPS = 0.05;

export interface PlaybackState {
  round: RoundData | null;
  playing: boolean;
  speed: number;
  /** Last committed time (updated ~10×/s while playing, immediately on seek). */
  time: number;
  followed: number;
  cameraMode: CameraMode;
  floor: FloorKey | 'auto';
  hudVisible: boolean;
  controlsVisible: boolean;
  scoreboardOpen: boolean;
  /** (additive) The user is dragging the timeline; the clock is paused meanwhile. Audio mutes. */
  scrubbing: boolean;
  /** (additive) The clock reached the end of the round and stopped there. */
  ended: boolean;
  /** (additive) Continue with the next round of the match when a round ends. */
  autoAdvance: boolean;
  /** (additive) Round switcher (U) open. */
  roundMenuOpen: boolean;
  /** (additive) View zoom factor (PgUp/PgDn): 1 = default, > 1 zoomed in. Overhead / free cam read it. */
  zoom: number;
}

export const usePlayback = create<PlaybackState>(() => ({
  round: null,
  playing: false,
  speed: 1,
  time: 0,
  followed: 0,
  cameraMode: 'fpv',
  floor: 'auto',
  hudVisible: true,
  controlsVisible: true,
  scoreboardOpen: false,
  scrubbing: false,
  ended: false,
  autoAdvance: false,
  roundMenuOpen: false,
  zoom: 1,
}));

// ── clock ──
let baseT = 0;
let baseWall = 0;

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function duration(): number {
  return usePlayback.getState().round?.duration ?? 0;
}

function clampTime(t: number): number {
  const d = duration();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, d > 0 ? Math.min(t, d) : t);
}

export const playbackClock = {
  /** Exact playback time in seconds (recording time). */
  getTime(): number {
    const s = usePlayback.getState();
    if (!s.playing) return baseT;
    const t = baseT + ((now() - baseWall) / 1000) * s.speed;
    const d = duration();
    return d > 0 ? Math.min(t, d) : t;
  },
};

const seekListeners = new Set<(t: number, from: number) => void>();
export function onSeek(cb: (t: number, from: number) => void): () => void {
  seekListeners.add(cb);
  return () => seekListeners.delete(cb);
}

const endedListeners = new Set<(round: RoundData) => void>();
/** (additive) Called once when playback reaches the end of the round. */
export function onEnded(cb: (round: RoundData) => void): () => void {
  endedListeners.add(cb);
  return () => endedListeners.delete(cb);
}

function emitSeek(t: number, from: number) {
  for (const cb of [...seekListeners]) {
    try {
      cb(t, from);
    } catch (e) {
      console.error('[playback] seek listener', e);
    }
  }
}

function rebase(t: number) {
  baseT = clampTime(t);
  baseWall = now();
}

let ticker: ReturnType<typeof setInterval> | undefined;
function startTicker() {
  if (ticker) return;
  ticker = setInterval(tick, TICK_MS);
}
function stopTicker() {
  if (!ticker) return;
  clearInterval(ticker);
  ticker = undefined;
}

function tick() {
  const s = usePlayback.getState();
  if (!s.playing) {
    stopTicker();
    return;
  }
  const t = playbackClock.getTime();
  const d = duration();
  if (d > 0 && t >= d) {
    reachEnd();
    return;
  }
  usePlayback.setState({ time: t });
}

function reachEnd() {
  const round = usePlayback.getState().round;
  rebase(duration());
  stopTicker();
  usePlayback.setState({ playing: false, time: baseT, ended: true });
  if (!round) return;
  for (const cb of [...endedListeners]) {
    try {
      cb(round);
    } catch (e) {
      console.error('[playback] ended listener', e);
    }
  }
}

function pickFollow(round: RoundData): number {
  const rec = round.players.findIndex((p) => p.isRecordingPlayer);
  return Math.max(rec, 0);
}

/** (additive) The SPEED_LADDER rung after `speed` in direction `dir`; `speed` itself at or past that end
 * (8× from settings stays 8× on "faster", it never steps the other way). */
export function nextLadderSpeed(speed: number, dir: number): number {
  const eps = 1e-6;
  if (dir < 0) {
    for (let i = SPEED_LADDER.length - 1; i >= 0; i--)
      if (SPEED_LADDER[i] < speed - eps) return SPEED_LADDER[i];
    return speed;
  }
  for (const x of SPEED_LADDER) if (x > speed + eps) return x;
  return speed;
}

let prevMode: CameraMode = 'fpv';
let resumeAfterScrub = false;

export interface LoadOptions {
  time?: number;
  play?: boolean;
  cameraMode?: CameraMode;
  followed?: number;
  /** (additive) Playback speed to apply. */
  speed?: number;
}

export const playback = {
  load(round: RoundData | null, opts: LoadOptions = {}): void {
    stopTicker();
    resumeAfterScrub = false;
    baseT = 0;
    baseWall = now();
    const s = usePlayback.getState();
    const n = round?.players.length ?? 0;
    const followed = round
      ? opts.followed !== undefined && opts.followed >= 0 && opts.followed < n
        ? opts.followed
        : pickFollow(round)
      : 0;
    usePlayback.setState({
      round,
      time: 0,
      playing: false,
      ended: false,
      scrubbing: false,
      roundMenuOpen: false,
      scoreboardOpen: false,
      followed,
      cameraMode: opts.cameraMode ?? s.cameraMode,
      floor: 'auto',
    });
    if (opts.speed !== undefined) playback.setSpeed(opts.speed);
    if (opts.time !== undefined) playback.seek(opts.time);
    if (opts.play) playback.play();
  },
  play(): void {
    const s = usePlayback.getState();
    if (!s.round || s.playing) return;
    const d = duration();
    // at (or within a frame of) the end: restart from the beginning
    if (s.ended || (d > 0 && baseT >= d - END_EPS)) playback.seek(0);
    rebase(baseT);
    usePlayback.setState({ playing: true, ended: false, time: baseT });
    startTicker();
  },
  pause(): void {
    const t = playbackClock.getTime();
    rebase(t);
    stopTicker();
    usePlayback.setState({ playing: false, time: baseT });
  },
  toggle(): void {
    if (usePlayback.getState().playing) playback.pause();
    else playback.play();
  },
  seek(t: number): void {
    const from = playbackClock.getTime();
    rebase(t);
    const d = duration();
    usePlayback.setState({ time: baseT, ended: usePlayback.getState().ended && d > 0 && baseT >= d });
    emitSeek(baseT, from);
  },
  seekBy(dt: number): void {
    playback.seek(playbackClock.getTime() + dt);
  },
  /** (additive) Start dragging the timeline: pauses the clock, remembers whether to resume. */
  beginScrub(): void {
    const s = usePlayback.getState();
    if (s.scrubbing || !s.round) return;
    resumeAfterScrub = s.playing;
    if (s.playing) playback.pause();
    usePlayback.setState({ scrubbing: true });
  },
  /** (additive) Seek while scrubbing (or a plain seek otherwise). */
  scrubTo(t: number): void {
    playback.seek(t);
  },
  /** (additive) Stop dragging; resumes playback if it was playing before the scrub. */
  endScrub(): void {
    if (!usePlayback.getState().scrubbing) return;
    usePlayback.setState({ scrubbing: false });
    const resume = resumeAfterScrub;
    resumeAfterScrub = false;
    // released at (or within a frame of) the end: stay there instead of play() restarting from 0:00
    if (resume && baseT < duration() - END_EPS) playback.play();
  },
  setSpeed(speed: number): void {
    if (!Number.isFinite(speed) || speed <= 0) return;
    rebase(playbackClock.getTime());
    usePlayback.setState({ speed: Math.max(MIN_SPEED, Math.min(MAX_SPEED, speed)) });
  },
  cycleSpeed(): void {
    const s = usePlayback.getState().speed;
    const next = SPEEDS.find((x) => x > s + 1e-6) ?? SPEEDS[0];
    playback.setSpeed(next);
  },
  /** (additive) One step down (−1) or up (+1) SPEED_LADDER from the current speed; stays at the ends.
   * A speed between rungs (e.g. 0.75× from settings) goes to the next rung in that direction. */
  stepSpeed(dir: number): void {
    playback.setSpeed(nextLadderSpeed(usePlayback.getState().speed, dir));
  },
  follow(index: number): void {
    const n = usePlayback.getState().round?.players.length ?? 0;
    if (Number.isInteger(index) && index >= 0 && index < n) usePlayback.setState({ followed: index });
  },
  /** (additive) Follow the player in display slot 0–9 (keys 1–5 = team 0, 6–0 = team 1). */
  followSlot(slot: number): void {
    const round = usePlayback.getState().round;
    if (!round) return;
    const i = playerAtSlot(round, slot);
    if (i !== undefined) playback.follow(i);
  },
  /** Previous / next player in display order (Q / E), skipping dead players while anyone else lives. */
  nextPlayer(dir = 1): void {
    const s = usePlayback.getState();
    const round = s.round;
    if (!round?.players.length) return;
    const order = playerSlots(round);
    const n = order.length;
    if (!n) return;
    const step = dir < 0 ? -1 : 1;
    const snap = getSceneAt(round, playbackClock.getTime());
    let pos = order.indexOf(s.followed);
    if (pos < 0) pos = step > 0 ? -1 : 0;
    for (let k = 1; k <= n; k++) {
      const cand = order[(((pos + step * k) % n) + n) % n];
      if (cand === s.followed) break;
      if (snap.players[cand]?.alive !== false) {
        usePlayback.setState({ followed: cand });
        return;
      }
    }
    // everyone else is dead: plain cycle
    usePlayback.setState({ followed: order[(((pos + step) % n) + n) % n] });
  },
  setCameraMode(cameraMode: CameraMode): void {
    const cur = usePlayback.getState().cameraMode;
    if (cur === cameraMode) return;
    prevMode = cur;
    usePlayback.setState({ cameraMode });
  },
  /** (additive) Toggle a mode: entering it, or returning to the previous mode (default first person). */
  toggleCameraMode(mode: CameraMode): void {
    const cur = usePlayback.getState().cameraMode;
    if (cur !== mode) playback.setCameraMode(mode);
    else playback.setCameraMode(prevMode !== mode ? prevMode : 'fpv');
  },
  setFloor(floor: FloorKey | 'auto'): void {
    usePlayback.setState({ floor });
  },
  /** (additive) Floor down (−1) / up (+1) from the selected floor, or from the followed player's floor. */
  stepFloor(dir: number): void {
    const s = usePlayback.getState();
    if (!s.round) return;
    const floors = roundFloors(s.round);
    if (!floors.length) return;
    let cur: FloorKey | undefined = s.floor === 'auto' ? undefined : s.floor;
    if (!cur) cur = getSceneAt(s.round, playbackClock.getTime()).players[s.followed]?.floor;
    let i = floors.findIndex((f) => f.key === cur);
    if (i < 0) i = floors.findIndex((f) => f.key === '1F');
    if (i < 0) i = 0;
    const j = Math.max(0, Math.min(floors.length - 1, i + (dir < 0 ? -1 : 1)));
    usePlayback.setState({ floor: floors[j].key });
  },
  /** (additive) Multiply the zoom by ZOOM_STEP^steps (PgUp = +1, PgDn = −1). */
  zoomBy(steps: number): void {
    const z = usePlayback.getState().zoom * ZOOM_STEP ** steps;
    usePlayback.setState({ zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z)) });
  },
  /** (additive) */
  resetZoom(): void {
    usePlayback.setState({ zoom: 1 });
  },
  toggleHud(): void {
    usePlayback.setState((s) => ({ hudVisible: !s.hudVisible }));
  },
  toggleControls(): void {
    usePlayback.setState((s) => ({ controlsVisible: !s.controlsVisible }));
  },
  setScoreboard(open: boolean): void {
    usePlayback.setState({ scoreboardOpen: open });
  },
  /** (additive) Round switcher (U). */
  setRoundMenu(open: boolean): void {
    usePlayback.setState({ roundMenuOpen: open });
  },
  /** (additive) */
  toggleRoundMenu(): void {
    usePlayback.setState((s) => ({ roundMenuOpen: !s.roundMenuOpen }));
  },
  /** (additive) */
  setAutoAdvance(autoAdvance: boolean): void {
    usePlayback.setState({ autoAdvance });
  },
};
