/**
 * Playback store (FROZEN API; OWNER of internals: unit 22).
 *   usePlayback(selector)          zustand store: round, playing, speed, time (UI rate ~10 Hz), followed,
 *                                  cameraMode, floor, hudVisible, controlsVisible, scoreboardOpen
 *   playback.<action>()            imperative actions (load, play, pause, toggle, seek, setSpeed, follow…)
 *   playbackClock.getTime()        exact current time for per-frame consumers (engine, audio)
 *   onSeek(cb)                     discontinuity listener (audio/engine reset)
 */
import type { CameraMode, FloorKey, RoundData } from '@r6/shared';
import { create } from 'zustand';

export const SPEEDS = [0.5, 1, 1.5, 2] as const;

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

export const playbackClock = {
  /** Exact playback time in seconds (recording time). */
  getTime(): number {
    const s = usePlayback.getState();
    if (!s.playing) return baseT;
    const t = baseT + ((now() - baseWall) / 1000) * s.speed;
    return Math.min(t, duration());
  },
};

const seekListeners = new Set<(t: number, from: number) => void>();
export function onSeek(cb: (t: number, from: number) => void): () => void {
  seekListeners.add(cb);
  return () => seekListeners.delete(cb);
}

function rebase(t: number) {
  baseT = Math.max(0, Math.min(t, duration() || t));
  baseWall = now();
}

let ticker: ReturnType<typeof setInterval> | undefined;
function ensureTicker() {
  if (ticker) return;
  ticker = setInterval(() => {
    const s = usePlayback.getState();
    if (!s.playing) return;
    const t = playbackClock.getTime();
    if (t >= duration() && duration() > 0) {
      rebase(duration());
      usePlayback.setState({ playing: false, time: duration() });
      return;
    }
    usePlayback.setState({ time: t });
  }, 100);
}

function pickFollow(round: RoundData): number {
  const rec = round.players.findIndex((p) => p.isRecordingPlayer);
  return Math.max(rec, 0);
}

export const playback = {
  load(
    round: RoundData | null,
    opts: { time?: number; play?: boolean; cameraMode?: CameraMode; followed?: number } = {},
  ): void {
    rebase(0);
    usePlayback.setState({
      round,
      time: 0,
      playing: false,
      followed: round ? (opts.followed ?? pickFollow(round)) : 0,
      cameraMode: opts.cameraMode ?? usePlayback.getState().cameraMode,
      floor: 'auto',
    });
    if (opts.time !== undefined) playback.seek(opts.time);
    if (opts.play) playback.play();
  },
  play(): void {
    const s = usePlayback.getState();
    if (!s.round || s.playing) return;
    if (baseT >= duration()) rebase(0);
    else rebase(baseT);
    ensureTicker();
    usePlayback.setState({ playing: true });
  },
  pause(): void {
    const t = playbackClock.getTime();
    rebase(t);
    usePlayback.setState({ playing: false, time: t });
  },
  toggle(): void {
    if (usePlayback.getState().playing) playback.pause();
    else playback.play();
  },
  seek(t: number): void {
    const from = playbackClock.getTime();
    rebase(t);
    usePlayback.setState({ time: baseT });
    for (const cb of seekListeners) cb(baseT, from);
  },
  seekBy(dt: number): void {
    playback.seek(playbackClock.getTime() + dt);
  },
  setSpeed(speed: number): void {
    rebase(playbackClock.getTime());
    usePlayback.setState({ speed });
  },
  cycleSpeed(): void {
    const s = usePlayback.getState().speed;
    const i = SPEEDS.indexOf(s as (typeof SPEEDS)[number]);
    playback.setSpeed(SPEEDS[(i + 1) % SPEEDS.length]);
  },
  follow(index: number): void {
    const n = usePlayback.getState().round?.players.length ?? 0;
    if (index >= 0 && index < n) usePlayback.setState({ followed: index });
  },
  nextPlayer(dir = 1): void {
    const s = usePlayback.getState();
    const n = s.round?.players.length ?? 0;
    if (n) usePlayback.setState({ followed: (s.followed + dir + n) % n });
  },
  setCameraMode(cameraMode: CameraMode): void {
    usePlayback.setState({ cameraMode });
  },
  setFloor(floor: FloorKey | 'auto'): void {
    usePlayback.setState({ floor });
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
};
