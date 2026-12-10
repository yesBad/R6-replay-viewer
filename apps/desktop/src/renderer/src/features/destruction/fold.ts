/**
 * Destruction state fold (unit 35; pure, no GL).
 *
 * The state of every breakable at time `now` is the fold of all its `destruction` events with `t <= now`
 * (contracts/destruction.ts), so it never depends on how playback got there:
 *  - forward (playing, or a forward seek) applies the events in (last, now] incrementally;
 *  - backward re-folds only the subjects that had events in (now, last], from scratch up to `now`.
 * Each call returns the subjects whose state changed, which is what the renderer re-uploads.
 *
 * Subjects are map breakables (index = BreakableIndex object index) followed by replay-entity breakables
 * that are not in the map (map barricades placed as entities, unit 04 misc `barricade`).
 *
 * Rules (per subject): `hole` appends a hole (procedural surfaces only; broken subjects ignore it); a hole
 * that covers the whole surface removes it; `break` without `pieces` breaks the whole object, with
 * `pieces` only those pieces (the intact visual is then replaced by its pieces, unbroken ones at rest);
 * `damage` only counts; `repair` resets everything.
 */
import type { DestructionCause, DestructionEvent, Vec3 } from '@r6/shared';

export interface FoldSubject {
  procedural: boolean;
  /** Number of pre-fractured pieces. */
  pieces: number;
  /** Whether one hole (centre, radius) covers the whole surface (procedural subjects). */
  covers?(pos: Vec3, radius: number): boolean;
}

/** A destruction event resolved to its subject. */
export interface ResolvedEvent {
  t: number;
  subject: number;
  action: DestructionEvent['action'];
  pos?: Vec3;
  dir?: Vec3;
  radius?: number;
  pieces?: number[];
  cause?: DestructionCause;
  /** Unit 134: soot this hole leaves around it, 0..1 (./edges.ts `holeScorch`). */
  scorch?: number;
  player?: number;
  /** Derived from other replay data (e.g. a barricade's despawn), not a decoded destruction event. */
  synthetic?: boolean;
}

export interface HoleRec {
  t: number;
  pos: Vec3;
  radius: number;
  dir?: Vec3;
  cause?: DestructionCause;
  /** Unit 134: soot strength, 0..1. */
  scorch?: number;
}

export interface SubjectState {
  /** Whole object broken. */
  broken: boolean;
  /** Time of the whole-object break (NaN while intact). */
  tBreak: number;
  cause?: DestructionCause;
  /** Impact centre / direction of the break, when known. */
  pos?: Vec3;
  dir?: Vec3;
  radius?: number;
  /** Per-piece break times (NaN = not broken); null until a per-piece break. */
  pieceT: Float64Array | null;
  holes: HoleRec[];
  /** A hole covered the whole surface. */
  removed: boolean;
  tRemoved: number;
  /** `damage` events so far. */
  hits: number;
  /** Hole events ignored (non-procedural subject). */
  ignoredHoles: number;
  /** Bumped on every change (renderer caches key on it). */
  version: number;
}

export function freshState(): SubjectState {
  return {
    broken: false,
    tBreak: Number.NaN,
    pieceT: null,
    holes: [],
    removed: false,
    tRemoved: Number.NaN,
    hits: 0,
    ignoredHoles: 0,
    version: 0,
  };
}

function resetState(s: SubjectState): void {
  const v = s.version + 1;
  // optional fields are absent from a fresh state: drop them, or a re-fold would inherit them
  delete s.cause;
  delete s.pos;
  delete s.dir;
  delete s.radius;
  Object.assign(s, freshState());
  s.version = v;
}

/** What is drawn for a subject in a given state. */
export function intactVisible(s: SubjectState): boolean {
  return !s.broken && !s.removed && s.pieceT === null;
}

/**
 * Break time of piece `i` (NaN = shown at rest), or null when the pieces are not shown (intact object,
 * or a surface removed by holes).
 */
export function pieceBreakTime(s: SubjectState, i: number): number | null {
  if (intactVisible(s)) return null;
  const own = s.pieceT ? s.pieceT[i] : Number.NaN;
  if (s.broken) return Number.isNaN(own) ? s.tBreak : Math.min(own, s.tBreak);
  if (s.pieceT) return own;
  return null; // removed by holes: nothing left
}

