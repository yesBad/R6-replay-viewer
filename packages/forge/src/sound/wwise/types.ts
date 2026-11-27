/**
 * Additive augmentation of the frozen `WwiseVoice` contract (packages/forge/src/contracts.ts) — new
 * optional fields only, declared here so the contract file stays untouched.
 */
import type { WwiseVoice } from '../../contracts';

/** Distance attenuation summary (from a HIRC Attenuation object). */
export interface WwiseAttenuation {
  id: number;
  /** Last point of the dry-volume curve (metres). */
  maxDistance: number;
  /**
   * Dry volume vs distance: [metres, dB]. Bank curves with dB scaling store `y ∈ [−1, 0]`, read as a
   * linear gain offset (gain = 1 + y; −1 = silence, clamped to −96 dB). Inferred from 7,680/7,706
   * curves ending at exactly −1.
   */
  volume: [number, number][];
  /** Low-pass vs distance [metres, 0..100], when the attenuation has an LPF curve. */
  lpf?: [number, number][];
  /** Spread vs distance [metres, 0..100]. */
  spread?: [number, number][];
  cone?: { inside: number; outside: number; outsideVolume: number };
}

declare module '../../contracts' {
  interface WwiseVoice {
    /** Leaf Sound (or MusicTrack) object id. */
    soundId?: number;
    /** Bank holding the leaf object. */
    bankId?: number;
    /** Codec source: v154 `cacheID` = first 4 bytes (LE) of the WEM `hash` chunk (streamed/prefetch key). */
    cacheId?: number;
    /** Declared in-memory size of the media (0 for streamed). */
    inMemSize?: number;
    /** High-pass (0..100), summed along the hierarchy. */
    hpf?: number;
    /** Random gain/pitch ranges summed along the hierarchy (dB / cents). */
    gainRandDb?: [number, number];
    pitchRandCents?: [number, number];
    /** Loop count when `loop` (0 = infinite). */
    loopCount?: number;
    attenuation?: WwiseAttenuation;
    /** Ubisoft gunfire plugin (0x03200802): wav name from the FxCustom params. */
    pluginName?: string;
    /**
     * Probability (0..1) that one trigger reaches this voice: product over random parents of
     * weight / sum of sibling weights, 1/n per sequence parent. Absent = 1 (always plays).
     */
    weight?: number;
  }
}

export type { WwiseVoice };
