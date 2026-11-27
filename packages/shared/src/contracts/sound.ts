/**
 * Sound contracts. Media are served by main via `r6snd://`:
 *   r6snd://media/<mediaId>.ogg   Wwise Vorbis → Ogg
 *   r6snd://media/<mediaId>.wav   PCM (and PLUG pcm)
 *   r6snd://plug/<mediaId>.json   PLUG slice table (PlugInfo)
 * The SoundMap (category → recipes) is built by @r6/forge and fetched via `assets:getSoundMap`.
 */
import type { U64, Vec3 } from './common';

export type MediaKind = 'vorbis' | 'pcm' | 'plug';

export interface MediaRef {
  id: number; // Wwise media id (sourceID)
  hash32?: number; // first 4 bytes of the WEM `hash` chunk (== cacheID for streamed sources)
  kind: MediaKind;
  source: 'inmemory' | 'prefetch' | 'stream';
  forge: string; // forge file name
  offset: number;
  length: number;
  channels: number;
  rate: number;
  samples?: number;
}

export interface PlugSlice {
  start: number; // sample frame
  end: number;
  kind: 'shot' | 'tail';
}

export interface PlugInfo {
  mediaId: number;
  channels: number;
  rate: number;
  samples: number;
  slices: PlugSlice[];
}

export type SoundBus = 'weapons' | 'foley' | 'gadgets' | 'ui' | 'ambience' | 'voice' | 'music';

export interface SoundLayer {
  mediaId: number;
  kind: MediaKind;
  gainDb: number;
  pitchCents: number;
  delayMs: number;
  loop: boolean;
  lpfHz?: number;
  channels?: number;
  durationSec?: number;
}

export interface SoundRecipe {
  id: string;
  /** Each variant is a set of simultaneous layers; one variant is picked per play. */
  variants: SoundLayer[][];
  pick: 'random' | 'sequence' | 'first';
  bus: SoundBus;
  /** 0..100, higher wins voice stealing. */
  priority: number;
  spatial: boolean;
  /** Distance attenuation (metres → dB); undefined = engine default for the bus. */
  attenuation?: { maxDistance: number; curve?: [number, number][] };
  /** Present for automatic-weapon PLUG recipes. */
  plug?: { mediaId: number; slices: PlugSlice[]; rate: number };
  /** Provenance for debugging/tagging. */
  source?: {
    bankId?: number;
    bankName?: string;
    eventId?: number;
    eventName?: string;
    /** Which soundmap rule produced the recipe (e.g. `named`, `structure:npc-auto`, `fallback`, `tag`). */
    rule?: string;
    /** How sure the rule is (named events = high; structural guesses = medium/low). */
    confidence?: 'high' | 'medium' | 'low';
  };
  /** Primary category (for weapon recipes: `shot.generic` / `reload.generic`). */
  category?: SoundCategory;
  /** Human-readable label for the Sound Lab. */
  label?: string;
}

export type SoundCategory =
  | 'ui.click'
  | 'ui.hover'
  | 'ui.back'
  | 'round.start'
  | 'round.end'
  | 'round.countdownBeep'
  | 'round.win'
  | 'round.loss'
  | 'kill.confirm'
  | 'kill.headshot'
  | 'player.death'
  | 'player.dbno'
  | 'damage.npc'
  | 'damage.player'
  | 'footstep.walk'
  | 'footstep.run'
  | 'footstep.crouch'
  | 'footstep.prone'
  | 'footstep.land'
  | 'drone.engine'
  | 'drone.jump'
  | 'drone.land'
  | 'defuser.plantStart'
  | 'defuser.planted'
  | 'defuser.disableStart'
  | 'defuser.disabled'
  | 'defuser.beep'
  | 'explosion.frag'
  | 'explosion.breach'
  | 'explosion.c4'
  | 'explosion.claymore'
  | 'explosion.generic'
  | 'gadget.throw'
  | 'gadget.deploy'
  | 'gadget.destroy'
  | 'reload.generic'
  | 'shot.generic'
  | 'bullet.impact'
  | 'ambience.map';

