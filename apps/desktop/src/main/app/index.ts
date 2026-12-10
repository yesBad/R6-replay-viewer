/** `app:*` handlers (coordinator-owned; extend via new channels only). */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, dialog, shell } from 'electron';
import type { MainContext } from '../context';
import { debugReportName, debugReportText } from './debugReport';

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
    // unit 124: the log folder, its files, and the debug report (diagnostics + the tail of the logs)
    'app:openLogs': async () => {
      const logs = ctx.use('logs');
      logs.logger.flush();
      fs.mkdirSync(logs.dir, { recursive: true });
      await shell.openPath(logs.dir);
    },
    'app:getLogInfo': () => {
      const logs = ctx.use('logs');
      return { dir: logs.dir, files: logs.file.list() };
    },
    'app:saveDebugReport': async (q) => {
      const logs = ctx.use('logs');
      const now = Date.now();
      const opts = {
        title: 'Save debug report',
        defaultPath: path.join(app.getPath('desktop'), debugReportName(now)),
        filters: [{ name: 'Text', extensions: ['txt'] }],
      };
      const win = ctx.getWindow();
      const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (r.canceled || !r.filePath) return { canceled: true };
      const report = await ctx.use('diagnostics').report(q && typeof q === 'object' ? q : {});
      const text = debugReportText({ report, tail: logs.file.tail(256 * 1024), redact: logs.redact, now });
      fs.writeFileSync(r.filePath, text, 'utf8');
      ctx.log('app', `debug report saved (${text.length} characters)`);
      return { path: logs.redact(r.filePath), bytes: Buffer.byteLength(text) };
    },
  });
}
