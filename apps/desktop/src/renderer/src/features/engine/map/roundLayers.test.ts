import type { MapPlacementGroup, MapSceneManifest } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { MAP_LOAD_TUNING, mapLoadTuning } from '../mapTuning';
import { withoutPlacements } from './prepare';
import {
  applyLaunchRoundLayers,
  type LayerRound,
  roundLayerKey,
  roundLayers,
  skippedPlacements,
} from './roundLayers';

const BOMB = '327933806';
const SETTING = '245225394752';
const PLAYLIST = '245225348570';
const ALWAYS_TAG = '423855620';

/** Layers: 0 bomb sites, 1 window panels (nothing switches it on), 2 hostage, 3 the playlist-wide tag. */
const manifest: Pick<MapSceneManifest, 'layers' | 'layerSources'> = {
  layers: [
    { uid: '411149475010', tag: '2448843976' },
    { uid: '411149474887', tag: '387870817572' },
    { uid: '411149474990', tag: '466195353' },
    { uid: '411149475062', tag: ALWAYS_TAG },
  ],
  layerSources: {
    [BOMB]: [0],
    '400321939999': [2],
    [SETTING]: [0],
    '245225394751': [],
    [PLAYLIST]: [3],
  },
};

const round = (o: Partial<LayerRound> = {}): LayerRound => ({
  gameModeId: BOMB,
  playlistCategory: PLAYLIST,
  additionalTags: ALWAYS_TAG,
  raw: [
    ['gamemodeid', BOMB],
    ['gmsetting', '245225394751'],
    ['gmsetting', SETTING],
    ['gmsetting', '245225394901'],
    ['playlistcategory', PLAYLIST],
    ['additionaltags', ALWAYS_TAG],
  ],
  ...o,
});

const group = (layers?: number[], count = 2): MapPlacementGroup => ({
  mesh: 0,
  materials: [0],
  instances: { buffer: 0, byteOffset: 0, byteLength: count * 64 },
  count,
  kind: 'static',
  bounds: { min: [0, 0, 0], max: [1, 1, 1] },
  ...(layers ? { layers } : {}),
});

describe('round map layers (unit 135)', () => {
  it('switches on the layers of the mode, its settings, the playlist and the additional tags', () => {
    expect(roundLayers(manifest, round())).toEqual({ mode: 'round', layers: 4, active: [0, 3] });
    // another mode: its own objective layer
    expect(roundLayers(manifest, round({ gameModeId: '400321939999', raw: [] })).active).toEqual([2, 3]);
    // the playlist-wide tag from `additionaltags` alone
    expect(
      roundLayers(manifest, round({ playlistCategory: undefined, raw: [], additionalTags: ALWAYS_TAG }))
        .active,
    ).toEqual([0, 3]);
    // from the raw KV when the summary fields are missing
    expect(
      roundLayers(manifest, round({ playlistCategory: undefined, additionalTags: undefined })).active,
    ).toEqual([0, 3]);
  });

  it('draws every layer for an unknown mode, no round or no optional layers', () => {
    expect(roundLayers(manifest, round({ gameModeId: '1' }))).toMatchObject({
      mode: 'all',
      reason: 'unknown-mode',
      active: [0, 1, 2, 3],
    });
    expect(roundLayers(manifest, null)).toMatchObject({ mode: 'all', reason: 'no-round' });
    expect(roundLayers({}, round())).toEqual({ mode: 'all', reason: 'no-layers', layers: 0, active: [] });
  });

  it('skips groups whose layers are all off; main-layer groups always stay', () => {
    const m = { placements: [group(), group([1]), group([0]), group([1, 2]), group([1, 3])] };
    expect(skippedPlacements(m, roundLayers(manifest, round()))).toEqual([1, 3]);
    expect(skippedPlacements(m, { mode: 'all', active: [] })).toEqual([]);
  });

  it('keys the load on what switches layers on', () => {
    expect(roundLayerKey(round())).toBe(
      `${BOMB},245225394751,${SETTING},245225394901,${PLAYLIST},+${ALWAYS_TAG}`,
    );
    expect(roundLayerKey(null)).toBe('');
  });

  it('empties skipped groups and drops the breakables they hold', () => {
    const src = {
      meshes: [],
      placements: [group(), group([1], 3), group([1], 1)],
      bounds: { min: [0, 0, 0], max: [1, 1, 1] } as MapSceneManifest['bounds'],
      breakables: [
        {
          id: 0,
          entityUid: '1',
          kind: 'glass',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          intact: [1, 0, 1, 1],
          fragments: [],
        },
        {
          id: 1,
          entityUid: '2',
          kind: 'wall',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          intact: [0, 1],
          fragments: [],
        },
        {
          id: 2,
          entityUid: '3',
          kind: 'wall',
          bounds: { min: [0, 0, 0], max: [1, 1, 1] },
          intact: [0, 0, 2, 0],
          fragments: [],
        },
      ],
    } as unknown as Parameters<typeof withoutPlacements>[0];
    expect(withoutPlacements(src, [])).toBe(src);
    const out = withoutPlacements(src, [1, 2]);
    expect(out.placements.map((p) => p.count)).toEqual([2, 0, 0]);
    expect(out.breakables?.map((b) => b.id)).toEqual([1, 2]);
    expect(src.placements[1].count).toBe(3); // the input is left alone
  });

  it('takes the switch from the launch options of an e2e run only', () => {
    applyLaunchRoundLayers({ e2e: false, experiment: { mapLoad: { roundLayers: false } } });
    expect(mapLoadTuning.roundLayers).toBe(true);
    applyLaunchRoundLayers({ e2e: true, experiment: { mapLoad: { roundLayers: false } } });
    expect(mapLoadTuning.roundLayers).toBe(false);
    Object.assign(mapLoadTuning, MAP_LOAD_TUNING);
  });
});
