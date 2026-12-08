/**
 * Depot domain (unit 75): downloaded game builds, the download queue, DepotDownloader's tool and login state,
 * and the `depot:*` IPC. See ./service/index.ts for the job pipeline, ./store for the builds folder, ./queue for
 * the queue and ./login for the QR login.
 *
 * Downloads are a fallback and never start by themselves: unit 76 (`ctx.use('builds')`) decides when a replay
 * needs one. Environment (tests, e2e): R6_DEPOT_TOOL, R6_DEPOT_BUILDS_DIR, R6_DEPOT_USERNAME, R6_DEPOT_LOGINID.
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseManifestListing, selectDepotFiles, toFilelist } from '@r6/forge';
import { buildForCode, buildForManifest, codesForManifest, manifestsForCode } from '@r6/game-data';
import { app } from 'electron';
import { inspectDllFile } from '../assets/oodle';
import type { MainContext } from '../context';
import { OodleFetcher } from './oodle';
import { DepotService, findToolUnder } from './service';
import { DEPOT_TOOL_RELEASE, depotTool, toolInstallDir } from './tool';

export type { BuildResolverApi, DepotServiceApi, DepotToolApi } from './contracts';
export { DepotService } from './service';

declare module '../context' {
  interface MainServices {
    /** Unit 75: the full depot service (tool, login, delete) for other main modules. */
    depotService: DepotService;
  }
}

function envLoginId(): number | undefined {
  const raw = process.env.R6_DEPOT_LOGINID?.trim();
  if (!raw) return undefined;
  const v = Number(raw);
  return Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff ? v : undefined;
}

export function registerDepot(ctx: MainContext): void {
  let oodle: OodleFetcher | undefined;
  let loggedIn = false;
  const service = new DepotService({
    userData: ctx.paths.userData,
    mock: ctx.mock,
    tool: depotTool,
    pinnedVersion: DEPOT_TOOL_RELEASE.version,
    // The pinned release's fixed folder (unit 72); the remembered login is keyed by this exe's location.
    findInstalledTool: (userData) => {
      const exe = path.join(toolInstallDir(userData, DEPOT_TOOL_RELEASE), DEPOT_TOOL_RELEASE.exe);
      return fs.existsSync(exe)
        ? exe
        : findToolUnder(path.join(userData, 'tools', 'DepotDownloader'), DEPOT_TOOL_RELEASE.exe);
    },
    listing: { parse: parseManifestListing, select: selectDepotFiles, toFilelist },
    catalog: {
      manifestsForCode,
      seasonForCode: (code) => buildForCode(code)?.season,
      codeForManifest: (depot, manifest) => buildForManifest(depot, manifest)?.code,
      codesForManifest,
    },
    settings: {
      get: () => ctx.use('settings').get(),
      update: (patch) => ctx.use('settings').update(patch),
    },
    env: {
      toolPath: process.env.R6_DEPOT_TOOL || undefined,
      buildsDir: process.env.R6_DEPOT_BUILDS_DIR || undefined,
      username: process.env.R6_DEPOT_USERNAME || undefined,
      loginId: envLoginId(),
    },
    liveInstall: async () => {
      const info = await ctx.use('install').detect();
      return info.exists && info.gameDir ? { gameDir: info.gameDir, manifests: info.manifests } : undefined;
    },
    emitStatus: (s) => {
      ctx.emit('depot:status', { ...s, oodle: oodle?.status() });
      // a fresh Steam login: fetch the Oodle DLL now if none is on this PC
      const now = s.login.state === 'remembered';
      if (now && !loggedIn) void oodle?.auto();
      loggedIn = now;
    },
    emitProgress: (j) => ctx.emit('depot:progress', j),
    emitQr: (p) => ctx.emit('depot:qr', p),
    log: (msg) => ctx.log('depot', msg),
  });

  oodle = new OodleFetcher({
    userData: ctx.paths.userData,
    mock: ctx.mock,
    fetchAppFiles: (o) => service.fetchAppFiles(o),
    hasLogin: () => service.hasLogin(),
    inspect: (file) => inspectDllFile(file),
    assets: () => {
      try {
        const a = ctx.use('assetService');
        return { resolveOodle: () => a.resolveOodle(), setOodlePath: (p) => a.setOodlePath(p) };
      } catch {
        return undefined;
      }
    },
    onChange: () => ctx.emit('depot:status', { ...service.status(), oodle: oodle?.status() }),
    log: (msg) => ctx.log('depot', service.redact(msg)),
  });
  loggedIn = service.hasLogin();

  ctx.provide('depot', service);
  ctx.provide('depotService', service);
  ctx.handle('depot', {
    'depot:getStatus': () => ({ ...service.status(), oodle: oodle?.status() }),
    'depot:installTool': () => service.installTool(),
    'depot:setToolPath': (p) => service.setToolPath(p),
    'depot:login': () => service.loginWithQr(),
    'depot:cancelLogin': () => service.cancelLogin(),
    'depot:logout': () => service.logout(),
    'depot:download': (req) => service.download(req),
    'depot:cancel': (jobId) => service.cancel(jobId),
    'depot:deleteBuild': (key) => service.deleteBuild(key),
    'depot:resolveReplay': async (q) => (await ctx.use('builds').resolve(q)).need,
    'depot:fetchOodle': (o) => (oodle as OodleFetcher).fetch(o ?? {}),
  });

  const rescan = () =>
    void service.refresh().catch((e) => ctx.log('depot', `builds scan failed: ${String(e)}`));
  // settings that move the builds folder or change the tool / login re-emit the status; a moved builds folder
  // cancels the downloads still writing into the old one
  let last = JSON.stringify(ctx.use('settings').get().depot ?? {});
  let lastDir = service.buildsDir();
  try {
    ctx.use('settingsStore').onChange((s) => {
      const next = JSON.stringify(s.depot ?? {});
      if (next === last) return;
      last = next;
      const dir = service.buildsDir();
      if (dir !== lastDir) {
        ctx.log('depot', `builds folder changed to ${dir}: cancelling downloads into ${lastDir}`);
        lastDir = dir;
        service.cancelAll();
      }
      rescan();
    });
  } catch {
    /* settings store not registered (tests) */
  }
  // quitting stops a running DepotDownloader (download or QR login) instead of leaving it behind
  app.on('before-quit', () => {
    oodle?.cancel();
    service.dispose();
  });
  rescan();
  // startup: no Oodle DLL anywhere and a remembered login → fetch it in the background
  setTimeout(() => void oodle?.auto(), 5_000).unref?.();
}
