/**
 * MapScene builder hook (unit 38). `buildSceneData` calls `writeSceneLighting` once, after the geometry
 * buffers: it asks the source for the world's lighting, writes `lighting.json` + `lighting-gi.bin`
 * through the scene writer and returns the manifest reference and the forges it read (cache stamp).
 *
 * Lighting needs raw entity access the `MapSceneSource` interface does not have, so the source exposes it
 * through the optional `lighting()` member declared below (interface augmentation, no edit to
 * mapscene/types.ts). The install source provides it with one line in `forgeSource`:
 *     lighting: forgeLighting(forge),
 * Synthetic sources (tests) simply leave it out. A failure here never fails the scene build.
 */
import type { MapLightingRef } from '@r6/shared';
import type { Forge } from '../core/forge';
import type { BuildHooks, SceneWriter } from '../mapscene/builder';
import { type LightingBuild, readMapLighting } from './extract';
import { LIGHTING_JSON } from './version';

declare module '../mapscene/types' {
  interface MapSceneSource {
    /** Map lighting (unit 38); optional. */
    lighting?(worldId: string): Promise<LightingBuild | undefined>;
  }
}

/** `MapSceneSource.lighting` for the real install. */
export function forgeLighting(forge: Forge): (worldId: string) => Promise<LightingBuild> {
  return (worldId) => readMapLighting(forge, worldId);
}

export interface SceneLightingResult {
  ref: MapLightingRef;
  forges: string[];
}

export async function writeSceneLighting(
  source: { lighting?(worldId: string): Promise<LightingBuild | undefined> },
  worldId: string,
  writer: SceneWriter,
  hooks: Pick<BuildHooks, 'progress' | 'log' | 'signal'>,
): Promise<SceneLightingResult | undefined> {
  if (!source.lighting) return undefined;
  hooks.signal?.throwIfAborted();
  hooks.progress('lighting', 0, 1, worldId);
  let build: LightingBuild | undefined;
  try {
    build = await source.lighting(worldId);
  } catch (e) {
    hooks.signal?.throwIfAborted();
    hooks.log(`mapscene ${worldId}: lighting skipped (${(e as Error).message})`);
    return undefined;
  }
  hooks.signal?.throwIfAborted();
  if (!build) return undefined;
  for (const f of build.files) writer.write(f.uri, f.chunks);
  const json = new TextEncoder().encode(JSON.stringify(build.lighting));
  writer.write(LIGHTING_JSON, [json]);
  const { lights, gi } = build.lighting;
  hooks.progress('lighting', 1, 1, `${lights.length} lights, ${gi.length} GI volumes`);
  return {
    ref: { uri: LIGHTING_JSON, version: build.lighting.version, lights: lights.length, giVolumes: gi.length },
    forges: build.forges,
  };
}
