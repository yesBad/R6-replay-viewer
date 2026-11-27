/**
 * Electron-free install helpers: replay-dir info (match count + game version from the newest replay
 * header) and the one-time GameSettings.ini FOV import into settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { openRecHeader } from '@r6/rec-parser';
import { defaultSettings } from '@r6/shared';
import { listMatchFolders } from '../library/folders';
import type { SettingsStore } from '../settings/store';
import type { GameSettingsHit } from './discovery';

/**
 * Number of match folders (same rules as the library scan: `Match-*` with at least one .rec,
 * DissectTmp ignored) + game version from the newest match's first round header.
 */
export async function replayDirInfo(replayDir: string): Promise<{ count: number; version?: string }> {
  // Folder names embed the start date (Match-YYYY-MM-DD_HH-mm-ss-…), so sorting puts the newest last.
  const folders = (await listMatchFolders(replayDir)).sort((a, b) => (a.matchId < b.matchId ? -1 : 1));
  for (let i = folders.length - 1; i >= 0; i--) {
    const mf = folders[i];
    try {
      const h = await openRecHeader(path.join(mf.folder, mf.files[0].name));
      const version = h.kv.find(([k]) => k === 'version')?.[1];
      if (version) return { count: folders.length, version };
    } catch {
      /* unreadable round — try an older match */
    }
  }
  return { count: folders.length };
}

/** The install's hub background clips (`videos/ui/*.webm`, relative to the game dir); read-only listing. */
export async function hubVideos(gameDir: string): Promise<string[]> {
  try {
    const names = await fs.promises.readdir(path.join(gameDir, 'videos', 'ui'));
    return names.filter((n) => /.webm$/i.test(n)).map((n) => `videos/ui/${n}`);
  } catch {
    return [];
  }
}

export type FovImportResult = 'imported' | 'skipped' | 'notFound' | 'done';

/**
 * One-time FOV import into settings.camera.fovDeg. The meta flag is only written once a
 * GameSettings.ini was found (a later first game launch still gets imported), and an FOV the user
 * already changed away from the default is never overwritten.
 */
export async function importFovOnce(
  store: Pick<SettingsStore, 'get' | 'getMeta' | 'setMeta' | 'update'>,
  hit: GameSettingsHit | undefined,
  now = Date.now(),
): Promise<FovImportResult> {
  if (store.getMeta().fovImport) return 'done';
  if (!hit) return 'notFound';
  if (store.get().camera.fovDeg !== defaultSettings().camera.fovDeg) {
    await store.setMeta({ fovImport: { at: now, skipped: 'userChanged', from: hit.path } });
    return 'skipped';
  }
  // update() applies synchronously; the awaits only wait for the disk write.
  const p = store.update({ camera: { fovDeg: hit.fov } });
  const m = store.setMeta({ fovImport: { at: now, fovDeg: hit.fov, from: hit.path } });
  await Promise.all([p, m]);
  return 'imported';
}
