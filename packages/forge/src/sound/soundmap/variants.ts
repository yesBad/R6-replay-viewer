/**
 * Resolved voices → recipe variants. Voices carry their container path; we rebuild the tree and expand:
 *   random/sequence → alternatives (one variant per child)
 *   switch          → the first (default) child only — e.g. footsteps on the default surface
 *   layer/group     → simultaneous: children are zipped (variant i = child_j.variant[i mod n_j])
 * Multiple Play actions of an event behave like a layer.
 */
import type { SoundLayer } from '@r6/shared';
import type { ContainerKind, SoundEventInfo, SoundVoiceInfo } from './provider';

interface Node {
  kind: ContainerKind | 'leaf';
  voice?: SoundVoiceInfo;
  children: Node[];
  byId: Map<number, Node>;
}

function node(kind: Node['kind'], voice?: SoundVoiceInfo): Node {
  return { kind, voice, children: [], byId: new Map() };
}

export function voiceToLayer(v: SoundVoiceInfo): SoundLayer {
  const layer: SoundLayer = {
    mediaId: v.mediaId,
    kind: v.kind,
    gainDb: round2(v.gainDb),
    pitchCents: Math.round(v.pitchCents),
    delayMs: Math.round(v.delayMs),
    loop: v.loop,
    channels: v.channels,
  };
  if (v.lpfHz !== undefined) layer.lpfHz = Math.round(v.lpfHz);
  if (v.durationSec !== undefined) layer.durationSec = round3(v.durationSec);
  if (v.rtpc?.length) layer.rtpc = v.rtpc;
  if (v.gainRandDb) layer.gainRandDb = v.gainRandDb;
  if (v.pitchRandCents) layer.pitchRandCents = v.pitchRandCents;
  return layer;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function buildTree(voices: SoundVoiceInfo[]): Node {
  const root = node('layer');
  for (const v of voices) {
    let cur = root;
    for (const c of v.path ?? []) {
      let next = cur.byId.get(c.id);
      if (!next) {
        next = node(c.kind);
        cur.byId.set(c.id, next);
        cur.children.push(next);
      }
      cur = next;
    }
    cur.children.push(node('leaf', v));
  }
  return root;
}

function expand(n: Node, max: number): SoundLayer[][] {
  if (n.kind === 'leaf') return n.voice ? [[voiceToLayer(n.voice)]] : [];
  const kids = n.children.map((c) => expand(c, max)).filter((v) => v.length > 0);
  if (!kids.length) return [];
  if (n.kind === 'random' || n.kind === 'sequence') {
    const out: SoundLayer[][] = [];
    for (const k of kids) for (const v of k) if (out.length < max) out.push(v);
    return out;
  }
  if (n.kind === 'switch') return kids[0];
  // layer / group: zip children
  const count = Math.min(max, Math.max(...kids.map((k) => k.length)));
  const out: SoundLayer[][] = [];
  for (let i = 0; i < count; i++) out.push(kids.flatMap((k) => k[i % k.length]));
  return out;
}

/** True when any voice sits under a random/sequence container (i.e. the event has alternatives). */
export function hasAlternatives(voices: SoundVoiceInfo[]): boolean {
  return voices.some((v) => v.path?.some((c) => c.kind === 'random' || c.kind === 'sequence'));
}

export function buildVariants(
  voices: SoundVoiceInfo[],
  max = 16,
): { variants: SoundLayer[][]; pick: 'random' | 'sequence' | 'first' } {
  const variants = expand(buildTree(voices), max);
  const sequence = voices.some((v) => v.path?.some((c) => c.kind === 'sequence'));
  return {
    variants,
    pick: variants.length > 1 ? (sequence ? 'sequence' : 'random') : 'first',
  };
}

/** Variants of an event: the model's own alternatives when it gave them, else the container expansion. */
export function eventToVariants(
  e: Pick<SoundEventInfo, 'voices' | 'variants' | 'pick'>,
  max = 16,
): { variants: SoundLayer[][]; pick: 'random' | 'sequence' | 'first' } {
  const given = e.variants?.filter((v) => v.length);
  if (!given?.length) return buildVariants(e.voices, max);
  const variants = given.slice(0, max).map((v) => v.map(voiceToLayer));
  const pick = variants.length < 2 ? 'first' : e.pick === 'sequence' ? 'sequence' : 'random';
  return { variants, pick };
}

/** True when the event plays one of several alternatives. */
export function eventHasAlternatives(e: Pick<SoundEventInfo, 'voices' | 'variants'>): boolean {
  return (e.variants?.filter((v) => v.length).length ?? 0) > 1 || hasAlternatives(e.voices);
}
