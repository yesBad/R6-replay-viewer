/**
 * MapScene builder: placements (09) + meshes (10) + materials/textures (11) → frozen r6-mapscene cache
 * under `<cacheDir>/mapscene/<worldId>/`. OWNER: unit 12.
 * SCAFFOLD: writes the procedural mock scene for MOCK_WORLD_ID; other worlds → not implemented.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createMockMapScene, type MapSceneManifest, MOCK_WORLD_ID } from '@r6/shared';
import type { JobContext } from '../contracts';

/** Write a MapScene (manifest + files) into a directory. */
export function writeMapSceneFiles(
  dir: string,
  manifest: MapSceneManifest,
  files: Record<string, Uint8Array>,
): void {
  for (const [uri, bytes] of Object.entries(files)) {
    const f = path.join(dir, uri);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, bytes);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

export async function buildMapScene(ctx: JobContext, worldId: string): Promise<MapSceneManifest> {
  const dir = path.join(ctx.cacheDir, 'mapscene', worldId);
  fs.mkdirSync(dir, { recursive: true });
  if (worldId === MOCK_WORLD_ID) {
    const { manifest, files } = createMockMapScene();
    writeMapSceneFiles(dir, manifest, files);
    return manifest;
  }
  throw new Error(`mapscene: building real maps is not implemented yet (unit 12) — world ${worldId}`);
}
