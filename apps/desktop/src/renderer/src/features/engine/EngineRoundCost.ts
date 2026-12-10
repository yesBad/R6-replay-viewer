/**
 * Unit 111: what a round change costs on the main thread, per `round` listener. The engine emits `round`
 * synchronously from the playback store subscription, so every system's round listener runs in one task (the
 * frame trace shows it as "outside tick"). Each listener is labelled with the system whose `init` registered it
 * (`engine` otherwise: a listener added outside an `init`) and timed when the event fans out; systems add
 * breakdowns of their listener (`roundPart`, part of its time) and the round work they run in later tasks
 * (`roundWork`, e.g. the characters' second view build once the round's models arrive).
 *
 * Test hook `engine.roundCost` → the last round change's `RoundCostReport`.
 */

export interface RoundCostEntry {
  /** System id that registered the listener, or the label of deferred work. */
  id: string;
  ms: number;
}

export interface RoundCostReport {
  /** `performance.now()` of the last `round` emit (0: none yet). */
  at: number;
  /** The listeners' own time in the emit's task, in call order. */
  listeners: RoundCostEntry[];
  /** Their sum. */
  totalMs: number;
  /** Named parts of the listeners' time (already counted in `listeners`). */
  parts: RoundCostEntry[];
  /** Round work the systems ran after the emit (later tasks), since the last emit. */
  after: (RoundCostEntry & { at: number })[];
}

const labels = new WeakMap<object, string>();
let current = 'engine';
const report: RoundCostReport = { at: 0, listeners: [], totalMs: 0, parts: [], after: [] };

/** Run a system's `init` with its listeners labelled `id`. */
export function withListenerLabel<T>(id: string, fn: () => T): T {
  const prev = current;
  current = id;
  try {
    return fn();
  } finally {
    current = prev;
  }
}

/** Label a listener as it subscribes (the system whose `init` is running, else `engine`). */
export function labelListener(fn: object): void {
  if (!labels.has(fn)) labels.set(fn, current);
}

/** Start a `round` fan-out: clears the last report. */
export function beginRoundCost(): void {
  report.at = performance.now();
  report.listeners = [];
  report.totalMs = 0;
  report.parts = [];
  report.after = [];
}

/** One listener of the current `round` fan-out took `ms`. */
export function recordRoundListener(fn: object, ms: number): void {
  report.listeners.push({ id: labels.get(fn) ?? 'engine', ms });
  report.totalMs += ms;
}

/** A named part of a round listener's time (inside the emit; not added to the total again). */
export function roundPart(id: string, ms: number): void {
  if (report.parts.length < 64) report.parts.push({ id, ms });
}

/** Round work a system ran after the emit (a later task), e.g. a rebuild once the round's assets arrived. */
export function roundWork(id: string, ms: number): void {
  // bounded: a long session without round changes keeps only the recent entries
  if (report.after.length >= 64) report.after.shift();
  // ms after the emit (before the first round: since the page started)
  report.after.push({ id, ms, at: performance.now() - report.at });
}

/**
 * Run `fn` in its own task after the next frame (a rAF, then a macrotask), so work a round change can defer
 * is not added to the round change's own task and frame. Without frames (hidden page, tests without rAF) it
 * runs after `fallbackMs`. Runs once.
 */
export function afterNextFrame(fn: () => void, fallbackMs = 250): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn();
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(run, 0));
  setTimeout(run, fallbackMs);
}

/** The last round change, rounded to 0.01 ms. */
export function roundCostReport(): RoundCostReport {
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    at: report.at,
    listeners: report.listeners.map((e) => ({ id: e.id, ms: r(e.ms) })),
    totalMs: r(report.totalMs),
    parts: report.parts.map((e) => ({ id: e.id, ms: r(e.ms) })),
    after: report.after.map((e) => ({ id: e.id, ms: r(e.ms), at: Math.round(e.at) })),
  };
}
