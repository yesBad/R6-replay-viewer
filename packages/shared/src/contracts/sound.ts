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
  /**
   * Unit 131: the game-parameter (Wwise RTPC) curves that shape this layer while it plays, collected along
   * its container chain (the sound, its parents, the blend tracks it sits in). Only loop layers carry them.
   */
  rtpc?: SoundRtpc[];
  /**
   * Unit 148: the Wwise randomizer ranges summed along the layer's container chain: each play offsets the
   * layer's gain by a value in [min, max] dB and its pitch by a value in [min, max] cents.
   */
  gainRandDb?: [number, number];
  pitchRandCents?: [number, number];
}

/**
 * Unit 131: what drives a game parameter, when the sound map knows. A curve without an input is held at the
 * parameter's default (`SoundRtpc.default`, else 0: no obstruction, third person, no barbed wire).
 * Unit 148: `view.firstPerson` is 1 while the camera looks through the sound's device (a drone's cockpit
 * layers), else 0.
 */
export type SoundRtpcInput =
  | 'drone.velocity'
  | 'drone.rpm'
  | 'drone.yaxis'
  | 'drone.slope'
  | 'view.firstPerson';

/** Unit 131: one game-parameter curve on a layer. */
export interface SoundRtpc {
  /** Wwise game parameter id (FNV-1 of its name, e.g. `GP_S_G_GDrone_Velocity`). */
  gp: number;
  input?: SoundRtpcInput;
  /**
   * What it changes: `volume` (y = linear gain factor, 0 = silent, 1 = unchanged; volume and make-up gain),
   * `pitch` (cents, added), `lpf` / `hpf` (Wwise 0..100, added), `blend` (a blend track's crossfade, y =
   * linear gain factor 0..1).
   */
  param: 'volume' | 'pitch' | 'lpf' | 'hpf' | 'blend';
  /** [x, y] points, x ascending; linear between points, held beyond the ends. */
  points: [number, number][];
  /** Constant interpolation (each point holds until the next). */
  step?: boolean;
  /**
   * Unit 148: the parameter's value until the game sets it (the Init bank's STMG `RTPCRamping` table); absent
   * = 0. A curve without an input is evaluated here.
   */
  default?: number;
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
  /** Unit 40 category (melee / barricade / breakable / reinforcement recipes; `category` stays unset). */
  destructionCategory?: DestructionSoundCategory;
  /** Material state (Wwise switch state id) a per-material recipe was resolved for (unit 40). */
  materialState?: number;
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
  | 'player.revive'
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
  | 'weapon.switch'
  | 'shot.generic'
  | 'bullet.impact'
  | 'ambience.map';

/**
 * Unit 40 (destruction sound) categories: melee, barricades, breakables, reinforcements. Kept out of
 * `SoundCategory` on purpose: the Sound Lab and the mock soundmap keep exhaustive records over that union,
 * so they can join it once their owners list them. Their recipes live in `SoundMap.destruction`.
 */
export type DestructionSoundCategory =
  | 'melee.swing'
  | 'melee.hit'
  | 'melee.hitPlayer'
  | 'barricade.deploy'
  | 'barricade.hit'
  | 'barricade.break'
  | 'destruction.hit'
  | 'destruction.break'
  | 'destruction.destroy'
  | 'reinforcement.deploy'
  | 'reinforcement.destroy';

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
  /** Unit 40: destruction categories, surface materials and object sounds. */
  destruction?: {
    /** Own recipes (fallbacks excluded) per unit-40 category. */
    byCategory: Partial<Record<DestructionSoundCategory, number>>;
    /** Unit-40 categories with no recipe at all (not even a fallback). */
    missing: DestructionSoundCategory[];
    /** Impact decal types mapped to a material state, and the distinct states. */
    impactTypes: number;
    materialStates: number;
    /** Per-material recipes by category. */
    materialRecipes: Partial<Record<SoundCategory | DestructionSoundCategory, number>>;
    /** Object sound sets and the map entities that use them. */
    objectSets: number;
    objectEntities: number;
    gadgets: number;
    /** Banks the destruction rules took events from. */
    banks: string[];
  };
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
  /** Unit 40: melee / barricade / breakable / reinforcement recipes, surface materials, object sounds. */
  destruction?: SoundDestruction;
}

/** Unit 40 part of the SoundMap. Recipe ids point into `SoundMap.recipes`. */
export interface SoundDestruction {
  categories: Partial<Record<DestructionSoundCategory, string[]>>;
  /** Surface materials: replay impact decal type → Wwise material state → per-material recipes. */
  surfaces?: SoundSurfaces;
  /** Per-object destruction sounds: map entity uid → the object's own hit/break/destroy recipes. */
  objects?: SoundObjects;
  /** Gadget deploy/destroy recipes by gadget key (lower-case alphanumerics of the game name, e.g. `dazzler`). */
  gadgets?: Record<string, { deploy?: string; destroy?: string }>;
}

/**
 * Surface material switch (unit 40). A replay `impact` decal (`MiscObject.data.type`, 8 hex digits) names the
 * decal type the game drew; the game's impact FX table ties that decal to a state of one Wwise switch group
 * (the surface material). Material-switched events (bullet impacts, melee hits) are resolved once per state.
 */
export interface SoundSurfaces {
  /** Wwise switch group id of the surface material. */
  groupId: number;
  /** Impact decal type (upper-case 8-hex, as in `MiscObject.data.type`) → material state id. */
  byImpactType: Record<string, number>;
  /**
   * Category → material state (decimal string) → recipe id. A state without an entry plays the category's
   * own (default-state) recipe.
   */
  recipes: Partial<Record<SoundCategory | DestructionSoundCategory, Record<string, string>>>;
}

/** The destruction sounds of one object (one set of object sound components) (unit 40). */
export interface SoundObjectSounds {
  hit?: string;
  break?: string;
  destroy?: string;
}

/** Map entity → object sound components (unit 40), from the game's world entities. */
export interface SoundObjects {
  sets: SoundObjectSounds[];
  /** Map entity uid (decimal, = `MapBreakable.entityUid` / impact decal target) → index into `sets`. */
  entities: Record<U64, number>;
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
  | 'ui'
  // unit 40
  | 'impact'
  | 'melee'
  | 'destruction'
  // unit 148
  | 'weaponSwitch'
  | 'revive';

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
