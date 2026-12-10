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
 *   Converted media persist in `<cache>/sound/decoded/<fingerprint>-d<decoder>/` (./diskCache, unit 95),
 *   filed under the install fingerprint (forge names / sizes / mtimes, re-read at most every 30 s; a patch
 *   while the app runs turns the disk cache off until the next start, see BuildPin).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { PlugInfo, SoundCatalogPage, SoundCatalogQuery } from '@r6/shared';
import { app } from 'electron';
import { type ForgeStat, fingerprintOf } from '../assets/cache';
import type { MainContext } from '../context';
import { WorkerClient } from '../workers/client';
import type { SoundBackend, SoundBackendOptions, SoundMediaResult, SoundStatus } from './backend';
import { mockCatalogItems, pageItems, type TagMap } from './catalog';
import { BuildPin, type DiskScope, SoundDiskCache } from './diskCache';
import { createSoundHandler, type SoundHandlerOptions } from './handler';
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

/** `.forge` files of the install, read without blocking the main process (assets/cache `listForgeStats`). */
async function forgeStats(gameDir: string): Promise<ForgeStat[]> {
  let names: string[];
  try {
    names = (await fsp.readdir(gameDir)).filter((f) => f.toLowerCase().endsWith('.forge')).sort();
  } catch {
    return [];
  }
  const out = await Promise.all(
    names.map(async (name) => {
      try {
        const st = await fsp.stat(path.join(gameDir, name));
        return { name, size: st.size, mtimeMs: st.mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );
  return out.filter((f): f is ForgeStat => !!f);
}

const SCOPE_TTL_MS = 30_000;

/**
 * Disk cache scope (unit 95): `<cache>/sound/decoded` + the install fingerprint, memoised for 30 s.
 * Undefined (no disk cache) without an install or forge files, or once the install changed under the
 * running sound worker (BuildPin).
 */
function diskScopeResolver(
  ctx: MainContext,
  gameDirOf: () => Promise<string | undefined>,
): () => Promise<DiskScope | undefined> {
  let memo: { at: number; scope: DiskScope | undefined } | undefined;
  let pending: Promise<DiskScope | undefined> | undefined;
  const pin = new BuildPin();
  let patched = false;
  return () => {
    if (memo && Date.now() - memo.at < SCOPE_TTL_MS) return Promise.resolve(memo.scope);
    pending ??= (async () => {
      try {
        const gameDir = await gameDirOf();
        if (!gameDir) return undefined;
        const forges = await forgeStats(gameDir);
        if (!forges.length) return undefined;
        const { cacheDir } = await soundBackendOptions(ctx, gameDir);
        const build = fingerprintOf(forges);
        if (!pin.accepts(`${gameDir}|${cacheDir}`, build)) {
          if (!patched)
            ctx.log('sound', 'game files changed while running: sound disk cache off until restart');
          patched = true;
          return undefined;
        }
        return { root: path.join(cacheDir, 'sound', 'decoded'), build };
      } catch {
        return undefined;
      }
    })().then((scope) => {
      memo = { at: Date.now(), scope };
      pending = undefined;
      return scope;
    });
    return pending;
  };
}

export function registerSound(ctx: MainContext): void {
  const log = (msg: string) => ctx.log('sound', msg);
  const tags = createTagStore(path.join(ctx.paths.userData, 'sound-tags.json'), log);
  let backend: SoundBackend | undefined;
  let disk: SoundHandlerOptions['disk'];
  if (!ctx.mock) {
    const client = new WorkerClient('sound', createSoundWorker);
    const gameDirOf = gameDirResolver(ctx);
    backend = workerBackend(ctx, client, gameDirOf);
    disk = { cache: new SoundDiskCache(undefined, log), scope: diskScopeResolver(ctx, gameDirOf) };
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
  const handle = createSoundHandler({ backend, log, disk });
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
