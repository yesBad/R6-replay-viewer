/**
 * At most one seek per animation frame for the timeline drag and held seek keys (unit 100).
 *
 * Every seek is a store update, the synchronous `onSeek` listeners and an engine `'seek'` event that the
 * systems react to (camera cuts, characters, destruction, audio). A drag or a held key can deliver more
 * events than frames, so this keeps only the latest target:
 *   - the first request since the last animation frame seeks at once (the engine sees it in the frame it
 *     is about to draw: no added latency for one pointer move per frame, which is Chromium's usual rate);
 *   - later requests in the same frame only replace the pending target, which the next animation frame
 *     applies (latest wins);
 *   - `flush()` applies a pending target now (pointer release: the final position is always exact);
 *   - relative requests (`pushBy`, held arrows) add to the pending target, so no step is lost.
 * The engine requests its next frame at the start of its own rAF callback, so this module's callback,
 * requested later (from an input event), runs after the engine's tick in the same frame: "since the last
 * frame" is "since the engine last read the clock".
 *
 * A seek from anywhere else (round load, another control) drops the pending target, and a target queued
 * for another round is never applied.
 */
import type { RoundData } from '@r6/shared';
import { registerTestHook } from '../../test/r6test';
import { onSeek, playback, playbackClock, usePlayback } from '../playback/store';

export interface FrameScheduler {
  request(cb: () => void): number;
  cancel(id: number): void;
}

const rafScheduler: FrameScheduler = {
  request: (cb) =>
    typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => cb())
      : (setTimeout(cb, 16) as unknown as number),
  cancel: (id) => {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
    else clearTimeout(id);
  },
};

export interface SeekCoalescerOptions {
  /** Performs the seek (the store's `seek`). */
  seek(t: number): void;
  /** Current playback time (base of relative requests). */
  now(): number;
  /** Clamp a target to the round. */
  clamp(t: number): number;
  /** Identity of the current round: a target queued for another round is dropped. */
  scope?(): unknown;
  frames?: FrameScheduler;
}

export class SeekCoalescer {
  /** Coalescing on (default). Off = every request seeks at once (the old behaviour, for A/B runs). */
  enabled = true;
  /** Seeks applied by this coalescer (tests and the `scrub.trace` hook). */
  applied = 0;
  private pending: { t: number; scope: unknown } | null = null;
  private seekedThisFrame = false;
  private frameId = 0;
  private applying = false;
  private readonly frames: FrameScheduler;

  constructor(private readonly o: SeekCoalescerOptions) {
    this.frames = o.frames ?? rafScheduler;
  }

  /** The target waiting for the next frame, if any (the playhead shows it). */
  pendingTime(): number | undefined {
    return this.pending?.t;
  }

  /** True while this coalescer is inside its own seek call (to tell its seeks from foreign ones). */
  isApplying(): boolean {
    return this.applying;
  }

  /** Seek to t now, or at the next frame if a seek already ran in this one (latest wins). */
  push(t: number): void {
    const target = this.o.clamp(t);
    if (!this.enabled || (!this.seekedThisFrame && !this.pending)) {
      this.run(target);
      return;
    }
    this.pending = { t: target, scope: this.o.scope?.() };
    this.arm();
  }

  /** Relative push: from the pending target if there is one, else from the clock. */
  pushBy(dt: number): void {
    this.push(this.base() + dt);
  }

  /** Discrete seek (a click, a key press): cancels a pending target and seeks at once. */
  seekNow(t: number): void {
    this.pending = null;
    this.run(this.o.clamp(t));
  }

  /** Discrete relative seek, from the pending target if there is one. */
  seekNowBy(dt: number): void {
    this.seekNow(this.base() + dt);
  }

