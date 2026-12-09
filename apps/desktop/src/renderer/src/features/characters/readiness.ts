/**
 * Operator readiness (unit 92): what the characters system reports to the loading screen while it loads a
 * round's operators, and the store the loading session reads it from. Pure (no three.js).
 *
 * A round's operators are ready when, for every operator it loads, the main process answered
 * `assets:ensureCharacters` (extracting what is missing), its manifest arrived and every GLB file it lists
 * finished (body, head, their LOD files, first-person arms, weapons), and the animation library is in. A
 * file or operator that failed counts as finished, but the load then ends **failed-soft** with a reason
 * ("2 operator models failed: THERMITE body, ASH (not extracted)"), never as a silent stand-in. What an
 * earlier round of the match already reported (an operator's failed files, a library the main process does
 * not have) is not reported as a failure again: the load ends done, with it as a `note`.
 *
 * Progress is monotonic: an operator counts 0 until its manifest arrives, then
 * MANIFEST_SHARE + (1 − MANIFEST_SHARE) × files done / files (a failed operator counts 1). The operators
 * (their mean) take MODELS_SHARE, the animation library the rest. Extraction in the main process is not in
 * here: the loading screen takes it from the job's own progress (stages.ts).
 */
import type { RoundData } from '@r6/shared';

export type CharacterLoadPhase = 'ensure' | 'models' | 'anims' | 'done';
export type AnimReadiness = 'pending' | 'ready' | 'unavailable';

export interface CharacterLoadSignal {
  /** The round this load is for: its `roundToken` (the loading session compares it with its own round's). */
  round: number;
  /** `failed`: finished with failures, an unavailable animation library or the safety cap. */
  state: 'loading' | 'done' | 'failed';
  /** ensure: waiting for the main process · models: manifests and GLB files · anims: the library. */
  phase: CharacterLoadPhase;
  /** Operators this round loads (the others were loaded by an earlier round). */
  heroes: number;
  /** GLB files finished (loaded or failed) / listed by the manifests that arrived so far. */
  files: { done: number; total: number };
  /** 0..1, never decreasing. */
  progress: number;
  anim: AnimReadiness;
  /** What failed, one entry per file or operator ("THERMITE body", "ASH (not extracted)"). */
  failures: string[];
  /** The failed-soft reason the loading screen shows. */
  error?: string;
  /** Done, but with what an earlier round already reported missing (the loading screen's note). */
  note?: string;
  startedAt: number;
  at: number;
}

const tokens = new WeakMap<object, number>();
let lastToken = 0;

/**
 * A number standing for `round` (the same one for the same object). The signal carries it instead of the
 * round, so the module store does not keep a replaced round's data alive.
 */
export function roundToken(round: object): number {
  let t = tokens.get(round);
  if (t === undefined) {
    t = ++lastToken;
    tokens.set(round, t);
  }
  return t;
}

export const MANIFEST_SHARE = 0.1;
export const MODELS_SHARE = 0.9;
/** Failed entries listed by name in the message; the rest are counted. */
const LIST_MAX = 3;

/** "2 operator models failed: A, B, C, +2 more; Animation library unavailable (reason)". */
export function failureMessage(
  models: readonly string[],
  anim?: string,
  capped?: string,
): string | undefined {
  const parts: string[] = [];
  if (capped) parts.push(capped);
  if (models.length) {
    const n = models.length;
    const list = models.slice(0, LIST_MAX).join(', ') + (n > LIST_MAX ? `, +${n - LIST_MAX} more` : '');
    parts.push(`${n} operator model${n === 1 ? '' : 's'} failed: ${list}`);
  }
  if (anim) parts.push(`Animation library unavailable (${anim})`);
  return parts.length ? parts.join('; ') : undefined;
}

/** Display name of each hero of a round (the replay's operator name, else its key, else the id). */
export function heroNames(round: RoundData | null | undefined): (hero: string) => string {
  const names = new Map<string, string>();
  for (const p of round?.players ?? []) {
    const h = p.operator.heroName;
    const name = p.operator.name || p.operator.key;
    if (h && name && !names.has(h)) names.set(h, name);
  }
  return (hero) => names.get(hero) ?? `operator ${hero}`;
}