export interface WeaponSound {
  weaponKey: string;
  bankId?: number;
  bankName?: string;
  npc: { single?: string; auto?: string; silencedSingle?: string; silencedAuto?: string };
  player?: { single?: string; auto?: string; silencedSingle?: string; silencedAuto?: string };
  reload?: string[];
  /** Fire cadence in seconds between shots, if known (PLUG slice spacing). */
  cadence?: number;
  /** In-game display name (e.g. `R4-C`). */
  name?: string;
  /** Weapon class from the bank name (`Assault`, `SMG`, `LMG`, `Marksmen`, `Pistol`, …). */
  weaponClass?: string;
  /** Curated name → bank mapping confidence. */
  confidence?: 'high' | 'medium' | 'low';
}

/** Build report of the soundmap (unit 17). */
export interface SoundMapStats {
  banks: { total: number; loaded: number; weapon: number };
  /** Weapon banks by class, from bank names alone (`BNK_S_W_<Class>_<Weapon>`). */
  weaponBanksByName: Record<string, number>;
  /** Structure classification over loaded weapon banks. */
  weaponBanks: {
    loaded: number;
    /** Banks with an identifiable 3P fire event (single or auto). */
    classified: number;
    npcSingle: number;
    npcAuto: number;
    npcSilenced: number;
    player: number;
    reload: number;
    unclassified: string[];
  };
  categories: { covered: number; total: number; missing: SoundCategory[] };
  recipes: number;
}

export interface SoundMap {
  version: 1;
  builtAt: string;
  recipes: Record<string, SoundRecipe>;
  weapons: Record<string, WeaponSound>;
  /** Replay weapon hash (decimal string) → weaponKey. */
  weaponHashToKey: Record<U64, string>;
  /** Weapon display name (lower-case) → weaponKey. */
  weaponNameToKey: Record<string, string>;
  categories: Partial<Record<SoundCategory, string[]>>;
  /** Map key (lower snake, e.g. `clubhouse`) → `ambience.map` recipe id. */
  ambienceByMap?: Record<string, string>;
  stats?: SoundMapStats;
}

export type SoundCueKind =
  | 'shot'
  | 'burstEnd'
  | 'reload'
  | 'kill'
  | 'headshot'
  | 'dbno'
  | 'damage'
  | 'footstep'
  | 'gadget'
  | 'explosion'
  | 'loopStart'
  | 'loopStop'
  | 'defuser'
  | 'round'
  | 'ui';

export interface SoundCue {
  t: number;
  kind: SoundCueKind;
  /** Recipe to play (id in SoundMap.recipes). */
  recipe: string;
  playerIndex?: number;
  entityId?: U64;
  /** World position at cue time (static); moving loops follow `followEntity`/`playerIndex`. */
  pos?: Vec3;
  followPlayer?: number;
  followEntity?: U64;
  /** For PLUG recipes: which slice to play (shot index). */
  slice?: number;
  /** Loop pairing key (loopStart ↔ loopStop). */
  loopKey?: string;
  gainDb?: number;
  priority?: number;
}

// Sound Lab catalog (IPC)
export interface SoundCatalogQuery {
  kind: 'banks' | 'events' | 'media';
  bankId?: number;
  search?: string;
  offset: number;
  limit: number;
}
export interface SoundCatalogItem {
  id: number;
  kind: 'bank' | 'event' | 'media';
  name?: string;
  bankId?: number;
  bankName?: string;
  durationSec?: number;
  channels?: number;
  leafCount?: number;
  category?: SoundCategory;
  tags?: string[];
  previewUrl?: string;
}
export interface SoundCatalogPage {
  items: SoundCatalogItem[];
  total: number;
}
export interface SoundTagPatch {
  /** key = `event:<id>` | `media:<id>` | `bank:<id>` */
  tags: Record<string, { category?: SoundCategory; weaponKey?: string; note?: string } | null>;
}
