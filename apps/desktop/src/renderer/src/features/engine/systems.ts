/**
 * Pre-wired feature registration (coordinator-owned, FROZEN): every engine feature exposes
 * `register(): void` from its index.ts and is imported here once. Units never edit this file.
 */
import { register as registerAudio } from '../audio';
import { register as registerCamera } from '../camera';
import { register as registerCharacters } from '../characters';
import { register as registerDecals } from '../decals';
import { register as registerDestruction } from '../destruction';
import { register as registerFx } from '../fx';
import { register as registerTactical } from '../tactical';
import { register as registerMap } from './mapSystem';

let done = false;
export function registerAllSystems(): void {
  if (done) return;
  done = true;
  registerMap();
  registerDestruction();
  registerDecals();
  registerCamera();
  registerTactical();
  registerCharacters();
  registerFx();
  registerAudio();
}
