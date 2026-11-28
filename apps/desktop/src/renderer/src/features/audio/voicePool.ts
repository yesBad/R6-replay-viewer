/**
 * Voice caps and priority stealing (unit 29). Pure bookkeeping: the engine owns the WebAudio nodes and
 * calls `admit` before creating a voice; the pool answers which voices must be stolen (faded out) or
 * whether the candidate is rejected.
 *
 * Caps apply narrowest first: per source (e.g. 3 gunshots per shooter, 1 footstep per player), per
 * group (gunshots, footsteps, explosions, loops, ui), per bus, then global. In a full group the victim
 * is the lowest effective priority, oldest first; the candidate steals when its priority is ≥ the
 * victim's (newest wins ties), otherwise it is rejected.
 */
import type { SoundBus, SoundCueKind } from '@r6/shared';

export type VoiceGroup =
  | 'gunshot'
  | 'footstep'
  | 'explosion'
  | 'loop'
  | 'ui'
  | 'voice'
  // unit 40: surface impacts (per target), destruction + melee (per object / player)
  | 'impact'
  | 'destruction'
  | 'other';

export interface VoiceCaps {
  global: number;
  bus: Partial<Record<SoundBus, number>>;
  group: Partial<Record<VoiceGroup, number>>;
  perSource: Partial<Record<VoiceGroup, number>>;
}

export const DEFAULT_CAPS: VoiceCaps = {
  global: 64,
  bus: { weapons: 28, foley: 16, gadgets: 20, ui: 6, ambience: 4, voice: 8, music: 2 },
  group: { gunshot: 24, footstep: 12, explosion: 8, loop: 16, ui: 4, voice: 8, impact: 8, destruction: 10 },
  perSource: { gunshot: 3, footstep: 1, loop: 4, voice: 2, impact: 2, destruction: 3 },
};

export interface PoolVoice {
  bus: SoundBus;
  group: VoiceGroup;
  /** Emitter key (player / entity) for per-source caps. */
  source?: string;
  priority: number;
  /** Start order (monotonic) for oldest-first stealing. */
  seq: number;
}

export interface VoiceCandidate {
  bus: SoundBus;
  group: VoiceGroup;
  source?: string;
  priority: number;
}

export type AdmitResult<V> = { ok: true; steal: V[] } | { ok: false; cap: string; blocker?: V };

export function groupFor(kind: SoundCueKind, bus: SoundBus): VoiceGroup {
  switch (kind) {
    case 'shot':
    case 'burstEnd':
      return 'gunshot';
    case 'footstep':
      return 'footstep';
    case 'explosion':
      return 'explosion';
    case 'impact':
      return 'impact';
    case 'melee':
    case 'destruction':
      return 'destruction';
    case 'loopStart':
    case 'loopStop':
      return 'loop';
    case 'ui':
    case 'kill':
    case 'headshot':
    case 'round':
      return 'ui';
    default:
      return bus === 'voice' ? 'voice' : bus === 'ui' ? 'ui' : 'other';
  }
}

interface CapRule<V> {
  key: string;
  cap: number;
  match(v: V): boolean;
}

export class VoicePool<V extends PoolVoice> {
  readonly voices = new Set<V>();
  steals = 0;
  rejects = 0;
  peak = 0;

  constructor(public caps: VoiceCaps = DEFAULT_CAPS) {}

  get size(): number {
    return this.voices.size;
  }

  private rules(c: VoiceCandidate): CapRule<V>[] {
    const out: CapRule<V>[] = [];
    const ps = this.caps.perSource[c.group];
    if (ps !== undefined && c.source !== undefined) {
      out.push({
        key: `source:${c.group}:${c.source}`,
        cap: ps,
        match: (v) => v.group === c.group && v.source === c.source,
      });
    }
    const g = this.caps.group[c.group];
    if (g !== undefined) out.push({ key: `group:${c.group}`, cap: g, match: (v) => v.group === c.group });
    const b = this.caps.bus[c.bus];
    if (b !== undefined) out.push({ key: `bus:${c.bus}`, cap: b, match: (v) => v.bus === c.bus });
    out.push({ key: 'global', cap: this.caps.global, match: () => true });
    return out;
  }

  /** Decide whether `c` may play; does not modify the pool (call `add` + stop the stolen voices). */
  admit(c: VoiceCandidate): AdmitResult<V> {
    const steal: V[] = [];
    const stolen = new Set<V>();
    for (const rule of this.rules(c)) {
      if (rule.cap <= 0) return { ok: false, cap: rule.key };
      const members: V[] = [];
      for (const v of this.voices) if (!stolen.has(v) && rule.match(v)) members.push(v);
      if (members.length < rule.cap) continue;
      members.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      const need = members.length - rule.cap + 1;
      for (let i = 0; i < need; i++) {
        const victim = members[i];
        if (victim.priority > c.priority) return { ok: false, cap: rule.key, blocker: victim };
        steal.push(victim);
        stolen.add(victim);
      }
    }
    return { ok: true, steal };
  }

  add(v: V): void {
    this.voices.add(v);
    if (this.voices.size > this.peak) this.peak = this.voices.size;
  }

  remove(v: V): boolean {
    return this.voices.delete(v);
  }

  countBy<K extends string>(key: (v: V) => K): Partial<Record<K, number>> {
    const out: Partial<Record<K, number>> = {};
    for (const v of this.voices) {
      const k = key(v);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  }
}
