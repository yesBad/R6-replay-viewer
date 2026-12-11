/**
 * Renderer data hooks (FROZEN names/return shapes). Each returns `{ data, error, loading }` (AsyncState)
 * unless noted. Caches are module-level so screens share results.
 *
 * Main → renderer events go through `subscribe` (./events.ts: one bridge listener per event, shared by
 * every hook). Round and map scene loads also feed the load signals (./loading.ts) the loading screen
 * reads (unit 32).
 */
import {
  type AssetManifest,
  type AssetStatus,
  type CharacterAsset,
  type DeepPartial,
  defaultSettings,
  type JobKind,
  type LaunchOptions,
  type MapSceneManifest,
  type MatchDetail,
  type MatchSummary,
  type RoundData,
  type RoundRef,
  type Settings,
  type SoundMap,
} from '@r6/shared';
import { useEffect, useMemo, useState } from 'react';
import { create } from 'zustand';
import { invoke } from '../bridge';
import { withAutoQuality } from '../features/settings/autoQuality';
import { assetBuildKey, assetBuildOptions, buildTag, liveAssetOptions, roundBuildKey } from './assetBuild';
import { currentLayoutFor } from './currentLayout';

export {
  chooseCurrentLayout,
  clearCurrentLayout,
  currentLayoutFor,
  onCurrentLayoutChange,
} from './currentLayout';

import { subscribe } from './events';
import { finishRound, initLoadSignals, trackMapScene, useLoadSignals } from './loading';
import { setPlayerNamesHidden, trackPlayerNames, useNamesVersion } from './playerNames';
import { RoundHolds } from './roundHolds';

export { assetBuildKey, assetBuildOptions, buildTag, roundBuildKey, setAssetBuild } from './assetBuild';
export { assetDemandToken, beginAssetDemand, endAssetDemand } from './demand';
export { subscribe, subscriptionStats } from './events';
export {
  initLoadSignals,
  ipcErrorMessage,
  type JobSignal,
  jobKey,
  type LoadSignals,
  type MapLoadSignal,
  type MapSceneSignal,
  mapLoadProgress,
  type RoundDelivery,
  type RoundSignal,
  refKey,
  useLoadSignals,
} from './loading';
export {
  applyPlayerNames,
  playerLabels,
  setPlayerNamesHidden,
  teamPlayerLabel,
  trackPlayerNames,
  useNamesVersion,
} from './playerNames';

export interface AsyncState<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
}

const promiseCache = new Map<string, Promise<unknown>>();

