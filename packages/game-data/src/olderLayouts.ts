/**
 * Older map layouts: a map's World uids before its current one (`maps.ts` `worldIds[1..]`) that local replays
 * were recorded on (unit 140, docs/units/140-older-maps.md). The installed game holds only the current layout,
 * so these rounds need their own season's files (unit 76 / 80) or the opt-in current-layout view.
 *
 * Rows are printed by `bun packages/game-data/src/learn.ts --older` from the local Match Replays (no player
 * names) and copied here; edit them only by re-running it.
 *
 * Floors (`maps.ts` `floorsOf`): an older layout uses its own `levels` when it has them, else the current
 * layout's learned levels. Measured older layouts all sit on the current layout's z-origin (`currentDelta`: the
 * largest distance, in metres, from a well-used current level to the older rounds' nearest feet-height peak),
 * so the current bands also stand in for layouts without tracks (Y9S3: the legacy reader has none).
 */
import type { FloorLevel } from './floors';

export interface OlderLayout {
  mapKey: string;
  /** Seasons of the local replays on this World (`Y10S4`). */
  seasons: string[];
  rounds: number;
  /** Feet-height samples behind `currentDelta` / `levels` (none: header-only rounds). */
  samples?: number;
  /** Largest |Δz| (m) between the current layout's learned levels and this layout's peaks. */
  currentDelta?: number;
  /** Own levels, when the current layout has no learned levels or its levels do not match. */
  levels?: FloorLevel[];
}

export const OLDER_LAYOUTS: Record<string, OlderLayout> = {
  '837214085': { mapKey: 'clubhouse', seasons: ['Y9S3'], rounds: 6 },
  '1460220617': { mapKey: 'kanal', seasons: ['Y10S4'], rounds: 4, samples: 89682, currentDelta: 0.02 },
  '2609218856': {
    mapKey: 'presidential_plane',
    seasons: ['Y10S4'],
    rounds: 3,
    samples: 57505,
    levels: [
      { key: 'B', z: -4.99, share: 0.1112 },
      { key: '1F', z: 0.52, share: 0.2607 },
      { key: '2F', z: 4.01, share: 0.4835 },
      { key: 'R', z: 7.5, share: 0.0565 },
    ],
  },
  '126196841359': { mapKey: 'fortress', seasons: ['Y9S3'], rounds: 5 },
  '231702797556': { mapKey: 'oregon', seasons: ['Y10S4'], rounds: 5, samples: 86446, currentDelta: 0.03 },
  '237873412352': {
    mapKey: 'house',
    seasons: ['Y10S4'],
    rounds: 3,
    samples: 45558,
    levels: [
      { key: 'B', z: 0.52, share: 0.4813 },
      { key: '1F', z: 3.44, share: 0.3118 },
      { key: '2F', z: 7, share: 0.0935 },
      { key: 'R', z: 11.5, share: 0 },
    ],
  },
  '362605108559': { mapKey: 'outback', seasons: ['Y11S1'], rounds: 6, samples: 112467, currentDelta: 0.02 },
  '365284490964': { mapKey: 'emerald_plains', seasons: ['Y9S3'], rounds: 5 },
  '42090092951': {
    mapKey: 'coastline',
    seasons: ['Y10S4'],
    rounds: 3,
    samples: 44459,
    levels: [
      { key: '1F', z: 3, share: 0.6888 },
      { key: '2F', z: 6.48, share: 0.1798 },
      { key: 'R', z: 9.61, share: 0.0058 },
    ],
  },
  '88107330328': { mapKey: 'villa', seasons: ['Y9S3'], rounds: 5 },
};
