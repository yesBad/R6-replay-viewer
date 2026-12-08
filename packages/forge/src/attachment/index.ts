/**
 * Weapon attachments (phase 4, unit 55): replay loadout attachment uid → the game's own model (sights with
 * lenses and reticles, barrels, grips, lasers, magazines, the weapon itself with its sockets) as a GLB +
 * AttachmentAsset manifest under `<cacheDir>/attachments/<uid>/`. See docs/research/attachments.md.
 */
export {
  ATTACHMENT_BUILD_VERSION,
  type AttachmentBuildInfo,
  attachmentKey,
  type BuildAttachmentOptions,
  buildAttachment,
  buildAttachments,
  groupShape,
  isIdMaterial,
  isLensGroup,
  isTubeGroup,
  mountOf,
  quadUvMap,
} from './build';
export {
  AKIND,
  hex8,
  isNoneName,
  magnificationOf,
  NODE,
  ROLE_OF_KIND,
  recordStrings,
  sightCategory,
} from './records';
export {
  attachmentDefaultSkin,
  attachmentName,
  mergeSkeletons,
  mountInWeapon,
  nodesInMount,
  type ResolvedAttachment,
  resolveAttachment,
  weaponSkeletons,
} from './resolve';
export {
  assignPartMaterials,
  EQUIPPED_SKIN_ROLES,
  type EquippedSkin,
  type ItemSkin,
  itemSkinFor,
  parseAttachmentKey,
  parseChildSkin,
  parseEquippedSkin,
  readEquippedSkin,
  type WeaponPartSkin,
  weaponPartSkin,
  weaponPartVersion,
} from './skin';
export { type Xform, xapply, xcompose, xinverse } from './xform';
