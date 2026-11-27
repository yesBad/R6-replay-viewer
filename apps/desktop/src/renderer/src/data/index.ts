/**
 * Renderer data hooks (FROZEN names/return shapes). Each returns `{ data, error, loading }` (AsyncState)
 * unless noted. Caches are module-level so screens share results.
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
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { invoke, on } from '../bridge';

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
      p = fn();
      if (opts.cache !== false) {
        promiseCache.set(key, p);
        p.catch(() => promiseCache.delete(key));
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
      on('library:changed', () => {
        invalidate('library:list');
        setVer((v) => v + 1);
      }),
    [],
  );
  const st = useAsync(`library:list:${ver}`, () => invoke('library:list'));
  return {
    ...st,
    rescan: async () => {
      await invoke('library:rescan');
      invalidate('library:list');
      setVer((v) => v + 1);
    },
  };
}

export function useMatch(matchId: string | undefined): AsyncState<MatchDetail | null> {
  return useAsync(matchId ? `library:match:${matchId}` : null, () =>
    invoke('library:getMatch', matchId as string),
  );
}

export function roundKey(ref: RoundRef | { mock: number }): string {
  return 'mock' in ref
    ? `mock:${ref.mock}`
    : 'file' in ref
      ? `file:${ref.file}`
      : `${ref.matchId}#${ref.roundIndex}`;
}

export function useRound(ref: RoundRef | { mock: number } | undefined): AsyncState<RoundData> {
  return useAsync(ref ? `round:${roundKey(ref)}` : null, () => invoke('library:getRound', ref as RoundRef));
}

// ── settings (live store) ──
interface SettingsStore {
  settings: Settings;
  loaded: boolean;
}
export const useSettingsStore = create<SettingsStore>(() => ({ settings: defaultSettings(), loaded: false }));
let settingsInit = false;
function initSettings() {
  if (settingsInit) return;
  settingsInit = true;
  invoke('settings:get').then((s) => useSettingsStore.setState({ settings: s, loaded: true }));
  on('settings:changed', (s) => useSettingsStore.setState({ settings: s, loaded: true }));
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
  useEffect(() => on('assets:status', () => setVer((v) => v + 1)), []);
  return useAsync(`assets:status:${ver}`, () => invoke('assets:getStatus'), { cache: false });
}

/**
 * Re-key a cached asset hook whenever a job of `kind` finishes, so assets extracted after start-up
 * (first-run ui/sound jobs) show up without a restart.
 */
const jobDone = new Map<JobKind, { ver: number; jobId: string }>();
function useJobVersion(kind: JobKind, prefix: string): number {
  const [ver, setVer] = useState(() => jobDone.get(kind)?.ver ?? 0);
  useEffect(
    () =>
      on('assets:progress', (p) => {
        if (p.kind !== kind || p.state !== 'done') return;
        const cur = jobDone.get(kind);
        if (cur?.jobId !== p.jobId) {
          jobDone.set(kind, { ver: (cur?.ver ?? 0) + 1, jobId: p.jobId });
          invalidate(prefix);
        }
        setVer(jobDone.get(kind)?.ver ?? 0);
      }),
    [kind, prefix],
  );
  return ver;
}

export function useAssetManifest(): AsyncState<AssetManifest | null> {
  const ver = useJobVersion('ui', 'assets:manifest');
  return useAsync(`assets:manifest:${ver}`, () => invoke('assets:getManifest'));
}

export interface LoadedMapScene {
  manifestUrl: string;
  /** Base URL that manifest-relative uris resolve against. */
  baseUrl: string;
  manifest: MapSceneManifest;
}

export async function loadMapScene(worldId: string): Promise<LoadedMapScene | null> {
  const ref = await invoke('assets:ensureMapScene', worldId);
  if (!ref) return null;
  const res = await fetch(ref.manifestUrl);
  if (!res.ok) throw new Error(`mapscene manifest ${res.status}`);
  const manifest = (await res.json()) as MapSceneManifest;
  return { manifestUrl: ref.manifestUrl, baseUrl: ref.manifestUrl.replace(/[^/]+$/, ''), manifest };
}

export function useMapScene(worldId: string | undefined): AsyncState<LoadedMapScene | null> {
  return useAsync(worldId ? `mapscene:${worldId}` : null, () => loadMapScene(worldId as string));
}

export function useCharacters(round: RoundData | undefined): AsyncState<Record<string, CharacterAsset>> {
  const heroes = round
    ? [...new Set(round.players.map((p) => p.operator.heroName).filter((h): h is string => !!h))]
    : [];
  return useAsync(round ? `characters:${heroes.join(',')}` : null, async () => {
    const refs = await invoke('assets:ensureCharacters', heroes);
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
  const ver = useJobVersion('sound', 'assets:soundmap');
  return useAsync(`assets:soundmap:${ver}`, () => invoke('assets:getSoundMap'));
}
