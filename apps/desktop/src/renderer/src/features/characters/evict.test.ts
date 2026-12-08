import { afterEach, describe, expect, it } from 'vitest';
import { setMemoryFlags } from '../engine/memoryFlags';
import { evictStaleCharacters, type LoadedCharacter } from './assets';

const fake = (h: string) => ({ heroName: h, weapons: [] }) as unknown as LoadedCharacter;

afterEach(() => setMemoryFlags({ reset: true }));

describe('evictStaleCharacters', () => {
  it('keeps the heroes of the current and the previous round, drops older ones', () => {
    const loaded = new Map<string, LoadedCharacter>();
    for (const h of ['a', 'b']) loaded.set(h, fake(h));
    expect(evictStaleCharacters(loaded, ['a', 'b'])).toEqual([]);
    loaded.set('c', fake('c'));
    expect(evictStaleCharacters(loaded, ['a', 'c'])).toEqual([]); // b was used one round ago
    expect(evictStaleCharacters(loaded, ['a', 'c'])).toEqual(['b']);
    expect([...loaded.keys()].sort()).toEqual(['a', 'c']);
  });

  it('evicts nothing when the flag is off', () => {
    setMemoryFlags({ evictRoundCharacters: false });
    const loaded = new Map([['z', fake('z')]]);
    evictStaleCharacters(loaded, ['z']);
    evictStaleCharacters(loaded, []);
    expect(evictStaleCharacters(loaded, [])).toEqual([]);
    expect(loaded.has('z')).toBe(true);
  });
});
