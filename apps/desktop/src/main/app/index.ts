/** `app:*` handlers (coordinator-owned; extend via new channels only). */
import os from 'node:os';
import { app, dialog, shell } from 'electron';
import type { MainContext } from '../context';

export function registerApp(ctx: MainContext): void {
  ctx.handle('app', {
    'app:getLaunchOptions': () => ctx.launch,
    'app:getInfo': () => ({
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      userData: ctx.paths.userData,
      isPackaged: app.isPackaged,
      // unit 125
      dataMode: ctx.dataRoot?.mode,
      dataFallback: ctx.dataRoot?.fallback,
    }),
    // unit 99: the renderer's keep-the-3D-view policy (engine/engineKeep.ts)
    'app:getMemoryInfo': () => ({ totalBytes: os.totalmem(), freeBytes: os.freemem() }),
    'app:showOpenDialog': async (o) => {
      const win = ctx.getWindow();
      const opts = {
        title: o.title,
        defaultPath: o.defaultPath,
        filters: o.filters,
        properties: [o.directory ? 'openDirectory' : 'openFile'] as ('openDirectory' | 'openFile')[],
      };
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      return r.canceled ? null : r.filePaths;
    },
    'app:openExternal': async (url) => {
      if (!/^https:\/\//.test(url)) throw new Error('only https URLs');
      await shell.openExternal(url);
    },
    'app:openPath': async (p) => {
      await shell.openPath(p);
    },
  });
}
