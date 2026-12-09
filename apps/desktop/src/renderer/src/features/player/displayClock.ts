/**
 * Display time for the timeline at frame rate, without React (unit 100). The store publishes `time` at
 * 10 Hz for the rest of the UI; the playhead, the progress fill and the elapsed readout instead read the
 * exact clock (or the queued drag target, ./seekCoalescer.ts) once per animation frame and write the DOM
 * through refs.
 *
 * One shared rAF loop runs only while something moves the time on its own: playing or dragging. Paused,
 * a seek updates the store synchronously and the store subscription pushes the new time, so nothing runs
 * per frame. Listeners are called only when the time changed.
 */
import { usePlayback } from '../playback/store';
import { displayTime } from './seekCoalescer';

type Listener = (t: number) => void;

const listeners = new Map<Listener, { last: number }>();
let raf = 0;
let unsubStore: (() => void) | null = null;

function emit(): void {
  const t = displayTime();
  for (const [cb, st] of listeners) {
    if (st.last === t) continue;
    st.last = t;
    try {
      cb(t);
    } catch (e) {
      console.error('[displayClock] listener', e);
    }
  }
}

function live(): boolean {
  const s = usePlayback.getState();
  return s.playing || s.scrubbing;
}

function frame(): void {
  raf = 0;
  emit();
  if (live() && listeners.size) raf = requestAnimationFrame(frame);
}

function sync(): void {
  emit();
  if (live() && listeners.size && !raf) raf = requestAnimationFrame(frame);
}

/** Calls `cb(t)` now and whenever the display time changes (at most once per frame). */
export function onDisplayTime(cb: Listener): () => void {
  listeners.set(cb, { last: Number.NaN });
  if (!unsubStore) unsubStore = usePlayback.subscribe(sync);
  sync();
  return () => {
    listeners.delete(cb);
    if (listeners.size) return;
    unsubStore?.();
    unsubStore = null;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };
}

/** Re-run the listeners now (a new target was queued while paused, or a layout input changed). */
export function pokeDisplayTime(force = false): void {
  if (force) for (const st of listeners.values()) st.last = Number.NaN;
  sync();
}
