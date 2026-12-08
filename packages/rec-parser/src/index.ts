/** @r6/rec-parser — Siege X `.rec` replay parser (Node; uses node:zlib / node:fs). */

export { decodeDestruction, destructionEvents, scanDestruction } from './channels/destruction';
export { decodeDevices } from './channels/devices';
export { decodePawns } from './channels/entities';
export { decodeHealth } from './channels/health';
export { decodeLoadouts } from './channels/loadout';
export { decodeMisc } from './channels/misc';
export { decodePossession } from './channels/possession';
export { decodeMatchEvents } from './channels/properties';
export { decodeWeapons } from './channels/weapons';
export * from './contracts';
export * from './core/ByteReader';
export * from './core/container';
export * from './core/PacketStream';
export * from './core/profiles';
export * from './core/propertyTree';
export * from './core/rawTransforms';
export * from './core/summary';
export * from './core/version';
export * from './core/zstd';
export {
  isLegacyFormat,
  LEGACY_CODES,
  type LegacyEra,
  type LegacyEraId,
  type LegacyHeader,
  type LegacyParseOptions,
  legacyEraOf,
  parseLegacyRound,
  readLegacyHeader,
} from './legacy';
export * from './match';
export * from './serialize';
