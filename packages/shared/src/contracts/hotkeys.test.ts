import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FREE_CAM_SLOW_KEY,
  DEFAULT_HOTKEYS,
  FREE_CAM_MOVE_KEYS,
  freeCamSlowKeyAllowed,
} from './hotkeys';

describe('freeCamSlowKeyAllowed', () => {
  it('allows the default and free keys', () => {
    expect(freeCamSlowKeyAllowed(DEFAULT_FREE_CAM_SLOW_KEY)).toBe(true);
    for (const code of ['KeyG', 'KeyB', 'Numpad0', 'Quote']) expect(freeCamSlowKeyAllowed(code)).toBe(true);
  });

  it('refuses move keys, hotkeys, Ctrl / Alt / Meta and non-strings', () => {
    for (const code of FREE_CAM_MOVE_KEYS) expect(freeCamSlowKeyAllowed(code)).toBe(false);
    for (const code of Object.values(DEFAULT_HOTKEYS)) expect(freeCamSlowKeyAllowed(code)).toBe(false);
    for (const code of ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'OSRight'])
      expect(freeCamSlowKeyAllowed(code)).toBe(false);
    for (const v of ['', undefined, null, 7]) expect(freeCamSlowKeyAllowed(v)).toBe(false);
  });
});
