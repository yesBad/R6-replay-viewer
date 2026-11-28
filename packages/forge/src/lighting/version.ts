/**
 * Version of `lighting.json` / `lighting-gi.bin`. Bump when the extracted output changes for the same
 * forges. The MapScene cache key does not include it yet (integration need: fold it into
 * `MAPSCENE_BUILD_VERSION` / `FORGE_SOURCE_VERSION`, see docs/units/38-lighting.md).
 */
export const LIGHTING_VERSION = 1;
export const LIGHTING_JSON = 'lighting.json';
export const LIGHTING_BIN = 'lighting-gi.bin';
