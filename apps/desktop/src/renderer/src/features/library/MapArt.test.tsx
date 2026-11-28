import type { AssetManifest } from '@r6/shared';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapArt, mapArtCandidates, resolveMapArt } from './MapArt';

const state = vi.hoisted(() => ({ manifest: null as Pick<AssetManifest, 'mapArt'> | null }));
vi.mock('../../data', () => ({ useAssetManifest: () => ({ data: state.manifest }) }));

// Clubhouse: primary 407193663917, legacy 837214085. Oregon: primary 434715462383, alternate 231702797556.
const CLUBHOUSE_PRIMARY = '407193663917';
const CLUBHOUSE_LEGACY = '837214085';
const OREGON_PRIMARY = '434715462383';
const OREGON_ALT = '231702797556';

const entry = (url: string) => ({ url, w: 512, h: 256 });
const manifest = (ids: string[]): Pick<AssetManifest, 'mapArt'> => ({
  mapArt: Object.fromEntries(ids.map((id) => [id, entry(`r6asset://cache/ui/mapart/${id}.png`)])),
});

afterEach(() => {
  cleanup();
  state.manifest = null;
});

describe('mapArtCandidates', () => {
  it('tries the exact id first, then every id of the same map', () => {
    expect(mapArtCandidates(CLUBHOUSE_LEGACY)).toEqual([CLUBHOUSE_LEGACY, CLUBHOUSE_PRIMARY]);
    expect(mapArtCandidates(OREGON_PRIMARY)).toEqual([OREGON_PRIMARY, OREGON_ALT]);
  });

  it('widens by map key when the world id is unknown', () => {
    expect(mapArtCandidates('999', 'oregon')).toEqual(['999', OREGON_PRIMARY, OREGON_ALT]);
    expect(mapArtCandidates('999')).toEqual(['999']);
    expect(mapArtCandidates(undefined)).toEqual([]);
  });
});

describe('resolveMapArt', () => {
  it('prefers the exact world id', () => {
    const m = manifest([CLUBHOUSE_LEGACY, CLUBHOUSE_PRIMARY]);
    expect(resolveMapArt(m, CLUBHOUSE_LEGACY)?.worldId).toBe(CLUBHOUSE_LEGACY);
  });

  it("gives a secondary world id the primary id's art", () => {
    const r = resolveMapArt(manifest([OREGON_PRIMARY]), OREGON_ALT);
    expect(r).toEqual({ worldId: OREGON_PRIMARY, url: `r6asset://cache/ui/mapart/${OREGON_PRIMARY}.png` });
  });

  it('is undefined for unknown ids, a missing manifest, or only excluded candidates', () => {
    expect(resolveMapArt(manifest([OREGON_PRIMARY]), '999')).toBeUndefined();
    expect(resolveMapArt(null, OREGON_PRIMARY)).toBeUndefined();
    expect(
      resolveMapArt(manifest([OREGON_PRIMARY]), OREGON_ALT, undefined, [OREGON_PRIMARY]),
    ).toBeUndefined();
  });

  it('falls back to the cache url when the entry has none', () => {
    const r = resolveMapArt({ mapArt: { [OREGON_PRIMARY]: entry('') } }, OREGON_ALT);
    expect(r?.url).toContain(`ui/mapart/${OREGON_PRIMARY}.png`);
  });
});

describe('MapArt', () => {
  it("renders the primary id's art for a replay with a secondary world id", () => {
    state.manifest = manifest([CLUBHOUSE_PRIMARY]);
    render(<MapArt worldId={CLUBHOUSE_LEGACY} mapName="Clubhouse" />);
    const art = screen.getByTestId('map-art');
    expect(art.dataset.art).toBe('image');
    expect(art.dataset.artWorld).toBe(CLUBHOUSE_PRIMARY);
    expect(art.querySelector('img')?.getAttribute('src')).toBe(
      `r6asset://cache/ui/mapart/${CLUBHOUSE_PRIMARY}.png`,
    );
  });

  it('renders the glyph for an unknown world id', () => {
    state.manifest = manifest([CLUBHOUSE_PRIMARY, OREGON_PRIMARY]);
    render(<MapArt worldId="123456789" />);
    const art = screen.getByTestId('map-art');
    expect(art.dataset.art).toBe('glyph');
    expect(art.querySelector('img')).toBeNull();
  });

  it('moves to the next candidate, then the glyph, when images fail to load', () => {
    state.manifest = manifest([OREGON_ALT, OREGON_PRIMARY]);
    render(<MapArt worldId={OREGON_ALT} />);
    const art = screen.getByTestId('map-art');
    expect(art.dataset.artWorld).toBe(OREGON_ALT);
    fireEvent.error(art.querySelector('img') as HTMLImageElement);
    expect(art.dataset.artWorld).toBe(OREGON_PRIMARY);
    fireEvent.error(art.querySelector('img') as HTMLImageElement);
    expect(art.dataset.art).toBe('glyph');
  });
});
