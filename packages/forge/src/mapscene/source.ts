/** Default MapScene input: the real install through units 09 (world), 10 (mesh) and 11 (material). */
import fs from 'node:fs';
import path from 'node:path';
import type { Forge } from '../core/forge';
import { forgeLighting } from '../lighting/hook';
import { LIGHTING_VERSION } from '../lighting/version';
import { readMaterial, readTextureMap } from '../material';
import { decodeMesh } from '../mesh';
import { readMapPlacements } from '../world';
import type { ForgeStat, MapSceneSource } from './types';

/**
 * Version of what units 09–11 produce for the same forges. Part of the MapScene cache key: bump it
 * (or have those units export a version to fold in here) whenever their decoders change output.
 */
// 2: code-0 textures decoded as BGRA8 (core texture follow-up); 3: placements with breakable pieces and
// group evidence (MAP_PLACEMENTS_VERSION 3, unit 34); 4: map lighting (unit 38: lights, GI volumes, sky), with
// LIGHTING_VERSION folded in so a lighting decoder change rebuilds scenes too
export const FORGE_SOURCE_VERSION = `forge-4.lt${LIGHTING_VERSION}`;

export function forgeSource(forge: Forge): MapSceneSource {
  const stats = new Map<string, ForgeStat | undefined>();
  return {
    version: FORGE_SOURCE_VERSION,
    // pieces become hidden `fragment: true` groups (MapBreakable.fragments)
    placements: (worldId) => readMapPlacements(forge, worldId, { fragments: true }),
    mesh: (uid) => decodeMesh(forge, uid),
    material: (uid) => readMaterial(forge, uid),
    texture: (uid, tierCap) => readTextureMap(forge, uid, tierCap),
    // lights, GI probe volumes and the sky estimate (lighting.json + lighting-gi.bin)
    lighting: forgeLighting(forge),
    forgeOf: (uid) => forge.index.locate(uid)?.forgeName,
    forgeStat: (name) => {
      if (stats.has(name)) return stats.get(name);
      const info = forge.index.forges[forge.index.forgeIndexOf(name)];
      let st: ForgeStat | undefined;
      try {
        const s = fs.statSync(info?.path ?? path.join(forge.gameDir, name));
        st = { size: s.size, mtimeMs: Math.round(s.mtimeMs) };
      } catch {
        st = undefined;
      }
      stats.set(name, st);
      return st;
    },
    forgeNames: () => forge.index.forges.map((f) => f.name),
  };
}
