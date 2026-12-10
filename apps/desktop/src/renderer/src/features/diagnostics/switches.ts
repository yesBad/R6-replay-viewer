/**
 * Unit 124: engine switches set through `engine.experiment(…)` since the last `reset` (the report lists them as
 * "Changed switches"). Recorded on the experiment call only (rare: e2e, dev hooks, R6_EXPERIMENT), never per frame.
 * Dependency-free so the engine can import it.
 */
const overrides = new Map<string, string>();

function short(v: unknown): string {
  let s: string;
  try {
    s = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
  } catch {
    s = String(v);
  }
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

/** Call at the top of `Engine.experiment(o)`. */
export function noteExperiment(o: Record<string, unknown>): void {
  if (o.reset) overrides.clear();
  for (const [k, v] of Object.entries(o)) if (k !== 'reset') overrides.set(k, short(v));
}

/** `experiment.<key>=<value>` per switch set since the last reset. */
export function experimentOverrides(): string[] {
  return [...overrides].map(([k, v]) => `experiment.${k}=${v}`);
}
