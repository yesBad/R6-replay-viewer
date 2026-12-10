/**
 * Unit 135: the map layers a round loads. A World holds main layers (always loaded) and optional layers that the
 * game loads only when the round switches their tag on: through its game mode, game-mode settings or playlist
 * (the builder lists which layers each known one switches on, `manifest.layerSources`) or the header's
 * `additionaltags`. Everything else in an optional layer is never drawn in that round: objective props of other
 * modes, and set dressing such as the closed panels over Chalet's breakable windows (docs/units/135-breakable-shells.md).
 *
 * A round whose game mode the builder does not know draws every layer (the shipped behaviour before unit 135).
 */
import type { MapSceneManifest, RoundHeader } from '@r6/shared';
import { invoke } from '../../../bridge';
import { mapLoadTuning } from '../mapTuning';

export type LayerRound = Pick<RoundHeader, 'gameModeId' | 'playlistCategory' | 'additionalTags' | 'raw'>;

export interface RoundLayers {
  /** `round`: the round's layers; `all`: every layer (no optional layers, or the game mode is unknown). */
  mode: 'round' | 'all';
  /** Why every layer is drawn (`mode: 'all'`). */
  reason?: 'no-layers' | 'no-round' | 'unknown-mode' | 'switch-off';
  /** Optional layers in the manifest. */
  layers: number;
  /** Indices into `manifest.layers` this round switches on. */
  active: number[];
}

const tagList = (s: string | undefined): string[] => (s ?? '').split(/[\s,;|]+/).filter(Boolean);

/** Header values that may switch layers on: the game mode, every `gmsetting`, the playlist. */
export function layerActivators(round: LayerRound): string[] {
  const out = [String(round.gameModeId ?? '')];
  for (const [k, v] of round.raw ?? []) if (k === 'gmsetting' && v) out.push(v);
  const pl = round.playlistCategory ?? round.raw?.find(([k]) => k === 'playlistcategory')?.[1];
  if (pl) out.push(pl);
  return out.filter(Boolean);
}

/** Which optional layers the round loads (see the file comment). */
export function roundLayers(
  manifest: Pick<MapSceneManifest, 'layers' | 'layerSources'>,
  round: LayerRound | null | undefined,
): RoundLayers {
  const layers = manifest.layers ?? [];
  const all = (reason: RoundLayers['reason']): RoundLayers => ({
    mode: 'all',
    reason,
    layers: layers.length,
    active: layers.map((_, i) => i),
  });
  if (!layers.length) return all('no-layers');
  if (!round) return all('no-round');
  const sources = manifest.layerSources ?? {};
  if (!Object.hasOwn(sources, String(round.gameModeId ?? ''))) return all('unknown-mode');
  const on = new Set<number>();
  for (const a of layerActivators(round))
    for (const i of Object.hasOwn(sources, a) ? sources[a] : []) on.add(i);
  const extra = new Set(
    tagList(round.additionalTags ?? round.raw?.find(([k]) => k === 'additionaltags')?.[1]),
  );
  layers.forEach((l, i) => {
    if (extra.has(String(l.tag))) on.add(i);
  });
  return {
    mode: 'round',
    layers: layers.length,
    active: [...on].filter((i) => i >= 0 && i < layers.length).sort((a, b) => a - b),
  };
}

/**
 * Placement groups (indices into `placements`) the round does not draw: every layer they belong to is off.
 * Groups without `layers` belong to a main layer.
 */
export function skippedPlacements(
  manifest: Pick<MapSceneManifest, 'placements'>,
  rl: Pick<RoundLayers, 'mode' | 'active'>,
): number[] {
  if (rl.mode === 'all') return [];
  const on = new Set(rl.active);
  const out: number[] = [];
  (manifest.placements ?? []).forEach((p, i) => {
    if (p?.layers?.length && !p.layers.some((l) => on.has(l))) out.push(i);
  });
  return out;
}

/** A key for the layers a round loads (the map is reloaded when it changes; unit 99 keeps a loaded map). */
export function roundLayerKey(round: LayerRound | null | undefined): string {
  if (!round) return '';
  const add = tagList(round.additionalTags ?? round.raw?.find(([k]) => k === 'additionaltags')?.[1]);
  return [...layerActivators(round), ...add.map((t) => `+${t}`)].join(',');
}

/**
 * Launch options → `mapLoad.roundLayers` (e2e A/B of a first load: `R6_EXPERIMENT` is read before the map loads,
 * `engine.experiment` only after).
 */
export function applyLaunchRoundLayers(launch: {
  e2e?: boolean;
  experiment?: Record<string, unknown>;
}): void {
  if (!launch.e2e) return;
  const ml = launch.experiment?.mapLoad as { roundLayers?: unknown } | undefined;
  if (typeof ml?.roundLayers === 'boolean') mapLoadTuning.roundLayers = ml.roundLayers;
}

// the launch options arrive before the player screen (and so the first map load) exists
void invoke('app:getLaunchOptions').then(applyLaunchRoundLayers, () => undefined);
