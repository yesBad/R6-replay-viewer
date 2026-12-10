/**
 * Version profiles (unit 78). OWNER: unit 78.
 *
 * A profile is the set of parse constants one replay layout is decoded with: channel type ids, property-tree
 * hashes, weapon hashes, pawn layout markers, device and destruction tags. `profileFor(identity)` picks the
 * profile and the support level (`formatSupport.ts` has the rules) for a header's `version` / `code` /
 * container version; round assembly puts it on the decode context (`ctx.profile`) and records its id in
 * `RoundData.diagnostics.profile`.
 *
 * Four layouts are known (`FULL_LAYOUTS`, oldest first):
 *  - Y9S3, verified on builds 8583286 and 8605680 (docs/units/137-y9s3-full.md): the Y10S4 constants. The
 *    possession channel is absent (pawns map to players by their trailer), and the header lists one team
 *    only, so the profile sets `bodyPlayers`: round assembly adds the players the legacy reader finds in the
 *    body (and its starting scores, which the header lacks before Y9S4).
 *  - Y10S4, verified on build 9429324 and measured on Y11S1 (docs/research/rec-y10s4.md): the Y11S3
 *    constants with the possession entry layout (no view-type byte, `POSS_Y10S4`) and the pawn camera-block
 *    layout (two more fields, `CAM_Y10S4`) replaced.
 *  - Y11S3 (Siege X), verified on builds 10030685 and 10048442. Its constants are the channel decoders' own
 *    exported constants, by reference: the profile and the decoders read the very same objects, so decoding
 *    is byte-identical.
 *  - Y11S4, verified on build 10050079: the Y11S3 constants with the groups whose layout changed replaced
 *    (docs/research/rec-y11s4.md).
 * The decoders of the replaced groups read `ctx.profile.constants` (falling back to the Y11S3 constants when
 * a context has no profile).
 */

import {
  COMP_TRANSFORM,
  DESTROYED,
  ENTRY_SIZE,
  HIT_HEAD,
  HIT_LAYOUT,
  HIT_LAYOUT_Y11S4,
  MAX_ELEMENTS,
  MAX_ENTRIES,
  TAG_DEPLOYABLE,
  TAG_DESTRUCTIBLE,
} from '../channels/destruction/parse';
import { TAG } from '../channels/devices/classify';
import { ENT_DESPAWN, ENT_SPAWN, ENT_SPAWN_MAP, ENT_UPDATE } from '../channels/devices/entityScan';
import {
  BONE,
  CAM,
  CAM_MAGIC,
  CAM_Y10S4,
  type CamLayout,
  PRE_CAM_COMPONENT,
  SPEED_MARKER,
} from '../channels/entities/pawnPayload';
import { RAPPEL } from '../channels/entities/rappel';
import { PAWN_WEAPON_COMPS } from '../channels/loadout';
import { PT, SLOT_FIELDS } from '../channels/loadout/playerTree';
import { DECAL_BLOOD, DECAL_KIND_IMPACT, DECAL_SIZE, PING_SIZE } from '../channels/misc';
import { POSS, POSS_Y10S4, POSS_Y11S4, type PossessionBits } from '../channels/possession/parse';
import { CLASS, LINK, PROP } from '../channels/properties/hashes';
import { SLOT_BY_HASH, WH } from '../channels/weapons/hashes';
import {
  type FormatSupport,
  FULL_LAYOUTS,
  FULL_SINCE,
  formatSupport,
  KNOWN_CONTAINER_VERSIONS,
  type ReplayIdentity,
  VERIFIED_CODES,
} from './formatSupport';
import { CHANNEL } from './PacketStream';
import { TOK } from './propertyTree';
import { ENTITY_CLASS_SPAWN, ENTITY_CLASS_UPDATE } from './rawTransforms';

