/**
 * Version of `lighting.json` / `lighting-gi.bin`. Bump when the extracted output changes for the same
 * forges. It is folded into `FORGE_SOURCE_VERSION` (mapscene/source.ts), so scene caches rebuild.
 */
export const LIGHTING_VERSION = 3;
export const LIGHTING_JSON = 'lighting.json';
export const LIGHTING_BIN = 'lighting-gi.bin';
/** The sky panorama's BC6H blocks (lighting v3, unit 53). */
export const LIGHTING_SKY_BIN = 'lighting-sky.bin';
