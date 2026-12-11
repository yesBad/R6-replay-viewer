/**
 * Input abstraction for the soundmap builder. The builder only sees banks → events → voices (already
 * resolved to media with channels/duration and the container path), so tests inject synthetic banks
 * and the real build adapts unit 14 (MediaIndex) + unit 16 (parseBank/resolveEvent) — see forgeProvider.ts.
 */
import type { MediaKind, PlugInfo, SoundCategory, SoundRtpc } from '@r6/shared';

/** Container kinds that shape variants (Wwise RanSeq / Switch / Layer; everything else groups). */
export type ContainerKind = 'random' | 'sequence' | 'switch' | 'layer' | 'group';

export interface SoundVoiceInfo {
  mediaId: number;
  kind: MediaKind;
  channels: number;
  durationSec?: number;
  gainDb: number;
  pitchCents: number;
  delayMs: number;
  loop: boolean;
  lpfHz?: number;
  /** Gunfire source plugin (0x03200802): its wav name (`S_W_NPC_Shot_Assault_AK12.L.wav`) when known. */
  plugin?: { id: number; name?: string };
  /** Containers from the Play target down to the voice (outermost first). */
  path?: { id: number; kind: ContainerKind }[];
  /** Unit 131: game-parameter curves (loop voices; `input` set for the parameters the viewer drives). */
  rtpc?: SoundRtpc[];
  /** Unit 148: Wwise randomizer ranges along the chain (dB / cents). */
  gainRandDb?: [number, number];
  pitchRandCents?: [number, number];
  /** Max distance (metres) of the voice's Wwise attenuation, when the model knows it. */
  maxDistance?: number;
}

export interface SoundEventInfo {
  id: number;
  name?: string;
  /** Every voice the event can play (all alternatives), for structural analysis. */
  voices: SoundVoiceInfo[];
  /**
   * Alternatives already resolved by the Wwise model (unit 16 `eventVariants`): each entry is played
   * together. When present it replaces the container-path expansion of `voices`.
   */
  variants?: SoundVoiceInfo[][];
  pick?: 'random' | 'sequence' | 'first';
}

export interface SoundBankRef {
  id: number;
  name?: string;
}

export interface SoundBankInfo extends SoundBankRef {
  events: SoundEventInfo[];
}

/** Tag overrides saved by the Sound Lab (`sound:saveTags`), keyed `event:<id>` | `media:<id>` | `bank:<id>`. */
export type SoundTags = Record<
  string,
  { category?: SoundCategory; weaponKey?: string; note?: string } | null
>;

/** A switch group an event's container tree passes through (unit 40: surface materials). */
export interface SoundSwitchInfo {
  groupId: number;
  /** State the default resolution took. */
  defaultState: number;
  /** States with a non-empty package, in container order (default included). */
  states: number[];
}

export interface SoundMapProvider {
  /** Every bank known to the install (names optional; the builder also names banks via FNV-1). */
  listBanks(): SoundBankRef[];
  /** Load + resolve one bank's events (undefined when it can't be read/parsed). */
  loadBank(id: number): Promise<SoundBankInfo | undefined>;
  /** Slice table of a PLUG media (automatic fire). */
  plugInfo(mediaId: number): Promise<PlugInfo | undefined>;
  /** Media lookup for `media:<id>` tags (kind/channels/duration). */
  media?(mediaId: number): { kind: MediaKind; channels: number; durationSec?: number } | undefined;
  tags?(): SoundTags;
  log?(msg: string): void;
  /** Switch groups of an event of a loaded bank (unit 40). */
  eventSwitches?(bankId: number, eventId: number): SoundSwitchInfo[];
  /** The event of a loaded bank resolved with these switch states (group id → state id) (unit 40). */
  resolveSwitched?(
    bankId: number,
    eventId: number,
    switches: Record<number, number>,
  ): SoundEventInfo | undefined;
}

/** Duration of the longest voice of an event (0 when unknown). */
export function eventDuration(e: SoundEventInfo): number {
  let d = 0;
  for (const v of e.voices) d = Math.max(d, (v.durationSec ?? 0) + v.delayMs / 1000);
  return d;
}

/** Synthetic provider over in-memory banks (tests, `cli soundmap --synthetic`). */
export function createStaticProvider(
  banks: SoundBankInfo[],
  opts: {
    plugs?: Record<number, PlugInfo>;
    tags?: SoundTags;
    media?: Record<number, { kind: MediaKind; channels: number; durationSec?: number }>;
    /** Event id → one switch group and the voices each state plays (the default state = the event's voices). */
    switched?: Record<
      number,
      { groupId: number; defaultState: number; states: Record<number, SoundVoiceInfo[]> }
    >;
  } = {},
): SoundMapProvider {
  const byId = new Map(banks.map((b) => [b.id, b]));
  return {
    listBanks: () => banks.map((b) => ({ id: b.id, name: b.name })),
    loadBank: async (id) => byId.get(id),
    plugInfo: async (id) => opts.plugs?.[id],
    media: (id) => {
      if (opts.media?.[id]) return opts.media[id];
      for (const b of banks)
        for (const e of b.events)
          for (const v of e.voices)
            if (v.mediaId === id) return { kind: v.kind, channels: v.channels, durationSec: v.durationSec };
      for (const sw of Object.values(opts.switched ?? {}))
        for (const vs of Object.values(sw.states))
          for (const v of vs)
            if (v.mediaId === id) return { kind: v.kind, channels: v.channels, durationSec: v.durationSec };
      return undefined;
    },
    tags: () => opts.tags ?? {},
    eventSwitches: (_bankId, eventId) => {
      const sw = opts.switched?.[eventId];
      if (!sw) return [];
      return [
        { groupId: sw.groupId, defaultState: sw.defaultState, states: Object.keys(sw.states).map(Number) },
      ];
    },
    resolveSwitched: (bankId, eventId, switches) => {
      const ev = byId.get(bankId)?.events.find((e) => e.id === eventId);
      const sw = opts.switched?.[eventId];
      if (!ev || !sw) return ev;
      const state = switches[sw.groupId];
      const voices = state === undefined ? ev.voices : sw.states[state];
      return voices ? { id: ev.id, name: ev.name, voices } : undefined;
    },
  };
}