export {
  type FormatSupport,
  FULL_LAYOUTS,
  FULL_SINCE,
  type FullLayout,
  formatSupport,
  fullSeasonsText,
  identityFromKV,
  KNOWN_CONTAINER_VERSIONS,
  layoutForSeason,
  NEWEST_LAYOUT,
  type ReplayIdentity,
  SIEGE_X_SINCE,
  unsupportedError,
  VERIFIED_CODES,
  Y9S3_SEASON,
  Y9S3_VERIFIED_CODES,
  Y10S4_LAYOUT_SEASONS,
  Y10S4_SEASON,
  Y10S4_VERIFIED_CODES,
} from './formatSupport';

/** The Y11S3 parse constants (references to the decoders' exported constants; rec-format.md §1.5–§4). */
function y11s3Constants() {
  return {
    /** Frame-stream channel type ids (rec-format.md §1.5). */
    channels: CHANNEL,
    /** Property tree `0BDD8FA9`: token kinds, property / link / class hashes (§4). */
    propertyTree: { tokens: TOK, props: PROP, links: LINK, classes: CLASS },
    /** Weapon object graph hashes and inventory slot hashes (§4.2). */
    weapons: { hashes: WH, slotByHash: SLOT_BY_HASH },
    /** Player tree and loadout slot fields. */
    loadout: { tree: PT, slotFields: SLOT_FIELDS, pawnWeaponComponents: PAWN_WEAPON_COMPS },
    /** Entity channel `E3C4A520` record classes (§2). */
    entities: {
      update: ENT_UPDATE,
      spawn: ENT_SPAWN,
      spawnMap: ENT_SPAWN_MAP,
      despawn: ENT_DESPAWN,
      rawUpdate: ENTITY_CLASS_UPDATE,
      rawSpawn: ENTITY_CLASS_SPAWN,
    },
    /** Pawn payload layout: IK bone hashes, camera block magic / flags / markers (§2.1, §2.2). */
    pawn: {
      bones: BONE,
      camMagic: CAM_MAGIC,
      camFlags: CAM as CamLayout,
      speedMarker: SPEED_MARKER,
      preCamComponent: PRE_CAM_COMPONENT,
    },
    /** Rappel: body-tilt thresholds and the rope hook's spawn template (§2.6, unit 127). */
    rappel: RAPPEL,
    /** Possession `35C4A4AC` entry bits (§3). */
    possession: POSS as PossessionBits,
    /** Spawn tags that classify devices (§2.3). */
    devices: { tags: TAG },
    /** Destructible component layout (§2.4). */
    destruction: {
      tagDestructible: TAG_DESTRUCTIBLE,
      tagDeployable: TAG_DEPLOYABLE,
      componentTransform: COMP_TRANSFORM,
      destroyed: DESTROYED,
      hitHead: HIT_HEAD,
      /** Offset of the hit's `u32 n` entry count (`HitLayout`). */
      hitCountAt: HIT_LAYOUT.hitCountAt,
      entrySize: ENTRY_SIZE,
      maxElements: MAX_ELEMENTS,
      maxEntries: MAX_ENTRIES,
    },
    /** Surface decals and pings (`6F97875F`, `C1C2B926`). */
    misc: {
      decalSize: DECAL_SIZE,
      pingSize: PING_SIZE,
      decalKindImpact: DECAL_KIND_IMPACT,
      decalBlood: DECAL_BLOOD,
    },
  } as const;
}

/** Literal number / string types widened, so another layout's constants fit the same shape. */
type Widen<T> = T extends number
  ? number
  : T extends string
    ? string
    : T extends (...args: never[]) => unknown
      ? T
      : T extends object
        ? { readonly [K in keyof T]: Widen<T[K]> }
        : T;

export type ProfileConstants = Widen<ReturnType<typeof y11s3Constants>>;

/**
 * The Y11S4 parse constants (build 10050079, docs/research/rec-y11s4.md): the Y11S3 groups (by reference)
 * with the groups whose layout changed replaced.
 */
function y11s4Constants(base: ProfileConstants): ProfileConstants {
  return {
    ...base,
    possession: POSS_Y11S4,
    destruction: { ...base.destruction, ...HIT_LAYOUT_Y11S4 },
  };
}

