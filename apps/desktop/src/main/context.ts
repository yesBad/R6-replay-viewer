/**
 * MainContext (FROZEN): what every main-process domain module receives.
 *   registerX(ctx) → ctx.handle('x', handlers) + optional ctx.provide('x', service)
 * Cross-domain calls go through `ctx.use(name)` (services registry; augment `MainServices`).
 */

import type {
  AssetBuildOptions,
  DeepPartial,
  InstallInfo,
  IpcDomain,
  IpcEvent,
  IpcEventMap,
  IpcHandlers,
  LaunchOptions,
  MapSceneRef,
  RoundData,
  RoundRef,
  Settings,
} from '@r6/shared';
import type { BrowserWindow } from 'electron';
import type { DataRoot } from './portable';
import type { WorkerClient } from './workers/client';

export interface MainPaths {
  userData: string;
  /** Asset cache dir (settings.assets.cacheDir or <userData>/assets). */
  cacheDir(): string;
  /** Round/summary cache (<userData>/cache). */
  dataCache: string;
  logs: string;
}

/** Services domains expose to each other. Units add members by declaration merging. */
export interface MainServices {
  settings: { get(): Settings; update(patch: DeepPartial<Settings>): Promise<Settings> };
  install: { detect(): Promise<InstallInfo> };
  library: { getRound(ref: RoundRef | { mock: number }): Promise<RoundData> };
  /** `opts.buildKey` (phase 5): build the scene from that game build's files (unit 77); default = the live install. */
  assets: { ensureMapScene(worldId: string, opts?: AssetBuildOptions): Promise<MapSceneRef | null> };
  /** r6snd:// request handler (unit 14). */
  sound: { handle(request: Request): Promise<Response> };
}

export interface MainContext {
  launch: LaunchOptions;
  mock: boolean;
  e2e: boolean;
  isPackaged: boolean;
  /** Unit 125: where the data folder comes from (./portable.ts). */
  dataRoot?: DataRoot;
  paths: MainPaths;
  getWindow(): BrowserWindow | null;
  emit<E extends IpcEvent>(event: E, payload: IpcEventMap[E]): void;
  handle<D extends IpcDomain>(domain: D, handlers: IpcHandlers<D>): void;
  provide<K extends keyof MainServices>(name: K, service: MainServices[K]): void;
  use<K extends keyof MainServices>(name: K): MainServices[K];
  workers: { parse: WorkerClient; extract: WorkerClient };
  log(scope: string, msg: string, ...rest: unknown[]): void;
}
