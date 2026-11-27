/**
 * Where the sound backend finds its inputs. OWNER: unit 14.
 * Prefers unit 19's asset service (`ctx.use('assetService')`: `cacheDir()`, `indexPath()`,
 * `resolveOodle()`), probed per call and defensively — it may be absent (older trees), registered after
 * sound, or throw. Falls back to `ctx.paths.cacheDir()`, `R6_FORGE_INDEX` or
 * `<cacheDir>/index/forge-index.bin`, and `settings.assets.oodlePath`.
 * The game dir is resolved by the caller (settings / install detection, the same source the asset
 * service uses).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MainContext } from '../context';
import type { SoundBackendOptions } from './backend';

/** The members of unit 19's AssetService sound reads; each one is optional and checked at runtime. */
export interface AssetPathsService {
  cacheDir?(): string;
  indexPath?(): string;
  resolveOodle?(): Promise<{ ok?: boolean; path?: string }>;
}

type PathsContext = Pick<MainContext, 'use' | 'paths'>;

/** `ctx.use('assetService')` without requiring the service (or its MainServices augmentation). */
export function optionalAssetService(ctx: Pick<MainContext, 'use'>): AssetPathsService | undefined {
  try {
    const svc = (ctx.use as (name: string) => unknown)('assetService');
    return svc && typeof svc === 'object' ? (svc as AssetPathsService) : undefined;
  } catch {
    return undefined;
  }
}

/** Call (or read) `svc[name]` as a method; undefined when missing or when it throws/rejects. */
async function ask(svc: object | undefined, name: keyof AssetPathsService): Promise<unknown> {
  if (!svc) return undefined;
  try {
    const m = (svc as Record<string, unknown>)[name];
    return typeof m === 'function' ? await (m as () => unknown).call(svc) : await m;
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export interface SoundPathDeps {
  env?: Record<string, string | undefined>;
  exists?: (file: string) => boolean;
}

export async function resolveSoundOptions(
  ctx: PathsContext,
  gameDir: string,
  deps: SoundPathDeps = {},
): Promise<SoundBackendOptions> {
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? fs.existsSync;
  const svc = optionalAssetService(ctx);
  const cacheDir = str(await ask(svc, 'cacheDir')) ?? ctx.paths.cacheDir();
  const own = str(await ask(svc, 'indexPath'));
  const dev = str(env.R6_FORGE_INDEX);
  // the asset service seeds its cache index from R6_FORGE_INDEX lazily; read the dev index until it has
  const indexPath =
    own && (!dev || exists(own)) ? own : (dev ?? path.join(cacheDir, 'index', 'forge-index.bin'));
  const oodle = (await ask(svc, 'resolveOodle')) as { ok?: boolean; path?: unknown } | undefined;
  let configured: string | undefined;
  try {
    configured = str(ctx.use('settings').get().assets.oodlePath);
  } catch {
    configured = undefined;
  }
  const oodlePath = (oodle?.ok ? str(oodle.path) : undefined) ?? configured;
  return { gameDir, cacheDir, indexPath, oodlePath };
}