/** A replay layout the full parser decodes. */
export interface VersionProfile {
  id: string;
  /** Container versions (`u32` after the magic) of this layout. */
  containerVersions: readonly number[];
  /** First season of this layout (later seasons default to the newest profile). */
  since: string;
  /** Build codes verified on real replays. */
  verifiedCodes: readonly number[];
  constants: ProfileConstants;
  /**
   * The header lists only some players (Y9S3: one team): round assembly adds the players the legacy reader
   * finds in the body records, so the kill feed, tracks and health resolve for all of them.
   */
  bodyPlayers?: boolean;
}

export const Y11S3: VersionProfile = Object.freeze({
  id: FULL_SINCE.id,
  containerVersions: KNOWN_CONTAINER_VERSIONS,
  since: FULL_SINCE.id,
  verifiedCodes: VERIFIED_CODES,
  constants: Object.freeze(y11s3Constants()),
});

/**
 * The Y10S4 parse constants: the Y11S3 ones with the Y10S4 possession entry layout (no view-type byte) and
 * camera-block layout (second view quaternion, device-view struct, upper fields one bit higher).
 */
function y10s4Constants(base: ProfileConstants): ProfileConstants {
  return { ...base, possession: POSS_Y10S4, pawn: { ...base.pawn, camFlags: CAM_Y10S4 } };
}

const [Y9S3_LAYOUT, Y10S4_LAYOUT, , Y11S4_LAYOUT] = FULL_LAYOUTS;

export const Y10S4: VersionProfile = Object.freeze({
  id: Y10S4_LAYOUT.since.id,
  containerVersions: KNOWN_CONTAINER_VERSIONS,
  since: Y10S4_LAYOUT.since.id,
  verifiedCodes: Y10S4_LAYOUT.verifiedCodes,
  constants: Object.freeze(y10s4Constants(Y11S3.constants)),
});

/**
 * Y9S3: the Y10S4 constants (camera blocks and everything else measured the same; the possession channel
 * is absent, so its layout is unused) and the body players (docs/units/137-y9s3-full.md).
 */
export const Y9S3: VersionProfile = Object.freeze({
  id: Y9S3_LAYOUT.since.id,
  containerVersions: KNOWN_CONTAINER_VERSIONS,
  since: Y9S3_LAYOUT.since.id,
  verifiedCodes: Y9S3_LAYOUT.verifiedCodes,
  constants: Y10S4.constants,
  bodyPlayers: true,
});

export const Y11S4: VersionProfile = Object.freeze({
  id: Y11S4_LAYOUT.since.id,
  containerVersions: KNOWN_CONTAINER_VERSIONS,
  since: Y11S4_LAYOUT.since.id,
  verifiedCodes: Y11S4_LAYOUT.verifiedCodes,
  constants: Object.freeze(y11s4Constants(Y11S3.constants)),
});

/** Every full profile, oldest first (one per `FULL_LAYOUTS` entry). */
export const PROFILES: readonly VersionProfile[] = [Y9S3, Y10S4, Y11S3, Y11S4];

/** The profile chosen for a replay: support level, reason, and (for `full`) the constants to decode with. */
export interface ProfileResolution extends FormatSupport {
  /** The profile's parse constants; set when `support` is `full`. */
  constants?: ProfileConstants;
  profile?: VersionProfile;
}

/** Pick the profile for a header identity (`formatSupport` rules + the matching profile's constants). */
export function profileFor(identity: ReplayIdentity): ProfileResolution {
  const s = formatSupport(identity);
  if (s.support !== 'full') return s;
  const profile = PROFILES.find((p) => p.id === s.id) ?? PROFILES[PROFILES.length - 1];
  return { ...s, profile, constants: profile.constants };
}

declare module '../contracts' {
  interface DecodeContext {
    /**
     * Version profile of the round (unit 78): support level, reason and the parse constants. Set by round
     * assembly; optional so contexts built by tools and tests stay valid.
     */
    profile?: ProfileResolution;
  }
}
