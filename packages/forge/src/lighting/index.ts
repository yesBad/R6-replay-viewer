/** Map lighting extraction (unit 38): lights + DDGI volumes → `lighting.json` in the MapScene cache. */
export { decodeBc6hBlock, decodeBc6hBlocks, floatToHalf, halfToFloat } from './bc6h';
export {
  ENV_LINK_TAG,
  type EnvCandidate,
  type EnvironmentBuild,
  type EnvLink,
  extractEnvironment,
  POST_SETTINGS_KIND,
  parseEnvLinks,
  parsePostSettings,
  parseSkySettings,
  pickEnvLink,
  readGradingLut,
  readSkyPanorama,
  SKY_DOME_COMPONENT,
  SKY_SETTINGS_KIND,
  sunDirectionFromCompass,
} from './environment';
export { extractLighting, type LightingBuild, readMapLighting, worldEntities } from './extract';
export {
  GI_BLOB_KIND,
  GI_VOLUME_LINK,
  type GiBlob,
  type GiLink,
  type GiVolumeEntity,
  parseGiBlob,
  parseGiLinks,
  parseGiVolumeEntity,
  probeStates,
  volumeFrame,
  volumeSpacing,
} from './gi';
export { forgeLighting, type SceneLightingResult, writeSceneLighting } from './hook';
export { BAKE_ONLY_LUMENS, collectLights, LIGHT_COMPONENT, LIGHT_FIELDS, parseLightEntity } from './lights';
export { estimateSky, IrradianceReader, octEncode, probeSummary } from './sky';
export { LIGHTING_BIN, LIGHTING_JSON, LIGHTING_SKY_BIN, LIGHTING_VERSION } from './version';
