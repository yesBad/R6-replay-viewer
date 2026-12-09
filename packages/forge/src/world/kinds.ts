/**
 * Resource kinds (u32 type ids) and component markers used by the world walker (map3d.md §1, unit 09
 * findings in docs/units/09-map-world.md). Payload offsets below are relative to `Resource.payload`,
 * which starts with the repeated kind (payload offset 0 == research offset `at + 12`).
 */

export const KIND = {
  /** World; uid == replay `worldid`. References its layers. */
  WORLD: 0xb4f9751b,
  /** Layer / entity list: `u32 kind, u32 count, count × u64 entity uid`. */
  LAYER: 0xfaeb9ab4,
  /** Placed entity: 4×4 row-vector world matrix at payload+4 (replay frame). */
  ENTITY: 0x3adfcf6c,
  /** Group entity (prefab instance): same matrix layout, lists child entities (already world-space). */
  GROUP_ENTITY: 0x745fdd6d,
  /** Mesh wrapper: u64 mesh at +21, u32 material count at +29, u64 materials at +33. */
  WRAPPER: 0x7dfeb735,
  /** Visual list (intact visual of breakables): `u32 kind, u32 ?, u32 count, count × u64 wrapper`. */
  VISUAL_LIST: 0x49191185,
  /** Breakable group: pre-fractured pieces, each with an inline wrapper (same layout as WRAPPER). */
  BREAKABLE: 0xadbf7ffe,
  /** CompiledMeshObject (mesh banks). */
  MESH: 0xabeb2dfb,
  /** Material. */
  MATERIAL: 0x505a2021,
  /**
   * LOD selector, referenced by a wrapper (u64 at +12): `u32 kind, u32 count`, then `count` 24-byte records
   * `u16 index, u16 0xFBF8, u32 0, u32 type, f32 triangle ratio, f32 switch distance, f32 ?` (see
   * `parseLodSelector`). Shared by many wrappers (one per authoring preset).
   */
  LOD_SELECTOR: 0x150c9436,
} as const;

/** Component class ids (u32) seen inside entities / wrappers. */
export const COMPONENT = {
  /** Local AABB: `0x6B2336E6, min xyz, max xyz` (f32), in wrappers and entities. */
  AABB: 0x6b2336e6,
  /** Scatter list: `0xEE3E2373, u64 wrapper, u8 ?, u32 byteSize, items[byteSize]` (144 B items, world matrix first). */
  SCATTER: 0xee3e2373,
  /**
   * Per-instance material swap, in a counted list of 28-byte entries
   * `u16 index, u16 0xFBF8, u32 0, u32 0x73F86CAC, u64 original material, u64 replacement material`.
   * Replaces wrapper material slots equal to `original` (e.g. the "Override Me" placeholder 0x1FEC94B339).
   */
  MATERIAL_SWAP: 0x73f86cac,
} as const;

/** Bytes per scatter item: 4×4 world matrix, 4×4 secondary matrix, colour + params. */
export const SCATTER_STRIDE = 144;

/** First payload byte after the entity matrix (component data starts here). */
export const ENTITY_COMPONENTS_AT = 68;
