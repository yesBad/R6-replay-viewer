/**
 * Electron main entry (coordinator-owned). Boot order:
 *   userData isolation → switches → privileged schemes → ready → context → domains → protocols → window.
 * Domain modules: app (here), settings/install/library (unit 18), assets (19), sound (14).
 */
import fs from 'node:fs';
import path from 'node:path';
import { IPC_CHANNEL_PATTERN, type IpcDomain, type IpcHandlers } from '@r6/shared';
import { app, BrowserWindow, ipcMain } from 'electron';
import { registerApp } from './app';
import { registerAssets } from './assets';
import type { MainContext, MainServices } from './context';
import { registerInstall } from './install';
import { readLaunchOptions, selftestPath } from './launch';
import { registerLibrary } from './library';
import { registerProtocolHandlers, registerSchemesAsPrivileged } from './protocol';
import { registerSettings } from './settings';
import { registerSound } from './sound';
import { WorkerClient } from './workers/client';
import createExtractWorker from './workers/extract.worker?nodeWorker';
import createParseWorker from './workers/parse.worker?nodeWorker';

if (process.env.R6_USER_DATA_DIR) app.setPath('userData', path.resolve(process.env.R6_USER_DATA_DIR));
const launch = readLaunchOptions();
const selftest = selftestPath();

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (launch.e2e) {
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('force-device-scale-factor', '1');
}
if (process.env.R6_SWGL === '1') {
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
}
registerSchemesAsPrivileged();

if (!launch.e2e && !app.requestSingleInstanceLock()) app.quit();

let mainWindow: BrowserWindow | null = null;

function createContext(): MainContext {
  const userData = app.getPath('userData');
  const services: Partial<MainServices> = {};
  const ctx: MainContext = {
    launch,
    mock: launch.mock,
    e2e: launch.e2e,
    isPackaged: app.isPackaged,
    paths: {
      userData,
      cacheDir: () => services.settings?.get().assets.cacheDir || path.join(userData, 'assets'),
      dataCache: path.join(userData, 'cache'),
      logs: path.join(userData, 'logs'),
    },
    getWindow: () => mainWindow,
    emit: (event, payload) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(event, payload);
    },
    handle: <D extends IpcDomain>(domain: D, handlers: IpcHandlers<D>) => {
      for (const [channel, fn] of Object.entries(handlers) as [string, (...a: unknown[]) => unknown][]) {
        if (!channel.startsWith(`${domain}:`) || !IPC_CHANNEL_PATTERN.test(channel))
          throw new Error(`bad channel ${channel}`);
        ipcMain.handle(channel, (_e, ...args) => fn(...args));
      }
    },
    provide: (name, service) => {
      services[name] = service;
    },
    use: (name) => {
      const s = services[name];
      if (!s) throw new Error(`main service '${name}' not registered`);
      return s as MainServices[typeof name];
    },
    workers: {
      parse: new WorkerClient('parse', createParseWorker),
      extract: new WorkerClient('extract', createExtractWorker),
    },
    log: (scope, msg, ...rest) => console.log(`[${scope}]`, msg, ...rest),
  };
  return ctx;
}

function createWindow(ctx: MainContext): BrowserWindow {
  const win = new BrowserWindow({
    width: 1600,
    height: 900,
    minWidth: 1100,
    minHeight: 640,
    show: false,
    backgroundColor: '#0C0F16',
    title: 'R6 Replay Viewer',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: !ctx.e2e,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => {
    if (selftest) win.showInactive();
    else win.show();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost') && !url.startsWith('file://')) e.preventDefault();
  });
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
  return win;
}

async function runSelftest(win: BrowserWindow, out: string): Promise<void> {
  win.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning') console.log(`[renderer:${e.level}] ${e.message}`);
  });
  const deadline = Date.now() + 60_000;
  let ok = false;
  while (Date.now() < deadline) {
    ok = await win.webContents
      .executeJavaScript(
        'Boolean(window.__r6test && ["engine", "map", "hud"].every((f) => window.__r6test.isReady(f)))',
      )
      .catch(() => false);
    if (ok) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const ready = await win.webContents
    .executeJavaScript('JSON.stringify(window.__r6test ? window.__r6test.ready : {})')
    .catch(() => '{}');
  console.log(`[selftest] ready ${ready}`);
  await new Promise((r) => setTimeout(r, 1500));
  const img = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, img.toPNG());
  console.log(`[selftest] ${ok ? 'ok' : 'TIMEOUT'} → ${out}`);
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(() => {
  const ctx = createContext();
  registerSettings(ctx);
  registerInstall(ctx);
  registerApp(ctx);
  registerLibrary(ctx);
  registerAssets(ctx);
  registerSound(ctx);
  registerProtocolHandlers(ctx);
  mainWindow = createWindow(ctx);
  if (selftest) void runSelftest(mainWindow, selftest);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow(ctx);
  });
  app.on('before-quit', () => {
    void ctx.workers.parse.terminate();
    void ctx.workers.extract.terminate();
  });
});

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