export class DestructionFold {
  readonly states: SubjectState[];
  /** Events, stably sorted by time. */
  readonly events: ResolvedEvent[];
  /** Events per subject (indices into `events`, ascending). */
  private bySubject: number[][];
  /** Number of events applied (events[0..cursor) have t <= time). */
  private cursor = 0;
  private time = Number.NEGATIVE_INFINITY;

  constructor(
    readonly subjects: FoldSubject[],
    events: ResolvedEvent[],
  ) {
    this.events = events
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => Number.isFinite(e.t) && e.subject >= 0 && e.subject < subjects.length)
      .sort((a, b) => a.e.t - b.e.t || a.i - b.i)
      .map(({ e }) => e);
    this.states = subjects.map(() => freshState());
    this.bySubject = subjects.map(() => []);
    this.events.forEach((e, i) => {
      this.bySubject[e.subject].push(i);
    });
  }

  get appliedTime(): number {
    return this.time;
  }

  /** Events with t <= `appliedTime`. */
  get appliedCount(): number {
    return this.cursor;
  }

  /** Fold to time `t`; returns the subjects whose state changed. */
  seek(t: number): Set<number> {
    const changed = new Set<number>();
    if (!(t >= this.time)) {
      // rewind: re-fold the subjects touched by events in (t, time]
      const touched = new Set<number>();
      let c = this.cursor;
      while (c > 0 && this.events[c - 1].t > t) {
        c--;
        touched.add(this.events[c].subject);
      }
      this.cursor = c;
      for (const s of touched) {
        resetState(this.states[s]);
        for (const i of this.bySubject[s]) {
          if (i >= c) break;
          this.apply(this.events[i]);
        }
        changed.add(s);
      }
    }
    while (this.cursor < this.events.length && this.events[this.cursor].t <= t) {
      const e = this.events[this.cursor++];
      if (this.apply(e)) changed.add(e.subject);
    }
    this.time = t;
    return changed;
  }

  /** Apply one event; returns whether the state changed. */
  private apply(e: ResolvedEvent): boolean {
    const s = this.states[e.subject];
    const sub = this.subjects[e.subject];
    switch (e.action) {
      case 'hole': {
        if (s.broken || s.removed) return false;
        if (!sub.procedural) {
          s.ignoredHoles++;
          return false;
        }
        const r = e.radius;
        if (!e.pos || !(typeof r === 'number' && r > 0)) return false;
        const hole: HoleRec = { t: e.t, pos: e.pos, radius: r, dir: e.dir, cause: e.cause };
        if (e.scorch) hole.scorch = e.scorch;
        s.holes.push(hole);
        if (sub.covers?.(e.pos, r)) {
          s.removed = true;
          s.tRemoved = e.t;
        }
        s.version++;
        return true;
      }
      case 'break': {
        if (s.broken) return false;
        const list = (e.pieces ?? []).filter((p) => Number.isInteger(p) && p >= 0 && p < sub.pieces);
        // unit 33: piece indices past the map's piece count are ignored; a break naming only such pieces
        // changes nothing we can show (the whole object breaks once every known piece has)
        if (e.pieces?.length && !list.length) return false;
        if (list.length && list.length < sub.pieces) {
          if (!s.pieceT) s.pieceT = new Float64Array(sub.pieces).fill(Number.NaN);
          let any = false;
          for (const p of list) {
            if (Number.isNaN(s.pieceT[p])) {
              s.pieceT[p] = e.t;
              any = true;
            }
          }
          if (!any) return false;
          if (s.pieceT.every((x) => !Number.isNaN(x))) {
            s.broken = true;
            s.tBreak = e.t;
          }
          if (s.cause === undefined) s.cause = e.cause;
          s.pos ??= e.pos;
          s.dir ??= e.dir;
        } else {
          s.broken = true;
          s.tBreak = e.t;
          s.cause = e.cause;
          s.pos = e.pos;
          s.dir = e.dir;
          s.radius = e.radius;
        }
        s.version++;
        return true;
      }
      case 'repair': {
        const was = s.broken || s.removed || s.pieceT !== null || s.holes.length > 0;
        resetState(s);
        return was;
      }
      case 'damage':
        s.hits++;
        return false;
      default:
        return false;
    }
  }
}

/** Number of entries of a time-sorted list with t <= now (binary search). */
export function countUpTo(times: ArrayLike<number>, now: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= now) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