/** Run `fn` once per `key` (cached), re-render with its result. `key = null` → idle. */
export function useAsync<T>(
  key: string | null,
  fn: () => Promise<T>,
  opts: { cache?: boolean } = {},
): AsyncState<T> {
  const [state, setState] = useState<AsyncState<T>>({
    data: undefined,
    error: undefined,
    loading: key !== null,
  });
  useEffect(() => {
    if (key === null) {
      setState({ data: undefined, error: undefined, loading: false });
      return;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    let p = opts.cache === false ? undefined : (promiseCache.get(key) as Promise<T> | undefined);
    if (!p) {
      const mine = fn();
      p = mine;
      if (opts.cache !== false) {
        promiseCache.set(key, mine);
        // only its own entry: a released round request (unit 97) may fail after a new one took the key
        mine.catch(() => {
          if (promiseCache.get(key) === mine) promiseCache.delete(key);
        });
      }
    }
    p.then(
      (data) => alive && setState({ data, error: undefined, loading: false }),
      (e) =>
        alive &&
        setState({ data: undefined, error: e instanceof Error ? e.message : String(e), loading: false }),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

export function invalidate(prefix: string): void {
  for (const k of [...promiseCache.keys()]) if (k.startsWith(prefix)) promiseCache.delete(k);
}

// ── launch options ──
export function useLaunchOptions(): AsyncState<LaunchOptions> {
  return useAsync('launch', () => invoke('app:getLaunchOptions'));
}

// ── library ──
export function useLibrary(): AsyncState<MatchSummary[]> & { rescan(): Promise<void> } {
  const [ver, setVer] = useState(0);
  useEffect(
    () =>
      subscribe('library:changed', () => {
        invalidate('library:list');
        setVer((v) => v + 1);
      }),
    [],
  );
  const st = useAsync(`library:list:${ver}`, async () => withNames(await invoke('library:list')));
  // new identities when names are shown / hidden, so memoised rows pick up the relabelled data
  const names = useNamesVersion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `names` is the trigger
  const data = useMemo(() => st.data?.map((m) => ({ ...m })), [st.data, names]);
  return {
    ...st,
    data,
    rescan: async () => {
      await invoke('library:rescan');
      invalidate('library:list');
      setVer((v) => v + 1);
    },
  };
}

export function useMatch(matchId: string | undefined): AsyncState<MatchDetail | null> {
  const st = useAsync(matchId ? `library:match:${matchId}` : null, () => loadMatch(matchId as string));
  const names = useNamesVersion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `names` is the trigger
  const data = useMemo(() => (st.data ? { ...st.data } : st.data), [st.data, names]);
  return { ...st, data };
}

async function loadMatch(matchId: string): Promise<MatchDetail | null> {
  const m = await invoke('library:getMatch', matchId);
  return m ? (await withNames([m]))[0] : m;
}

/** `key`'s cached promise (the one `useAsync` shares), started with `fn` when there is none. */
function cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let p = promiseCache.get(key) as Promise<T> | undefined;
  if (!p) {
    const mine = fn();
    p = mine;
    promiseCache.set(key, mine);
    // only its own entry: a released round request (unit 97) may fail after a new one took the key
    mine.catch(() => {
      if (promiseCache.get(key) === mine) promiseCache.delete(key);
    });
  }
  return p;
}

/**
 * (additive, unit 101) Background loads outside React: the match and a round through the same cache as
 * `useMatch` / `useRound`, so a later hook for the same key gets the result at once (the next round's
 * destruction warm-up, features/destruction/nextRoundWarm.ts).
 */
export function prefetchMatch(matchId: string): Promise<MatchDetail | null> {
  return cached(`library:match:${matchId}`, () => loadMatch(matchId));
}
/**
 * Unit 97 releases a round request no view holds. A prefetch wants its round until it arrives or `signal`
 * aborts (the warm-up moved on), so it holds the key meanwhile, also when it shares a view's pending request.
 * Once nothing holds a pending request, it is released as usual.
 */
export function prefetchRound(ref: RoundRef, signal?: AbortSignal): Promise<RoundData> {
  initLoadSignals();
  const key = roundKey(ref);
  if (signal?.aborted) return Promise.reject(new Error('Round prefetch aborted'));
  const unhold = roundHolds.hold(key);
  signal?.addEventListener('abort', unhold, { once: true });
  const p = cached(`round:${key}`, () => {
    const load = loadRound(ref);
    // a failed background load leaves no error signal behind: opening the round later loads it afresh
    load.catch(() =>
      useLoadSignals.setState((s) => {
        const { [key]: _, ...rounds } = s.rounds;
        return { rounds };
      }),
    );
    // the cache holds the request itself, so a released request is forgotten (`dropped` matches it)
    return load;
  });
  const done = () => {
    signal?.removeEventListener('abort', unhold);
    unhold();
  };
  p.then(done, done);
  return p;
}

/** Replay data as the renderer shows it: player names hidden when the setting says so (./playerNames). */
async function withNames<T extends MatchSummary | MatchDetail | RoundData>(list: T[]): Promise<T[]> {
  await settingsReady();
  for (const d of list) trackPlayerNames(d);
  return list;
}

export function roundKey(ref: RoundRef | { mock: number }): string {
  return 'mock' in ref
    ? `mock:${ref.mock}`
    : 'file' in ref
      ? `file:${ref.file}`
      : `${ref.matchId}#${ref.roundIndex}`;
}

/** Drop a round's load signal (unit 97: its request was released or cancelled). */
function dropRoundSignal(key: string): void {
  useLoadSignals.setState((s) => {
    if (!(key in s.rounds)) return s;
    const rounds = { ...s.rounds };
    delete rounds[key];
    return { rounds };
  });
}

/**
 * Unit 97: a round request nobody shows any more is released (main stops its parse) and forgotten, so the next
 * open starts afresh with its own progress (./roundHolds.ts).
 */
const roundHolds = new RoundHolds({
  release: (handle) => {
    invoke('library:releaseRound', handle).catch(() => undefined); // older main / mock bridge: nothing to stop
  },
  dropped: (key, promise) => {
    if (promiseCache.get(`round:${key}`) === promise) promiseCache.delete(`round:${key}`);
    dropRoundSignal(key);
  },
  // unit 146: a finished round nobody shows, pushed out by newer ones (the next open loads it afresh)
  evicted: (key, promise) => {
    if (promiseCache.get(`round:${key}`) !== promise) return;
    promiseCache.delete(`round:${key}`);
    dropRoundSignal(key);
  },
});

let roundCancelInit = false;
/** Main confirms a cancelled request after its last progress event: drop whatever arrived in between. */
function initRoundCancel(): void {
  if (roundCancelInit) return;
  roundCancelInit = true;
  subscribe('library:roundCancelled', (c) => dropRoundSignal(roundKey(c.ref)));
}

export function useRound(ref: RoundRef | { mock: number } | undefined): AsyncState<RoundData> {
  initLoadSignals();
  initRoundCancel();
  const key = ref ? roundKey(ref) : null;
  // unit 97: while this view shows the round, its request stays wanted (released on unmount / round switch)
  useEffect(() => (key === null ? undefined : roundHolds.hold(key)), [key]);
  return useAsync(key === null ? null : `round:${key}`, () => loadRound(ref as RoundRef));
}

/**
 * `library:getRound` with its load signal closed when the reply arrives (progress: `library:roundProgress`).
 * A request released meanwhile (unit 97) ends without a done / error signal: nobody shows it any more.
 */
function loadRound(ref: RoundRef | { mock: number }): Promise<RoundData> {
  initLoadSignals();
  initRoundCancel();
  const key = roundKey(ref);
  return roundHolds.load(key, async (handle, released) => {
    try {
      const [round] = await withNames([await invoke('library:getRound', ref as RoundRef, { handle })]);
      if (!released()) finishRound(key);
      return round;
    } catch (e) {
      if (!released()) finishRound(key, e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      // a released request that settled before main could cancel it may have left a late progress event
      if (released() && !roundHolds.isPending(key)) dropRoundSignal(key);
    }
  });
}

// ── settings (live store) ──
interface SettingsStore {
  settings: Settings;
  loaded: boolean;
}
export const useSettingsStore = create<SettingsStore>(() => ({ settings: defaultSettings(), loaded: false }));
let settingsInit: Promise<void> | undefined;
function initSettings(): Promise<void> {
  if (settingsInit) return settingsInit;
  useSettingsStore.subscribe((st) => setPlayerNamesHidden(st.settings.ui.hidePlayerNames === true));
  subscribe('settings:changed', (s) => useSettingsStore.setState({ settings: s, loaded: true }));
  settingsInit = invoke('settings:get').then(
    // unit 107: the graphics defaults for this PC go in before anything loads with these settings. A
    // `settings:changed` that arrived meanwhile (also the one for the detection's own update) is newer than `s`.
    async (s) => {
      const next = await withAutoQuality(s);
      if (!useSettingsStore.getState().loaded) useSettingsStore.setState({ settings: next, loaded: true });
    },
    (e) => console.warn('[settings] load failed, using defaults', e),
  );
  return settingsInit;
}

/** Resolves once the stored settings are in (or failed to load): replay data waits for the names setting. */
export function settingsReady(): Promise<void> {
  return initSettings();
}

export function useSettings(): {
  settings: Settings;
  loaded: boolean;
  update(patch: DeepPartial<Settings>): Promise<Settings>;
} {
  initSettings();
  const { settings, loaded } = useSettingsStore();
  return { settings, loaded, update: updateSettings };
}

export async function updateSettings(patch: DeepPartial<Settings>): Promise<Settings> {
  const s = await invoke('settings:update', patch);
  useSettingsStore.setState({ settings: s, loaded: true });
  return s;
}

/** Non-hook access (engine systems). */
export function getSettings(): Settings {
  initSettings();
  return useSettingsStore.getState().settings;
}

export function useTeamColors(): [string, string] {
  return useSettings().settings.ui.teamColors;
}

// ── assets ──
export function useAssetStatus(): AsyncState<AssetStatus> {
  const [ver, setVer] = useState(0);
  useEffect(() => subscribe('assets:status', () => setVer((v) => v + 1)), []);
  return useAsync(`assets:status:${ver}`, () => invoke('assets:getStatus'), { cache: false });
}

/**
 * Re-key a cached asset hook whenever a job of `kind` finishes, so assets extracted after start-up
 * (first-run ui/sound jobs) show up without a restart. One module-level `assets:progress` listener feeds
 * every hook (see ./events.ts for why).
 */
const JOB_CACHE_PREFIX: Partial<Record<JobKind, string>> = {
  ui: 'assets:manifest',
  sound: 'assets:soundmap',
};
const useJobVersions = create<{ ver: Partial<Record<JobKind, { ver: number; jobId: string }>> }>(() => ({
  ver: {},
}));
let jobVersionsInit = false;
function initJobVersions(): void {
  if (jobVersionsInit) return;
  jobVersionsInit = true;
  subscribe('assets:progress', (p) => {
    const prefix = JOB_CACHE_PREFIX[p.kind];
    if (!prefix || p.state !== 'done') return;
    const cur = useJobVersions.getState().ver[p.kind];
    if (cur?.jobId === p.jobId) return;
    invalidate(prefix);
    useJobVersions.setState((s) => ({
      ver: { ...s.ver, [p.kind]: { ver: (cur?.ver ?? 0) + 1, jobId: p.jobId } },
    }));
  });
}
function useJobVersion(kind: JobKind): number {
  initJobVersions();
  return useJobVersions((s) => s.ver[kind]?.ver ?? 0);
}

export function useAssetManifest(): AsyncState<AssetManifest | null> {
  const ver = useJobVersion('ui');
  return useAsync(`assets:manifest:${ver}`, () => invoke('assets:getManifest'));
}

export interface LoadedMapScene {
  manifestUrl: string;
  /** Base URL that manifest-relative uris resolve against. */
  baseUrl: string;
  manifest: MapSceneManifest;
  /** Unit 140: the current World loaded in place of the round's older layout (the user's choice). */
  layoutOf?: string;
}

/** Why a build's MapScene job failed (its last job error), from the asset status; undefined when unknown. */
async function mapSceneFailure(worldId: string, buildKey?: string): Promise<string | undefined> {
  try {
    const s = await invoke('assets:getStatus');
    const st = buildKey ? s.builds?.[buildKey]?.mapScenes[worldId] : s.mapScenes[worldId];
    return st?.state === 'error' ? st.error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Unit 98: the last parsed map scene manifest of this session, by URL. A reload of the same map (quality
 * change, context restore, `engine.reloadMap`) skips the fetch and the parse of the ~10 MB JSON. It is
 * checked with a ranged read of the file's first bytes, which hold `builtAt` and the source stamp: a rebuild
 * (here or by another instance sharing the cache) changes them, or the size. A finished `mapScene` job drops
 * it too. Held weakly: the open round's map keeps it alive, a closed one lets it go.
 */
const MEMO_PREFIX = 512;
let manifestMemo: { url: string; bytes: number; prefix: string; ref: WeakRef<MapSceneManifest> } | null =
  null;
let manifestMemoInit = false;

async function fetchManifest(url: string): Promise<MapSceneManifest> {
  if (!manifestMemoInit) {
    manifestMemoInit = true;
    subscribe('assets:progress', (p) => {
      if (p.kind === 'mapScene' && p.state === 'done') manifestMemo = null;
    });
  }
  const memo = manifestMemo?.url === url ? manifestMemo : null;
  const kept = memo?.ref.deref();
  manifestMemo = null;
  if (memo && kept) {
    const res = await fetch(url, { headers: { Range: `bytes=0-${MEMO_PREFIX - 1}` } }).catch(() => null);
    if (res?.status === 206) {
      const total = Number(res.headers.get('content-range')?.split('/')[1]);
      const prefix = await res.text().catch(() => null);
      if (total === memo.bytes && prefix === memo.prefix) {
        manifestMemo = memo;
        return kept;
      }
    } else if (res?.ok) return remember(url, res); // no range support: that was the whole file
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`mapscene manifest ${res.status}`);
  return remember(url, res);
}

async function remember(url: string, res: Response): Promise<MapSceneManifest> {
  const text = await res.text();
  const manifest = JSON.parse(text) as MapSceneManifest;
  // the file's byte length (the manifest is ASCII JSON; a multi-byte character would only cost a re-fetch)
  manifestMemo = {
    url,
    bytes: Number(res.headers.get('content-length')) || text.length,
    prefix: text.slice(0, MEMO_PREFIX),
    ref: new WeakRef(manifest),
  };
  return manifest;
}

/** Drop the memoized manifest (tests). */
export function clearManifestMemo(): void {
  manifestMemo = null;
}

/**
 * Ensure (build if needed) and fetch a map scene manifest; null when no scene is available. `buildKey` = the game
 * build to take it from (default: the current round's, see assetBuild.ts). The manifest is memoized (see
 * `fetchManifest`). An older map layout the user chose to see with its current layout (./currentLayout.ts, unit 140)
 * still comes from the round's own build when that build is here (downloaded after the choice); otherwise the live
 * install's current World of that map loads instead (`layoutOf`), tracked under `worldId`.
 */
export async function loadMapScene(
  worldId: string,
  buildKey: string | undefined = assetBuildKey(),
): Promise<LoadedMapScene | null> {
  trackMapScene(worldId, 'ensuring');
  try {
    const stand = currentLayoutFor(worldId);
    let ref =
      !stand || buildKey ? await invoke('assets:ensureMapScene', worldId, assetBuildOptions(buildKey)) : null;
    // the round's own build could not provide the map (files missing, build failed): the live install's map
    // of the same world is closer to the game than the ghost map
    if (!ref && buildKey && !stand) {
      const why = await mapSceneFailure(worldId, buildKey);
      console.warn(
        `[map] ${worldId} unavailable from build ${buildKey}${why ? ` (${why})` : ''}; using the live install's map`,
      );
      ref = await invoke('assets:ensureMapScene', worldId, liveAssetOptions());
    }
    let layoutOf: string | undefined;
    if (!ref && stand) {
      ref = await invoke('assets:ensureMapScene', stand, liveAssetOptions());
      if (ref) layoutOf = stand;
    }
    if (!ref) {
      const why = await mapSceneFailure(stand ?? worldId);
      if (why)
        console.warn(`[map] ${stand ? `current layout ${stand} of ` : ''}${worldId} unavailable: ${why}`);
      trackMapScene(worldId, 'unavailable');
      return null;
    }
    trackMapScene(worldId, 'manifest');
    const manifest = await fetchManifest(ref.manifestUrl);
    trackMapScene(worldId, 'ready');
    return {
      manifestUrl: ref.manifestUrl,
      baseUrl: ref.manifestUrl.replace(/[^/]+$/, ''),
      manifest,
      ...(layoutOf ? { layoutOf } : {}),
    };
  } catch (e) {
    trackMapScene(worldId, 'error', e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export function useMapScene(worldId: string | undefined): AsyncState<LoadedMapScene | null> {
  const key = assetBuildKey();
  const stand = currentLayoutFor(worldId);
  return useAsync(worldId ? `mapscene:${buildTag(key)}:${worldId}${stand ? `>${stand}` : ''}` : null, () =>
    loadMapScene(worldId as string, key),
  );
}

export function useCharacters(round: RoundData | undefined): AsyncState<Record<string, CharacterAsset>> {
  const heroes = round
    ? [...new Set(round.players.map((p) => p.operator.heroName).filter((h): h is string => !!h))]
    : [];
  const build = roundBuildKey(round);
  return useAsync(round ? `characters:${buildTag(build)}:${heroes.join(',')}` : null, async () => {
    const refs = await invoke('assets:ensureCharacters', heroes, assetBuildOptions(build));
    const out: Record<string, CharacterAsset> = {};
    await Promise.all(
      Object.entries(refs).map(async ([h, r]) => {
        if (!r) return;
        const res = await fetch(r.manifestUrl);
        if (res.ok) out[h] = (await res.json()) as CharacterAsset;
      }),
    );
    return out;
  });
}

export function useSoundMap(): AsyncState<SoundMap | null> {
  const ver = useJobVersion('sound');
  return useAsync(`assets:soundmap:${ver}`, () => invoke('assets:getSoundMap'));
}
