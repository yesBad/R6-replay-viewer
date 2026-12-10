/**
 * Warm window selection (unit 95): which media to decode before the cues at `t` may play — the loops
 * sounding at t (they restart at an offset right away), then the one-shots due in [t, t + ahead], nearest
 * first, in the variant the scheduler will pick (`CueTimeline.variants`). `head` is the part needed in
 * the first instants (loops + cues within `head` s): cues resume after a seek once it is decoded.
 * PLUG recipes without inline slices also need their slice table (`plugs`; `headPlugs` for the head).
 */
import type { SoundCue, SoundMap, SoundRecipe } from '@r6/shared';
import type { CueTimeline } from './cueTimeline';
import { liveLayers } from './loopRtpc';
import { mediaUrl } from './media';

export interface WarmOptions {
  /** Timeline seconds after t. */
  ahead: number;
  /** Timeline seconds after t that form the head. */
  head: number;
  /** Max distinct media URLs. */
  max: number;
  /** Whether the cue would play now (speed policy, muted buses). */
  allowed(cue: SoundCue, recipe: SoundRecipe): boolean;
}

export interface WarmSelection {
  /** Distinct media URLs, loops first, then by cue time. */
  urls: string[];
  /** The URLs needed by the first instants (loops at t, cues within `head`). */
  head: string[];
  /** PLUG media ids whose slice table comes from r6snd://plug/<id>.json (cues that fit the window). */
  plugs: number[];
  /** The ones of `plugs` the head needs. */
  headPlugs: number[];
  /** Cues covered (loops included). */
  cues: number;
}

export function selectWarm(tl: CueTimeline, map: SoundMap, t: number, o: WarmOptions): WarmSelection {
  const seen = new Set<string>();
  const urls: string[] = [];
  const head: string[] = [];
  const plugs: number[] = [];
  const headPlugs: number[] = [];
  let cues = 0;
  const add = (i: number, isHead: boolean): boolean => {
    const cue = tl.cues[i];
    if (cue.kind === 'loopStop') return true;
    const r = map.recipes[cue.recipe];
    if (!r?.variants.length || !o.allowed(cue, r)) return true;
    const picked = r.variants[Math.min(tl.variants[i], r.variants.length - 1)] ?? r.variants[0] ?? [];
    const layers = liveLayers(picked, cue.kind === 'loopStart');
    let fits = true;
    for (const l of layers) {
      const u = mediaUrl(l.mediaId, l.kind);
      if (seen.has(u)) continue;
      if (urls.length >= o.max) {
        fits = false;
        break;
      }
      seen.add(u);
      urls.push(u);
      if (isHead) head.push(u);
    }
    if (!fits) return false;
    const plug = r.plug && !r.plug.slices?.length ? r.plug.mediaId : undefined;
    if (plug !== undefined && !plugs.includes(plug)) plugs.push(plug);
    if (plug !== undefined && isHead && !headPlugs.includes(plug)) headPlugs.push(plug);
    cues++;
    return true;
  };
  const out = () => ({ urls, head, plugs, headPlugs, cues });
  for (const span of tl.activeLoopsAt(t)) if (!add(span.start, true)) return out();
  const end = t + Math.max(0, o.ahead);
  const headEnd = t + Math.max(0, o.head);
  for (let i = tl.lowerBound(t); i < tl.length && tl.cues[i].t <= end; i++) {
    if (!add(i, tl.cues[i].t <= headEnd)) break;
  }
  return out();
}