interface HeroLoad {
  name: string;
  manifest: boolean;
  total: number;
  done: number;
  failed: boolean;
  /** Failure entries of this hero (files or the whole operator). */
  failures: string[];
}

export interface TrackerOptions {
  /** The round's `roundToken`. */
  round: number;
  /** Heroes this round loads. */
  heroes: readonly string[];
  name?: (hero: string) => string;
  /** Failures of this round's other heroes, recorded when an earlier round loaded them (a note, not a failure). */
  carried?: readonly string[];
  /** The animation library this round needs is already in. */
  animReady: boolean;
  /** An earlier round found the library unavailable, for this reason: not a failure again if it still is. */
  animKnownUnavailable?: string;
  now?: () => number;
  onChange?: (signal: CharacterLoadSignal) => void;
}

/**
 * One round's operator load (see the header). Once finished (or capped) its state and progress stay; files
 * and failures reported later are still recorded (the characters system remembers them per hero).
 */
export class CharacterLoadTracker {
  readonly round: number;
  readonly startedAt: number;
  /** Resolves once when everything finished (or the cap fired). */
  readonly finished: Promise<'done' | 'failed'>;
  private readonly heroes = new Map<string, HeroLoad>();
  private readonly carried: string[];
  private readonly animKnown?: string;
  private readonly now: () => number;
  private readonly onChange?: (signal: CharacterLoadSignal) => void;
  private ensuredFlag: boolean;
  private anim: AnimReadiness;
  private animReason?: string;
  private capped?: string;
  private best = 0;
  private result?: 'done' | 'failed';
  private resolve!: (r: 'done' | 'failed') => void;

  constructor(o: TrackerOptions) {
    this.round = o.round;
    this.now = o.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.onChange = o.onChange;
    this.startedAt = this.now();
    this.carried = [...(o.carried ?? [])];
    this.animKnown = o.animKnownUnavailable;
    const name = o.name ?? ((h: string) => `operator ${h}`);
    for (const h of o.heroes)
      this.heroes.set(h, { name: name(h), manifest: false, total: 0, done: 0, failed: false, failures: [] });
    this.ensuredFlag = this.heroes.size === 0;
    this.anim = o.animReady ? 'ready' : 'pending';
    this.finished = new Promise((r) => {
      this.resolve = r;
    });
    this.check();
  }

  get isFinished(): boolean {
    return this.result !== undefined;
  }

  get ensured(): boolean {
    return this.ensuredFlag;
  }

  get animPending(): boolean {
    return this.anim === 'pending';
  }

  /** Why the animation library is unavailable (undefined while pending or once in). */
  get animUnavailable(): string | undefined {
    return this.anim === 'unavailable' ? this.animReason : undefined;
  }

  /** The main process answered and every operator finished (loaded or failed). */
  get modelsSettled(): boolean {
    return this.ensuredFlag && [...this.heroes.values()].every((l) => this.heroDone(l));
  }

  /** `assets:ensureCharacters` answered: heroes without a ref (or all, on `error`) failed. */
  ensuredRefs(refs: Record<string, unknown> | undefined, error?: string): void {
    if (this.ensuredFlag) return;
    this.ensuredFlag = true;
    for (const [h, l] of this.heroes)
      if (error || !refs?.[h]) this.failHero(l, error ? `not loaded: ${error}` : 'not extracted');
    this.changed();
  }

  /** A hero's manifest arrived, listing `files` GLB files. */
  manifest(hero: string, files: number, name?: string): void {
    const l = this.heroes.get(hero);
    if (!l || l.failed || l.manifest) return;
    if (name) l.name = name;
    l.manifest = true;
    l.total = Math.max(0, files);
    this.changed();
  }

  /** One GLB file of a hero finished; `error` when it failed to load. */
  file(hero: string, what: string, error?: string): void {
    const l = this.heroes.get(hero);
    if (!l || l.failed) return;
    l.done++;
    if (error !== undefined) l.failures.push(`${l.name} ${what}`);
    this.changed();
  }

  /** The hero could not be loaded at all (manifest missing or unreadable, load error). */
  heroFailed(hero: string, reason: string): void {
    const l = this.heroes.get(hero);
    if (!l || l.failed) return;
    this.failHero(l, reason);
    this.changed();
  }

