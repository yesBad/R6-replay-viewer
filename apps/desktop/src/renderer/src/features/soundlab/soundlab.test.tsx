import { createMockSoundMap } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CATEGORIES,
  coverage,
  deriveCatalog,
  FAMILIES,
  filterRows,
  recipeRows,
  tagKeyFor,
  weaponRows,
} from './model';

const calls = vi.hoisted(() => ({ recipe: [] as string[], layer: [] as number[], plug: [] as string[] }));
vi.mock('./preview', () => ({
  preview: {
    stats: { played: 0, decoded: 0, errors: 0, unavailable: 0, active: 0 },
    volume: 0.8,
    subscribe: () => () => undefined,
    playRecipe: async (r: { id: string }) => {
      calls.recipe.push(r.id);
      return true;
    },
    playLayer: async (l: { mediaId: number }) => {
      calls.layer.push(l.mediaId);
      return true;
    },
    playPlug: async (r: { id: string }, mode: string) => {
      calls.plug.push(`${r.id}:${mode}`);
      return true;
    },
    stopAll: () => undefined,
    setVolume: () => undefined,
  },
  plugCadence: (p: { slices: { kind: string; start: number }[]; rate: number }) => {
    const s = p.slices.filter((x) => x.kind === 'shot');
    return s.length > 1 ? (s[1].start - s[0].start) / p.rate : undefined;
  },
}));

const { SoundLabScreen } = await import('./index');
const { installTestApi } = await import('../../test/r6test');

describe('Sound Lab model', () => {
  const map = createMockSoundMap();

  it('rows cover every recipe with a family and category', () => {
    const rows = recipeRows(map);
    expect(rows).toHaveLength(Object.keys(map.recipes).length);
    const click = rows.find((r) => r.id === 'mock.ui.click');
    expect(click).toMatchObject({ family: 'ui', category: 'ui.click' });
    expect(rows.find((r) => r.id === 'mock.weapon.auto')?.family).toBe('weapon');
    expect(rows.find((r) => r.id === 'mock.weapon.reload')?.family).toBe('reload');
    expect(coverage(map)).toEqual({ covered: 41, total: 41, missing: [] });
  });

  it('puts every category in exactly one family', () => {
    const inFamilies = FAMILIES.flatMap((f) => f.categories);
    expect([...inFamilies].sort()).toEqual([...CATEGORIES].sort());
    expect(CATEGORIES).toHaveLength(41);
  });

  it('searches by terms, family and category', () => {
    const rows = recipeRows(map);
    expect(filterRows(rows, 'explosion').every((r) => r.text.includes('explosion'))).toBe(true);
    expect(filterRows(rows, '', { family: 'footstep' })).toHaveLength(5);
    expect(filterRows(rows, '', { category: 'drone.engine' }).map((r) => r.id)).toEqual([
      'mock.drone.engine',
    ]);
    expect(filterRows(rows, '900100').map((r) => r.id)).toEqual(['mock.weapon.auto']);
    expect(filterRows(rows, 'nothing-matches-this')).toEqual([]);
  });

  it('lists weapons with their roles and derives a catalog from the map', () => {
    const w = weaponRows(map);
    expect(w).toHaveLength(Object.keys(map.weapons).length);
    const r4 = w.find((x) => x.key === 'r4_c');
    expect(r4?.displayName).toBe('R4-C');
    expect(r4?.roles.map((r) => r.label)).toEqual(['3P single', '3P auto', '1P single', 'Reload 1']);
    const media = deriveCatalog(map, { kind: 'media', offset: 0, limit: 5 });
    expect(media.total).toBeGreaterThan(5);
    expect(media.items).toHaveLength(5);
    expect(media.items[0].previewUrl).toMatch(/^r6snd:\/\/media\/\d+\.wav$/);
    expect(deriveCatalog(map, { kind: 'banks', offset: 0, limit: 10 }).total).toBe(0);
    expect(tagKeyFor(map.recipes['mock.ui.click'])).toBe('media:900003');
  });
});

describe('SoundLabScreen (mock bridge)', () => {
  beforeEach(() => {
    installTestApi();
    calls.recipe.length = 0;
    calls.layer.length = 0;
    calls.plug.length = 0;
  });
  afterEach(cleanup);

  it('renders recipes, previews, filters and switches tabs', async () => {
    render(<SoundLabScreen />);
    const root = await screen.findByTestId('soundlab');
    await waitFor(() => expect(root.dataset.ready).toBe('true'));
    expect(window.__r6test?.isReady('soundlab')).toBe(true);
    const rows = await screen.findAllByTestId('recipe-row');
    expect(rows.length).toBe(Object.keys(createMockSoundMap().recipes).length);

    // the first recipe is selected and its provenance shown
    expect(await screen.findByTestId('recipe-detail')).toBeTruthy();
    expect(screen.getByTestId('provenance').textContent).toContain('MOCK');

    // row play button → preview.playRecipe
    fireEvent.click(within(rows[0]).getByTestId('preview-play'));
    await waitFor(() => expect(calls.recipe).toHaveLength(1));

    // search narrows the list; select the auto weapon and play a burst
    fireEvent.change(screen.getByTestId('soundlab-search'), { target: { value: 'weapon.auto' } });
    await waitFor(() => expect(screen.getAllByTestId('recipe-row')).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId('recipe-row')[0]);
    expect(await screen.findByTestId('plug-strip')).toBeTruthy();
    fireEvent.click(screen.getByTestId('plug-burst'));
    await waitFor(() => expect(calls.plug).toEqual(['mock.weapon.auto:burst']));
    fireEvent.click(screen.getAllByTestId('layer-play')[0]);
    await waitFor(() => expect(calls.layer).toEqual([900100]));

    // weapons tab
    fireEvent.change(screen.getByTestId('soundlab-search'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('tab-weapons'));
    expect((await screen.findAllByTestId('weapon-row')).length).toBe(17);
    expect(await screen.findByTestId('weapon-detail')).toBeTruthy();

    // catalog tab falls back to the sound map (mock `sound:catalog` is empty)
    fireEvent.click(screen.getByTestId('tab-catalog'));
    expect((await screen.findAllByTestId('catalog-row')).length).toBeGreaterThan(5);
    expect(screen.getByTestId('catalog').textContent).toContain('from sound map');
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('catalog-row')[0]);
    });
    expect(await screen.findByTestId('catalog-detail')).toBeTruthy();
    expect(screen.getByTestId('tag-form')).toBeTruthy();
  });
});
