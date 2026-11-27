/**
 * Sound domain + r6snd:// handler. OWNER: unit 14 (media index, Ogg/WAV/PLUG serving, catalog for the
 * Sound Lab (with unit 17), tag overrides).
 *   r6snd://media/<id>.ogg|wav, r6snd://plug/<id>.json → ./handler (byte LRU + Range); mock ids
 *   (≥ 900000, `mockMediaWav` / `mockPlugInfo`) are served in every mode.
 *   Real data comes from the sound worker (./media.worker → ./backend). Paths come from unit 19's
 *   `assetService` when it is registered (./paths): cache dir, forge index (`<cache>/index/forge-index.bin`
 *   or R6_FORGE_INDEX), Oodle DLL. The media index is `<cache>/sound/media-index.json`, shared with the
 *   sound job (which rewrites it on every run).
 *   `sound:catalog` pages banks/events/media (mock catalog under R6_MOCK); `sound:saveTags` persists to
 *   `<userData>/sound-tags.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PlugInfo, SoundCatalogPage, SoundCatalogQuery } from '@r6/shared';
import { app } from 'electron';
import type { MainContext } from '../context';
import { WorkerClient } from '../workers/client';
import type { SoundBackend, SoundBackendOptions, SoundMediaResult, SoundStatus } from './backend';
import { mockCatalogItems, pageItems, type TagMap } from './catalog';
import { createSoundHandler } from './handler';
import createSoundWorker from './media.worker?nodeWorker';
import { resolveSoundOptions } from './paths';
import { createTagStore } from './tags';

/** Backend options for `gameDir` (asset service paths when registered, else settings / defaults). */
export function soundBackendOptions(ctx: MainContext, gameDir: string): Promise<SoundBackendOptions> {
  return resolveSoundOptions(ctx, gameDir);
}

/**
 * Game dir for sound: settings.core.gameDir, else `install.detect()` — memoised (r6snd requests come in
 * bursts) and re-detected only when the setting changes or after a failed detection (30 s back-off).
 */
function gameDirResolver(ctx: MainContext): () => Promise<string | undefined> {
  let memo: { dir: string | undefined; at: number } | undefined;
  let pending: Promise<string | undefined> | undefined;
  return async () => {
    const setting = ctx.use('settings').get().core.gameDir;
    if (setting) return setting;
    if (memo?.dir) return memo.dir;
    if (memo && Date.now() - memo.at < 30_000) return undefined;
    pending ??= ctx
      .use('install')
      .detect()
      .then((i) => i.gameDir)
      .catch(() => undefined)
      .then((dir) => {
        memo = { dir, at: Date.now() };
        pending = undefined;
        return dir;
      });
    return pending;
  };
}

/** SoundBackend proxy over the sound worker; options are resolved per call (settings may change). */
function workerBackend(
  ctx: MainContext,
  client: WorkerClient,
  gameDirOf: () => Promise<string | undefined>,
): SoundBackend {
  const options = async (): Promise<SoundBackendOptions> => {
    const gameDir = await gameDirOf();
    if (!gameDir) throw new Error('no Siege install found');
    return soundBackendOptions(ctx, gameDir);
  };
  return {
    media: async (id) => client.call<SoundMediaResult | null>('media', [await options(), id]),
    plug: async (id) => client.call<PlugInfo | null>('plug', [await options(), id]),
    catalog: async (q, tags) => client.call<SoundCatalogPage>('catalog', [await options(), q, tags]),
    status: async () => client.call<SoundStatus>('status', [await options()]),
    close: () => void client.terminate(),
  };
}

export function registerSound(ctx: MainContext): void {
  const log = (msg: string) => ctx.log('sound', msg);
  const tags = createTagStore(path.join(ctx.paths.userData, 'sound-tags.json'), log);
  let backend: SoundBackend | undefined;
  if (!ctx.mock) {
    const client = new WorkerClient('sound', createSoundWorker);
    const gameDirOf = gameDirResolver(ctx);
    backend = workerBackend(ctx, client, gameDirOf);
    app.on('before-quit', () => backend?.close());
    // warm the media index in the background when a forge index already exists (no 95 s rebuild at boot)
    const warm = setTimeout(async () => {
      try {
        const gameDir = await gameDirOf();
        if (!gameDir || !fs.existsSync((await soundBackendOptions(ctx, gameDir)).indexPath)) return;
        const st = await backend?.status();
        if (st && !st.ready) log(`sound backend not ready: ${st.error}`);
      } catch (e) {
        log(`sound warm-up failed: ${String(e)}`);
      }
    }, 3000);
    warm.unref?.();
  }
  const handle = createSoundHandler({ backend, log });
  ctx.provide('sound', { handle });

  const catalog = async (q: SoundCatalogQuery): Promise<SoundCatalogPage> => {
    const t: TagMap = tags.all();
    if (!q || !['banks', 'events', 'media'].includes(q.kind)) throw new Error(`bad catalog kind ${q?.kind}`);
    if (!backend) return pageItems(mockCatalogItems(q.kind), q, t);
    return backend.catalog(q, t);
  };
  ctx.handle('sound', {
    'sound:catalog': catalog,
    'sound:saveTags': (patch) => tags.apply(patch),
  });
}
