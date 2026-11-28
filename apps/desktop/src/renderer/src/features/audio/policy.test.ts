import { describe, expect, it } from 'vitest';
import { cueAllowed, speedPolicy } from './policy';

describe('speed policy · unit 40 cue kinds', () => {
  it('plays impacts, melee and destruction up to 2×, and only key cues above', () => {
    for (const speed of [1, 1.75, 2]) {
      const p = speedPolicy(speed);
      expect(cueAllowed(p, 'impact', 35)).toBe(true);
      expect(cueAllowed(p, 'melee', 45)).toBe(true);
      expect(cueAllowed(p, 'destruction', 66)).toBe(true);
    }
    const fast = speedPolicy(3);
    expect(cueAllowed(fast, 'impact', 35)).toBe(false);
    expect(cueAllowed(fast, 'melee', 64)).toBe(false);
    expect(cueAllowed(fast, 'destruction', 66)).toBe(false);
    // the explosion itself stays a key cue
    expect(cueAllowed(fast, 'explosion', 95)).toBe(true);
  });
});
