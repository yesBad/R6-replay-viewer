/**
 * Version profiles (unit 78). OWNER: unit 78.
 *
 * A profile is the set of parse constants one replay layout is decoded with: channel type ids, property-tree
 * hashes, weapon hashes, pawn layout markers, device and destruction tags. `profileFor(identity)` picks the
 * profile and the support level (`formatSupport.ts` has the rules) for a header's `version` / `code` /
 * container version; round assembly puts it on the decode context (`ctx.profile`) and records its id in
 * `RoundData.diagnostics.profile`.
 *
 * Y10S4 (build 9429324, docs/research/rec-y10s4.md) is the Y11S3 layout with two differences: the possession
 * entry has no view-type byte (`POSS_Y10S4`) and the pawn camera block has two more fields
 * (`CAM_Y10S4`). Its profile is the Y11S3 constants with those two replaced; the possession and pawn
 * decoders read them from `ctx.profile.constants`.
 *
 * The main layout is Y11S3 (Siege X), verified on builds 10030685 and 10048442. Its constants are the
 * channel decoders' own exported constants, by reference (the decoder sources belong to their units): the
 * profile and the decoders read the very same objects, so decoding is byte-identical. Moving the decoders to
 * read `ctx.profile.constants` instead of their module constants is listed for the coordinator in
 * docs/units/78-rec-version.md (as are the few layout numbers the decoders keep private).
 */

import {
  COMP_TRANSFORM,
  DESTROYED,
  ENTRY_SIZE,
  HIT_HEAD,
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
import { PAWN_WEAPON_COMPS } from '../channels/loadout';
import { PT, SLOT_FIELDS } from '../channels/loadout/playerTree';
import { DECAL_BLOOD, DECAL_KIND_IMPACT, DECAL_SIZE, PING_SIZE } from '../channels/misc';
import { POSS, POSS_Y10S4, type PossessionBits } from '../channels/possession/parse';
import { CLASS, LINK, PROP } from '../channels/properties/hashes';
import { SLOT_BY_HASH, WH } from '../channels/weapons/hashes';
import {
  type FormatSupport,
  FULL_SINCE,
  formatSupport,
  KNOWN_CONTAINER_VERSIONS,
  type ReplayIdentity,
  VERIFIED_CODES,
  Y10S4_SEASON,
  Y10S4_VERIFIED_CODES,
} from './formatSupport';
import { CHANNEL } from './PacketStream';
import { TOK } from './propertyTree';
import { ENTITY_CLASS_SPAWN, ENTITY_CLASS_UPDATE } from './rawTransforms';

export {
  type FormatSupport,
  FULL_SINCE,
  formatSupport,
  identityFromKV,
  KNOWN_CONTAINER_VERSIONS,
  type ReplayIdentity,
  SIEGE_X_SINCE,
  unsupportedError,
  VERIFIED_CODES,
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

export type ProfileConstants = ReturnType<typeof y11s3Constants>;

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
function y10s4Constants(): ProfileConstants {
  const k = y11s3Constants();
  return { ...k, possession: POSS_Y10S4, pawn: { ...k.pawn, camFlags: CAM_Y10S4 } };
}

export const Y10S4: VersionProfile = Object.freeze({
  id: Y10S4_SEASON.id,
  containerVersions: KNOWN_CONTAINER_VERSIONS,
  since: Y10S4_SEASON.id,
  verifiedCodes: Y10S4_VERIFIED_CODES,
  constants: Object.freeze(y10s4Constants()),
});

/** Every full profile, oldest first. */
export const PROFILES: readonly VersionProfile[] = [Y10S4, Y11S3];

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
