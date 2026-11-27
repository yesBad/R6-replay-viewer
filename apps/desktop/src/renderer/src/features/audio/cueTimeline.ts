/**
 * Prepared cue list for the scheduler (unit 29): time-sorted cues, a deterministic variant choice per
 * cue (so prefetch fetches exactly what will play, and seeking replays the same variant), loop spans
 * (loopStart ↔ loopStop by loopKey) and the scheduling / prefetch cursors.
 */
import type { SoundCue, SoundMap, SoundRecipe } from '@r6/shared';

export interface LoopSpan {
  key: string;
  /** Index of the loopStart cue. */
  start: number;
  startT: number;
  /** loopStop time (Infinity = until the round ends). */
  stopT: number;
}

function hash32(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x6d2b79f5, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  return h >>> 0;
}

function strHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Variant index for the `ordinal`-th play of `recipe` (cue `index`); avoids immediate repeats. */
export function pickVariant(recipe: SoundRecipe, index: number, ordinal: number, last: number): number {
  const n = recipe.variants.length;
  if (n <= 1) return 0;
  if (recipe.pick === 'first') return 0;
  if (recipe.pick === 'sequence') return ordinal % n;
  let v = hash32(index, strHash(recipe.id)) % n;
  if (v === last) v = (v + 1) % n;
  return v;
}

/** Emitter part of a loop key (entity / player), shared by a loopStart and its loopStop. */
function emitterKey(cue: SoundCue): string {
  return String(cue.followEntity ?? cue.entityId ?? cue.followPlayer ?? cue.playerIndex ?? '*');
}

/**
 * Pairing key of a loopStart: its `loopKey`, else recipe + emitter. Never index-based, so a start and
 * its stop always resolve to the same key.
 */
export function loopKeyOf(cue: SoundCue): string {
  return cue.loopKey ?? `${cue.recipe}#${emitterKey(cue)}`;
}

export class CueTimeline {
  readonly cues: SoundCue[];
  readonly variants: Uint16Array;
  readonly loops: LoopSpan[] = [];
  /** loopStart cue index → span. */
  readonly loopByStart = new Map<number, LoopSpan>();
  /** loopStart / loopStop cue index → resolved pairing key. */
  readonly loopKeyAt = new Map<number, string>();
  cursor = 0;
  prefetchCursor = 0;

  constructor(cues: SoundCue[], map: SoundMap) {
    const finite = cues.filter((c) => Number.isFinite(c.t));
    let sorted = true;
    for (let i = 1; i < finite.length; i++) {
      if (finite[i].t < finite[i - 1].t) {
        sorted = false;
        break;
      }
    }
    this.cues = sorted ? finite : finite.sort((a, b) => a.t - b.t);
    this.variants = new Uint16Array(this.cues.length);
    const ordinals = new Map<string, number>();
    const lastPick = new Map<string, number>();
    const open = new Map<string, LoopSpan>();
    for (let i = 0; i < this.cues.length; i++) {
      const c = this.cues[i];
      const r = map.recipes[c.recipe];
      if (r) {
        const ord = ordinals.get(c.recipe) ?? 0;
        ordinals.set(c.recipe, ord + 1);
        const v = pickVariant(r, i, ord, lastPick.get(c.recipe) ?? -1);
        lastPick.set(c.recipe, v);
        this.variants[i] = v;
      }
      if (c.kind === 'loopStart') {
        const key = loopKeyOf(c);
        const prev = open.get(key);
        if (prev) prev.stopT = c.t;
        const span: LoopSpan = { key, start: i, startT: c.t, stopT: Number.POSITIVE_INFINITY };
        open.set(key, span);
        this.loops.push(span);
        this.loopByStart.set(i, span);
        this.loopKeyAt.set(i, key);
      } else if (c.kind === 'loopStop') {
        // exact key first; without a loopKey a stop may name a different (Stop_…) recipe, so fall
        // back to the most recent open loop of the same emitter
        let key: string | undefined = loopKeyOf(c);
        if (!open.has(key) && c.loopKey === undefined) {
          const em = `#${emitterKey(c)}`;
          key = undefined;
          for (const k of open.keys()) if (k.endsWith(em)) key = k;
        }
        const span = key !== undefined ? open.get(key) : undefined;
        if (span && key !== undefined) {
          span.stopT = c.t;
          open.delete(key);
          this.loopKeyAt.set(i, key);
        }
      }
    }
  }

  get length(): number {
    return this.cues.length;
  }

  /** First index with cue.t ≥ t. */
  lowerBound(t: number): number {
    let lo = 0;
    let hi = this.cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Re-arm both cursors at t (cues before t are never played after a seek). */
  rearm(t: number): void {
    this.cursor = this.lowerBound(t);
    this.prefetchCursor = this.cursor;
  }

  /** Loops that are sounding at t but started before it (restarted at an offset after a seek). */
  activeLoopsAt(t: number): LoopSpan[] {
    return this.loops.filter((s) => s.startT < t && s.stopT > t);
  }
}
