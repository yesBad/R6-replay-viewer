/**
 * SoundMap builder (sound.md): weapon bank classifier (BNK_S_W_<Class>_<Weapon>: 3P single/auto/
 * suppressed, 1P, reloads), curated weapon → bank table, category rules → SoundMap of SoundRecipes,
 * persisted to `<cacheDir>/sound/soundmap.json`. OWNER: unit 17.
 * SCAFFOLD: returns the mock sound map (synthetic tones served by the mock r6snd handler).
 */
import { createMockSoundMap, type SoundMap } from '@r6/shared';
import type { JobContext, MediaIndex } from '../../contracts';

export async function buildSoundMap(_ctx: JobContext, _media: MediaIndex): Promise<SoundMap> {
  return createMockSoundMap();
}
