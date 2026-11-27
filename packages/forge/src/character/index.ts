/**
 * Characters & weapons (characters.md): heroname → operator 0x11A20649 → appearance 0x7FE5F877 →
 * model container 0x590E73FB → skinned GLB (body, head, FP arms) + weapon GLBs + skeleton manifest
 * under `<cacheDir>/characters/<heroName>/`. OWNER: unit 13.
 * SCAFFOLD: writes the mock skeleton-only CharacterAsset (no GLBs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { type CharacterAsset, createMockCharacter } from '@r6/shared';
import type { JobContext } from '../contracts';

export async function buildCharacter(ctx: JobContext, heroName: string): Promise<CharacterAsset> {
  const dir = path.join(ctx.cacheDir, 'characters', heroName);
  fs.mkdirSync(dir, { recursive: true });
  const asset = createMockCharacter(heroName, undefined);
  asset.operatorKey = undefined;
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(asset));
  return asset;
}
