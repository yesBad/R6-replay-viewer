/**
 * Electron main entry (coordinator-owned). Boot order:
 *   data folder (R6_USER_DATA_DIR / portable, unit 125) → switches → privileged schemes → single-instance lock (a second launch hands
 *   its argv over and exits) → ready → context → domains → protocols → window.
 * Domain modules: app (here), settings/install/library (unit 18), assets (19), sound (14).
 */
import fs from 'node:fs';
import path from 'node:path';
import { IPC_CHANNEL_PATTERN, type IpcDomain, type IpcHandlers, type RoundRef } from '@r6/shared';
import { app, BrowserWindow, ipcMain, Menu } from 'electron';
import { registerApp } from './app';
import { registerAssets } from './assets';
import type { MainContext, MainServices } from './context';
import { registerDepot } from './depot';
import { registerInstall } from './install';
import { quietCancel } from './ipcCancel';
import { readLaunchOptions, replayFromArgv, replayFromPath, selftestPath } from './launch';
import { registerLibrary } from './library';
import { createLogService, type LogService, registerLogs } from './log';
import { applyDataRoot, canWriteDir, resolveDataRoot } from './portable';
import { registerProtocolHandlers, registerSchemesAsPrivileged } from './protocol';
import { registerSettings } from './settings';
import { registerSound } from './sound';
import { windowKeyAction } from './windowKeys';
import { WorkerClient } from './workers/client';
import createExtractWorker from './workers/extract.worker?nodeWorker';
import createParseWorker from './workers/parse.worker?nodeWorker';

// unit 125: R6_USER_DATA_DIR, else the portable build's folder next to its exe, else the default profile folder
const dataRoot = resolveDataRoot({
  env: process.env,
  execPath: process.execPath,
  isPackaged: app.isPackaged,
  exists: (p) => fs.existsSync(p),
  writable: canWriteDir,
});
applyDataRoot(app, dataRoot);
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
} else if (process.env.R6_GPU !== 'default') {
  // unit 107: laptops with integrated + dedicated graphics run the GPU process on the dedicated one (the 3D
  // view's context asks for `high-performance`, which Chromium honours only with this switch on Windows).
  // No effect with one GPU; R6_GPU=default leaves the choice to Windows (Settings › Display › Graphics).
  app.commandLine.appendSwitch('force_high_performance_gpu');
}
registerSchemesAsPrivileged();

/** What a second launch hands the running instance (`requestSingleInstanceLock` additionalData). */
interface OpenRequest {
  argv: string[];
  cwd: string;
}

function isOpenRequest(x: unknown): x is OpenRequest {
  const r = x as Partial<OpenRequest> | null | undefined;
  return (
    !!r && Array.isArray(r.argv) && r.argv.every((a) => typeof a === 'string') && typeof r.cwd === 'string'
  );
}

let mainWindow: BrowserWindow | null = null;
/** Set once the domains are registered (whenReady); opens before that only update `launch`. */
let ctx: MainContext | null = null;

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

/**
 * Open a replay the OS handed us after start-up (second instance, macOS open-file). Two delivery paths
 * so no open is lost however early it arrives:
 *   pull — it becomes the launch round, so a renderer that has not yet fetched app:getLaunchOptions
 *          (window still loading, or main not ready: registerLibrary then prefetches it) opens it;
 *   push — `app:openReplay`, for a renderer that already has its launch options. The renderer
 *          subscribes in the same effect pass that requests them, so any event sent after main answered
 *          that request is received (and then wins over the launch round it got).
 * Like a launch round from argv, it stays the launch round, so a renderer reload reopens it.
 */
function openReplay(file: string, via: string): void {
  const ref: RoundRef = { file };
  launch.round = ref;
  const c = ctx;
  if (!c) return;
  c.log('app', `open replay (${via}): ${file}`);
  // start parsing now (same as the launch round in registerLibrary); the player's getRound joins it
  if (!c.mock && !file.startsWith('mock://'))
    void c
      .use('library')
      .getRound(ref)
      .catch((e) => c.log('library', `open replay failed: ${String(e)}`));
  showWindow();
  c.emit('app:openReplay', ref);
}

function replayFromRequest(req: OpenRequest): string | undefined {
  return replayFromArgv(req.argv, { cwd: req.cwd, defaultApp: !!process.defaultApp });
}

