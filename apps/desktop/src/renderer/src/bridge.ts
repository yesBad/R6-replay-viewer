/**
 * Typed access to main (`window.r6`). Outside Electron (Vitest/happy-dom, Storybook-like previews) a
 * built-in mock bridge answers every channel with @r6/shared mocks so components render standalone.
 * FROZEN: `invoke`, `on`, `isMockBridge`.
 */
import {
  createMockLibrary,
  createMockMatchDetail,
  createMockRound,
  createMockSoundMap,
  defaultSettings,
  type IpcArgs,
  type IpcChannel,
  type IpcEvent,
  type IpcEventMap,
  type IpcInvokeMap,
  type IpcResult,
  isIpcCancelled,
  MOCK_WORLD_ID,
  mapSceneUrl,
  mergeSettings,
  type R6Bridge,
} from '@r6/shared';

function createMockBridge(): R6Bridge {
  let settings = defaultSettings();
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const handlers: { [C in IpcChannel]?: (...a: IpcArgs<C>) => unknown } = {
    'app:getLaunchOptions': () => ({ e2e: false, mock: true }),
    'app:getInfo': () => ({
      version: '0.0.0',
      electron: '',
      chrome: '',
      node: '',
      platform: 'mock',
      userData: '',
      isPackaged: false,
    }),
    'install:detect': () => ({ exists: false }),
    'library:list': () => createMockLibrary(),
    'library:getMatch': (id) => createMockMatchDetail(id) ?? null,
    'library:getRound': (ref) =>
      'mock' in ref
        ? createMockRound(ref.mock)
        : 'matchId' in ref
          ? createMockRound({ matchId: ref.matchId, roundIndex: ref.roundIndex })
          : createMockRound(1),
    'settings:get': () => settings,
    'settings:update': (p) => {
      settings = mergeSettings(settings, p);
      for (const cb of listeners.get('settings:changed') ?? []) cb(settings);
      return settings;
    },
    'assets:getStatus': () => ({
      oodle: { found: false },
      index: { state: 'idle' },
      ui: { state: 'idle' },
      sound: { state: 'done' },
      mapScenes: {},
      characters: {},
      cacheDir: '',
    }),
    'assets:getManifest': () => null,
    'assets:findOodle': () => [],
    'assets:ensureMapScene': () => ({ worldId: MOCK_WORLD_ID, manifestUrl: mapSceneUrl(MOCK_WORLD_ID) }),
    'assets:ensureCharacters': () => ({}),
    'assets:ensureAnimLibrary': () => ({ ready: false, reason: 'no asset service' }),
    'assets:getSoundMap': () => createMockSoundMap(),
    'assets:diagnostics': () => ({ text: 'R6 Replay Viewer diagnostics (browser preview: no game files)' }),
    // unit 124
    'app:getLogInfo': () => ({ dir: '', files: [] }),
    'app:openLogs': () => undefined,
    'app:saveDebugReport': () => ({ canceled: true }),
    'assets:selfTest': () => ({
      at: Date.now(),
      ms: 0,
      checks: [
        { id: 'index', label: 'Forge index', state: 'skip', detail: 'browser preview: no game files' },
      ],
    }),
    'assets:attachmentFailures': () => ({}),
    'assets:weaponIcons': () => ({}), // unit 150: no game files in the browser preview
    'assets:cancelSelfTest': () => undefined,
    'assets:lastSelfTest': () => null,
    'sound:catalog': () => ({ items: [], total: 0 }),
  };
  return {
    invoke: (async (channel: IpcChannel, ...args: unknown[]) => {
      const h = handlers[channel] as ((...a: unknown[]) => unknown) | undefined;
      if (!h) throw new Error(`mock bridge: ${channel} not mocked`);
      return h(...args);
    }) as R6Bridge['invoke'],
    on: ((event: string, cb: (p: unknown) => void) => {
      let s = listeners.get(event);
      if (!s) {
        s = new Set();
        listeners.set(event, s);
      }
      s.add(cb);
      return () => s?.delete(cb);
    }) as R6Bridge['on'],
  };
}

let bridge: R6Bridge | undefined;
export function getBridge(): R6Bridge {
  bridge ??= (typeof window !== 'undefined' && window.r6) || createMockBridge();
  return bridge;
}
export function isMockBridge(): boolean {
  return !(typeof window !== 'undefined' && window.r6);
}

export function invoke<C extends keyof IpcInvokeMap>(channel: C, ...args: IpcArgs<C>): Promise<IpcResult<C>> {
  return getBridge()
    .invoke(channel, ...args)
    .then((r: unknown) => {
      // unit 145: main answers a cancelled request without rejecting (no handler error in its console); the
      // caller still sees the rejection Electron used to deliver
      if (isIpcCancelled(r)) throw ipcCancelledError(channel, r.r6Cancelled);
      return r as IpcResult<C>;
    });
}

/** The rejection a cancelled request used to arrive as ("Error invoking remote method …: AbortError: …"). */
export function ipcCancelledError(channel: string, message: string): Error {
  return new Error(`Error invoking remote method '${channel}': AbortError: ${message}`);
}

export function on<E extends IpcEvent>(event: E, cb: (payload: IpcEventMap[E]) => void): () => void {
  return getBridge().on(event, cb);
}