  /** Every hero not finished yet failed (the loader returned without reporting it). */
  settleAll(reason: string): void {
    if (this.result) return;
    let any = false;
    for (const l of this.heroes.values())
      if (!this.heroDone(l)) {
        this.failHero(l, reason);
        any = true;
      }
    if (any) this.changed();
  }

  /** The animation library is in (`ok`) or not, with the main process's reason. */
  animDone(ok: boolean, reason?: string): void {
    if (this.result || this.anim !== 'pending') return;
    this.anim = ok ? 'ready' : 'unavailable';
    this.animReason = ok ? undefined : (reason ?? 'unknown');
    this.changed();
  }

  /** The safety cap: finish now, failed-soft with `reason`. */
  cap(reason: string): void {
    if (this.result) return;
    this.capped = reason;
    this.changed();
  }

  /** Failure entries per hero this round loaded (empty when it loaded fully). */
  failuresByHero(): Map<string, string[]> {
    return new Map([...this.heroes].map(([h, l]) => [h, [...l.failures]]));
  }

  signal(): CharacterLoadSignal {
    let files = 0;
    let total = 0;
    let sum = 0;
    let settled = true;
    for (const l of this.heroes.values()) {
      files += l.done;
      total += l.total;
      sum += this.heroProgress(l);
      if (!this.heroDone(l)) settled = false;
    }
    const models = this.heroes.size ? sum / this.heroes.size : 1;
    const p = MODELS_SHARE * models + (1 - MODELS_SHARE) * (this.anim === 'pending' ? 0 : 1);
    this.best = Math.max(this.best, this.result ? 1 : Math.min(1, p));
    const failures = this.failures();
    const phase: CharacterLoadPhase = this.result
      ? 'done'
      : !this.ensuredFlag
        ? 'ensure'
        : !settled
          ? 'models'
          : this.anim === 'pending'
            ? 'anims'
            : 'done';
    const known = failureMessage(this.carried, this.anim === 'unavailable' ? this.animKnown : undefined);
    return {
      round: this.round,
      state: this.result === 'failed' ? 'failed' : this.result === 'done' ? 'done' : 'loading',
      phase,
      heroes: this.heroes.size,
      files: { done: files, total },
      progress: this.best,
      anim: this.anim,
      failures,
      error: this.result === 'failed' ? failureMessage(failures, this.animReason, this.capped) : undefined,
      note: this.result === 'done' && known ? `${known} (as in an earlier round)` : undefined,
      startedAt: this.startedAt,
      at: this.now(),
    };
  }

  /** Carried entries first, then this round's. */
  private failures(): string[] {
    return [...this.carried, ...this.ownFailures()];
  }

  private ownFailures(): string[] {
    return [...this.heroes.values()].flatMap((l) => l.failures);
  }

  private failHero(l: HeroLoad, reason: string): void {
    l.failed = true;
    l.failures.push(`${l.name} (${reason})`);
  }

  private heroDone(l: HeroLoad): boolean {
    return l.failed || (l.manifest && l.done >= l.total);
  }

  private heroProgress(l: HeroLoad): number {
    if (l.failed) return 1;
    if (!l.manifest) return 0;
    return MANIFEST_SHARE + (1 - MANIFEST_SHARE) * (l.total > 0 ? Math.min(1, l.done / l.total) : 1);
  }

  private check(): void {
    if (this.result) return;
    if (!this.capped && !(this.modelsSettled && this.anim !== 'pending')) return;
    // what an earlier round already reported is a note, not a new failure
    const failed =
      !!this.capped ||
      (this.anim === 'unavailable' && this.animKnown === undefined) ||
      this.ownFailures().length > 0;
    this.result = failed ? 'failed' : 'done';
    this.resolve(this.result);
  }

  private changed(): void {
    this.check();
    this.onChange?.(this.signal());
  }
}

// ── the current round's signal (read by the loading session) ──

let current: CharacterLoadSignal | null = null;

/** The characters system's report for the round it runs (null: no round). */
export function characterLoadSignal(): CharacterLoadSignal | null {
  return current;
}

export function setCharacterLoad(signal: CharacterLoadSignal | null): void {
  current = signal;
}