// Single instance (off under e2e so tests can run apps side by side): a second launch — e.g. double-
// clicking a .rec while the app runs — hands its argv + cwd over as additionalData and exits at once.
const request: OpenRequest = { argv: process.argv, cwd: process.cwd() };
const primary = launch.e2e || app.requestSingleInstanceLock(request);
if (!primary) app.exit(0);
else boot();

function createContext(): MainContext {
  const userData = app.getPath('userData');
  const services: Partial<MainServices> = {};
  // unit 124: the log files come first, so every domain's log lines (and console errors) reach them. They live in
  // `ctx.paths.logs` (this one value; a portable build points Electron's logs path elsewhere before start-up).
  const logDir = dataRoot.mode === 'portable' ? app.getPath('logs') : path.join(userData, 'logs');
  const logs: LogService = createLogService(logDir);
  services.logs = logs;
  logs.logger.log(
    'info',
    'app',
    `start ${app.getVersion()} (${process.platform} ${process.arch}, Electron ${process.versions.electron})`,
  );
  const ctx: MainContext = {
    launch,
    mock: launch.mock,
    e2e: launch.e2e,
    isPackaged: app.isPackaged,
    dataRoot,
    paths: {
      userData,
      cacheDir: () => services.settings?.get().assets.cacheDir || path.join(userData, 'assets'),
      dataCache: path.join(userData, 'cache'),
      logs: logDir,
    },
    getWindow: () => mainWindow,
    emit: (event, payload) => {
      for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(event, payload);
    },
    handle: <D extends IpcDomain>(domain: D, handlers: IpcHandlers<D>) => {
      for (const [channel, fn] of Object.entries(handlers) as [string, (...a: unknown[]) => unknown][]) {
        if (!channel.startsWith(`${domain}:`) || !IPC_CHANNEL_PATTERN.test(channel))
          throw new Error(`bad channel ${channel}`);
        // unit 145: a cancelled request answers `IpcCancelled` (no "Error occurred in handler" in the console)
        const run = quietCancel(fn);
        ipcMain.handle(channel, (_e, ...args) => run(...args));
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
    log: (scope, msg, ...rest) => {
      console.log(`[${scope}]`, msg, ...rest);
      logs.logger.logArgs('info', scope, [msg, ...rest]);
    },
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
  // unit 147: no application menu, so the few menu shortcuts worth keeping are handled here (windowKeys.ts)
  win.webContents.on('before-input-event', (e, input) => {
    const action = windowKeyAction(input, !ctx.isPackaged);
    if (!action) return;
    e.preventDefault();
    if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
    else if (action === 'devtools') win.webContents.toggleDevTools();
    else win.webContents.reload();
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

function boot(): void {
  // macOS: Finder opens arrive as `open-file`, possibly before ready (then the file is the launch round).
  app.on('will-finish-launching', () => {
    app.on('open-file', (e, file) => {
      const replay = replayFromPath(file, { cwd: process.cwd() });
      if (!replay) return;
      e.preventDefault();
      openReplay(replay, 'open-file');
    });
  });

  app.whenReady().then(() => {
    // unit 147: no application menu. Electron's default one took Alt (focus the hidden menu bar, Alt+W/E/V/H
    // open its menus) and Ctrl chords (Ctrl+W closes the window), which the free camera binds (Ctrl down,
    // Alt slow). Windows-only app; F11 and the dev-build devtools / reload keys live in windowKeys.ts.
    Menu.setApplicationMenu(null);
    const c = createContext();
    registerSettings(c);
    registerLogs(c);
    registerInstall(c);
    registerApp(c);
    registerLibrary(c);
    registerAssets(c);
    registerDepot(c);
    registerSound(c);
    registerProtocolHandlers(c);
    // unit 124: renderer warnings and errors of every window go to the log
    app.on('web-contents-created', (_e, wc) => c.use('logs').attach(wc));
    mainWindow = createWindow(c);
    ctx = c;
    if (selftest) void runSelftest(mainWindow, selftest);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow(c);
    });
    app.on('before-quit', () => {
      c.use('logs').logger.log('info', 'app', 'quit');
      c.use('logs').logger.flush();
      void c.workers.parse.terminate();
      void c.workers.extract.terminate();
    });
  });

  // Electron warns that `argv` order is not guaranteed (and Chromium may add switches): prefer the
  // second instance's own argv + cwd from additionalData.
  app.on('second-instance', (_e, argv, workingDirectory, additionalData) => {
    const req = isOpenRequest(additionalData) ? additionalData : { argv, cwd: workingDirectory };
    const replay = replayFromRequest(req);
    if (replay) openReplay(replay, 'second-instance');
    else showWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