  /** Apply a pending target now (drag release). */
  flush(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.scope === this.o.scope?.()) this.run(p.t);
  }

  /** Drop a pending target. */
  cancel(): void {
    this.pending = null;
  }

  private base(): number {
    return this.pending?.t ?? this.o.now();
  }

  private run(t: number): void {
    this.seekedThisFrame = true;
    this.arm();
    this.applied++;
    this.applying = true;
    try {
      this.o.seek(t);
    } finally {
      this.applying = false;
    }
  }

  private arm(): void {
    if (!this.frameId) this.frameId = this.frames.request(this.onFrame);
  }

  private onFrame = (): void => {
    this.frameId = 0;
    this.seekedThisFrame = false;
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    if (p.scope === this.o.scope?.()) this.run(p.t); // re-arms: the next frame clears the mark
  };
}

function clampToRound(t: number): number {
  if (!Number.isFinite(t)) return 0;
  const d = usePlayback.getState().round?.duration ?? 0;
  return Math.max(0, d > 0 ? Math.min(t, d) : t);
}

/** The player UI's coalescer: timeline drag, held seek keys, frame steps, event jumps. */
export const uiSeek = new SeekCoalescer({
  seek: (t) => playback.seek(t),
  now: () => playbackClock.getTime(),
  clamp: clampToRound,
  scope: (): RoundData | null => usePlayback.getState().round,
});

// a seek from elsewhere (round load, launch options, another control) wins over a queued target
onSeek(() => {
  if (!uiSeek.isApplying()) uiSeek.cancel();
});

/** Display time for the playhead: the queued target while one waits, else the exact clock. */
export function displayTime(): number {
  return uiSeek.pendingTime() ?? playbackClock.getTime();
}

// ── e2e: seeks per animation frame ──

interface SeekTraceResult {
  frames: number;
  /** Every seek, from any source. */
  seeks: number;
  /** Seeks not made by `uiSeek` (round load, launch options, test hooks); included in `seeks`. */
  foreign: number;
  /** Most seeks between two animation frames. */
  maxPerFrame: number;
  /** Frames with 0, 1, 2, 3+ seeks. */
  histogram: [number, number, number, number];
}

let traceState: {
  frames: number;
  seeksInFrame: number;
  seeks: number;
  foreign: number;
  max: number;
  hist: number[];
  raf: number;
  off: () => void;
} | null = null;

function seekTrace(o: {
  start?: boolean;
  stop?: boolean;
  coalesce?: boolean;
}): SeekTraceResult | boolean | null {
  if (o.coalesce !== undefined) uiSeek.enabled = o.coalesce;
  if (o.start) {
    if (traceState) {
      cancelAnimationFrame(traceState.raf);
      traceState.off();
    }
    const st = {
      frames: 0,
      seeksInFrame: 0,
      seeks: 0,
      foreign: 0,
      max: 0,
      hist: [0, 0, 0, 0],
      raf: 0,
      off: onSeek(() => {
        st.seeks++;
        st.seeksInFrame++;
        if (!uiSeek.isApplying()) st.foreign++;
      }),
    };
    const frame = () => {
      st.raf = requestAnimationFrame(frame);
      st.frames++;
      st.max = Math.max(st.max, st.seeksInFrame);
      st.hist[Math.min(3, st.seeksInFrame)]++;
      st.seeksInFrame = 0;
    };
    st.raf = requestAnimationFrame(frame);
    traceState = st;
    return true;
  }
  if (o.stop) {
    const st = traceState;
    traceState = null;
    if (!st) return null;
    cancelAnimationFrame(st.raf);
    st.off();
    st.max = Math.max(st.max, st.seeksInFrame);
    return {
      frames: st.frames,
      seeks: st.seeks,
      foreign: st.foreign,
      maxPerFrame: st.max,
      histogram: st.hist as SeekTraceResult['histogram'],
    };
  }
  return uiSeek.enabled;
}

/** Registers `scrub.trace` ({ start } / { stop } / { coalesce }) while the control bar is mounted. */
export function registerSeekTestHook(): () => void {
  return registerTestHook('scrub.trace', seekTrace as unknown as () => unknown);
}
