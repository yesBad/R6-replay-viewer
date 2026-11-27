/**
 * Sound cue builder: RoundData + SoundMap → time-ordered SoundCue[] for the audio engine.
 * OWNER: unit 28. Signature frozen. Scaffold implementation: shots, kills and round phases only,
 * using `categories` fallbacks — the real implementation adds bursts/PLUG slices, footsteps, gadgets…
 */
import type { RoundData } from '../contracts/replay';
import type { SoundCategory, SoundCue, SoundMap } from '../contracts/sound';

export interface CueOptions {
  /** Player index used for "player perspective" sounds (1P shots), if any. */
  perspectivePlayer?: number;
}

function firstRecipe(map: SoundMap, cat: SoundCategory): string | undefined {
  return map.categories[cat]?.[0];
}

export function buildSoundCues(round: RoundData, map: SoundMap, _opts: CueOptions = {}): SoundCue[] {
  const cues: SoundCue[] = [];
  const shot = firstRecipe(map, 'shot.generic');
  const kill = firstRecipe(map, 'kill.confirm');
  const beep = firstRecipe(map, 'round.countdownBeep');
  for (const e of round.events) {
    if (e.kind === 'shot' && shot) {
      cues.push({ t: e.t, kind: 'shot', recipe: shot, playerIndex: e.player, followPlayer: e.player });
    } else if (e.kind === 'kill' && kill) {
      cues.push({ t: e.t, kind: 'kill', recipe: kill, playerIndex: e.killer });
    } else if (e.kind === 'phase' && e.phase === 'action' && beep) {
      cues.push({ t: e.t, kind: 'round', recipe: beep });
    }
  }
  return cues.sort((a, b) => a.t - b.t);
}
