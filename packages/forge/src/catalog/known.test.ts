import { mapByWorldId } from '@r6/game-data';
import { describe, expect, it } from 'vitest';
import type { Forge } from '../core/forge';
import { decodeKnownRef, KNOWN_ICONS, resolveForgeName, safeResolve } from './index';
import { ICON_KEYS, validateKnownIcons } from './known';
import knownJson from './known-icons.json';

describe('known-icons.json', () => {
  it('matches the schema', () => {
    expect(validateKnownIcons(knownJson)).toEqual([]);
    expect(KNOWN_ICONS.version).toBe(1);
  });

  it('accounts for every IconKey and maps the majority', () => {
    const mapped = ICON_KEYS.filter((k) => KNOWN_ICONS.icons[k]);
    const unresolved = KNOWN_ICONS.unresolved ?? [];
    for (const k of ICON_KEYS) expect(mapped.includes(k) || unresolved.includes(k)).toBe(true);
    expect(mapped.length).toBeGreaterThan(ICON_KEYS.length / 2);
  });

  it('keys map art by known worldIds', () => {
    const entries = Object.entries(KNOWN_ICONS.mapArt);
    expect(entries.length).toBeGreaterThanOrEqual(12);
    for (const [worldId, ref] of entries) {
      const map = mapByWorldId(worldId);
      expect(map, worldId).toBeDefined();
      if (ref.map) expect(ref.map).toBe(map?.key);
    }
  });

  it('stores uids only (no image data)', () => {
    expect(JSON.stringify(knownJson).length).toBeLessThan(20_000);
  });
});

describe('validateKnownIcons', () => {
  const ok = { version: 1, build: 'X', icons: { kill: { uid: '42' } }, mapArt: { '7': { uid: '8' } } };

  it('accepts a minimal file', () => {
    expect(validateKnownIcons(ok)).toEqual([]);
  });

  it('reports bad shapes', () => {
    expect(validateKnownIcons(null)).toEqual(['root: not an object']);
    expect(validateKnownIcons({ ...ok, version: 2 })).toContain('version: must be 1');
    expect(validateKnownIcons({ ...ok, build: '' })).toContain('build: missing');
    expect(validateKnownIcons({ ...ok, icons: { nope: { uid: '1' } } })).toContain(
      'icons.nope: not an IconKey',
    );
    expect(validateKnownIcons({ ...ok, icons: { kill: { uid: '0x2a' } } })).toContain(
      'icons.kill.uid: not a decimal uid',
    );
    expect(validateKnownIcons({ ...ok, icons: { kill: { uid: '18446744073709551616' } } })).toContain(
      'icons.kill.uid: exceeds u64',
    );
    expect(validateKnownIcons({ ...ok, icons: { kill: { uid: '1', alt: ['x'] } } })).toContain(
      'icons.kill.alt[0]: not a decimal uid',
    );
    expect(validateKnownIcons({ ...ok, icons: { kill: { uid: '1', rect: [0.5, 0, 0.6, 1] } } })).toContain(
      'icons.kill.rect: expected [x, y, w, h] fractions inside 0..1',
    );
    expect(validateKnownIcons({ ...ok, icons: { kill: { uid: '1', image: 'data:' } } })).toContain(
      'icons.kill: unknown field "image"',
    );
    expect(validateKnownIcons({ ...ok, mapArt: { house: { uid: '1' } } })).toContain(
      'mapArt.house: key is not a decimal worldId',
    );
    expect(validateKnownIcons({ ...ok, unresolved: ['kill'] })).toContain(
      'unresolved: "kill" is also mapped in icons',
    );
    expect(validateKnownIcons({ ...ok, unresolved: ['bogus'] })).toContain(
      'unresolved: "bogus" is not an IconKey',
    );
    expect(validateKnownIcons({ ...ok, extra: 1 })).toContain('root: unknown field "extra"');
  });
});

describe('catalog helpers', () => {
  const forge = {
    index: { forgeIndexOf: (n: string) => (n === 'datapc64_ui_playgo.forge' ? 3 : -1) },
    read: () => {
      throw new Error('unreadable asset');
    },
  } as unknown as Forge;

  it('accepts short forge names and rejects unknown ones', () => {
    expect(resolveForgeName(forge, 'datapc64_ui_playgo.forge')).toBe(3);
    expect(resolveForgeName(forge, 'ui_playgo')).toBe(3);
    expect(resolveForgeName(forge, 'datapc64_ui_playgo')).toBe(3);
    expect(() => resolveForgeName(forge, 'nope')).toThrow('unknown forge: nope');
  });

  it('skips malformed and unreadable uids instead of throwing', async () => {
    expect(safeResolve(forge, 'abc')).toBeUndefined();
    expect(safeResolve(forge, '123')).toBeUndefined();
    expect(await decodeKnownRef(forge, { uid: '123', alt: ['456'] })).toBeUndefined();
  });
});
