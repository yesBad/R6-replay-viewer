/**
 * Sound Lab (FROZEN export `SoundLabScreen`; unit 17 owns). Browse/search the SoundMap's recipes by
 * category, weapons and the install catalog (`sound:catalog`), preview layers from
 * `r6snd://media/<id>.(ogg|wav)` (PLUG bursts by slice), inspect provenance and save tag overrides
 * (`sound:saveTags`) that the next sound map build applies.
 */
import type {
  SoundCatalogItem,
  SoundCatalogPage,
  SoundCatalogQuery,
  SoundCategory,
  SoundMap,
} from '@r6/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import { clsx } from 'clsx';
import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '../../bridge';
import { useSoundMap } from '../../data';
import { markReady, registerTestHook } from '../../test/r6test';
import { Button, Spinner } from '../../ui';
import {
  CatalogDetail,
  Chip,
  ConfidenceChip,
  PlayButton,
  playUrl,
  RecipeDetail,
  WeaponDetail,
} from './components';
import {
  coverage,
  deriveCatalog,
  FAMILIES,
  filterRows,
  fmtSec,
  type RecipeRow,
  recipeRows,
  rpm,
  type WeaponRow,
  weaponRows,
} from './model';
import { preview } from './preview';

type Tab = 'recipes' | 'weapons' | 'catalog';

function usePreviewStats() {
  return useSyncExternalStore(preview.subscribe, () => preview.stats);
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'accent' }) {
  return (
    <div className="flex flex-col items-end border-l border-border pl-4">
      <span className="font-mono text-[10px] uppercase tracking-widest text-slate">{label}</span>
      <span
        className={clsx(
          'font-num text-2xl font-semibold leading-none tabular',
          tone === 'accent' ? 'text-accent' : 'text-white',
        )}
      >
        {value}
      </span>
    </div>
  );
}

function TabButton({
  id,
  tab,
  setTab,
  children,
}: {
  id: Tab;
  tab: Tab;
  setTab(t: Tab): void;
  children: string;
}) {
  return (
    <button
      type="button"
      data-testid={`tab-${id}`}
      onClick={() => setTab(id)}
      className={clsx(
        'h-11 border-b-4 px-1 font-display text-base font-semibold uppercase tracking-wider transition-colors duration-150 ease-in',
        tab === id ? 'border-accent text-white' : 'border-transparent text-muted hover:text-white',
      )}
    >
      {children}
    </button>
  );
}

function NavItem({
  active,
  dim,
  count,
  onClick,
  children,
  sub,
}: {
  active: boolean;
  dim?: boolean;
  count?: number | string;
  onClick(): void;
  children: string;
  sub?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        'relative flex w-full items-center justify-between text-left transition-colors duration-150 ease-in',
        sub
          ? 'py-1 pl-7 pr-4 font-mono text-[11px]'
          : 'py-2 pl-5 pr-4 font-display text-sm font-semibold uppercase tracking-wider',
        active
          ? 'bg-raised text-white'
          : dim
            ? 'text-slate hover:text-muted'
            : 'text-muted hover:bg-raised/50 hover:text-white',
      )}
    >
      {active && <span className="absolute inset-y-0 left-0 w-1 bg-accent" />}
      <span className="truncate">{children}</span>
      {count !== undefined && <span className="font-mono text-[11px] text-slate">{count}</span>}
    </button>
  );
}

function RecipeRowView({ row, selected, onSelect }: { row: RecipeRow; selected: boolean; onSelect(): void }) {
  const r = row.recipe;
  const layers = r.variants.reduce((a, v) => a + v.length, 0);
  const dur = Math.max(
    0,
    ...r.variants.flatMap((v) => v.map((l) => (l.durationSec ?? 0) + l.delayMs / 1000)),
  );
  return (
    // biome-ignore lint/a11y/useSemanticElements: the row hosts a nested play button
    <div
      role="button"
      tabIndex={0}
      data-testid="recipe-row"
      data-recipe={row.id}
      onClick={onSelect}
      onKeyDown={(e) => {
        // keys on the nested play button are its own (Enter there already clicks it)
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') void preview.playRecipe(r);
        if (e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={clsx(
        'relative grid h-12 cursor-pointer grid-cols-[28px_minmax(0,1fr)_76px_44px_64px_72px] items-center gap-3 border-b border-border px-4 outline-none transition-colors duration-150 ease-in focus-visible:bg-raised/70',
        selected ? 'bg-raised' : 'hover:bg-raised/50',
      )}
    >
      {selected && <span className="absolute inset-y-0 left-0 w-1 bg-accent" />}
      <PlayButton label={`Play ${r.label ?? r.id}`} onPlay={() => void preview.playRecipe(r)} />
      <div className="min-w-0">
        <div className="truncate font-display text-[15px] font-semibold uppercase leading-5 tracking-wide">
          {r.label ?? r.id}
        </div>
        <div className="truncate font-mono text-[10px] leading-4 text-slate">{r.id}</div>
      </div>
      <Chip className="justify-self-start">{r.bus}</Chip>
      <span className="text-right font-num text-base tabular text-muted">{r.priority}</span>
      <span className="text-right font-mono text-[11px] text-slate">
        {r.plug
          ? `${r.plug.slices.length} sl`
          : `${r.variants.length}×${layers === r.variants.length ? 1 : Math.round(layers / r.variants.length)}`}
        <br />
        {fmtSec(dur || undefined)}
      </span>
      <span className="justify-self-end">
        <ConfidenceChip c={r.source?.confidence} />
      </span>
    </div>
  );
}

function RecipeList({
  rows,
  selected,
  onSelect,
}: {
  rows: RecipeRow[];
  selected?: string;
  onSelect(id: string): void;
}) {
  const parent = useRef<HTMLDivElement>(null);
  const virtual = rows.length > 200;
  const v = useVirtualizer({
    count: virtual ? rows.length : 0,
    getScrollElement: () => parent.current,
    estimateSize: () => 48,
    overscan: 12,
  });
  if (!rows.length)
    return (
      <div className="p-6 font-mono text-xs text-slate">
        No recipes match. Try another search or category.
      </div>
    );
  return (
    <div ref={parent} className="h-full overflow-auto" data-testid="recipe-list">
      {virtual ? (
        <div style={{ height: v.getTotalSize(), position: 'relative' }}>
          {v.getVirtualItems().map((it) => (
            <div
              key={rows[it.index].id}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                transform: `translateY(${it.start}px)`,
              }}
            >
              <RecipeRowView
                row={rows[it.index]}
                selected={rows[it.index].id === selected}
                onSelect={() => onSelect(rows[it.index].id)}
              />
            </div>
          ))}
        </div>
      ) : (
        rows.map((row) => (
          <RecipeRowView
            key={row.id}
            row={row}
            selected={row.id === selected}
            onSelect={() => onSelect(row.id)}
          />
        ))
      )}
    </div>
  );
}

function WeaponList({
  rows,
  selected,
  onSelect,
}: {
  rows: WeaponRow[];
  selected?: string;
  onSelect(k: string): void;
}) {
  if (!rows.length)
    return <div className="p-6 font-mono text-xs text-slate">No weapons in the sound map.</div>;
  return (
    <div className="h-full overflow-auto" data-testid="weapon-list">
      {rows.map((w) => (
        <button
          type="button"
          key={w.key}
          data-testid="weapon-row"
          onClick={() => onSelect(w.key)}
          className={clsx(
            'relative grid h-12 w-full grid-cols-[minmax(0,1fr)_auto_64px] items-center gap-3 border-b border-border px-4 text-left transition-colors duration-150 ease-in',
            w.key === selected ? 'bg-raised' : 'hover:bg-raised/50',
          )}
        >
          {w.key === selected && <span className="absolute inset-y-0 left-0 w-1 bg-accent" />}
          <div className="min-w-0">
            <div className="truncate font-display text-[15px] font-semibold uppercase tracking-wide">
              {w.displayName}
            </div>
            <div className="truncate font-mono text-[10px] text-slate">{w.weapon.bankName ?? w.key}</div>
          </div>
          <div className="flex flex-wrap justify-end gap-1">
            {w.weapon.npc.single && <Chip>3P 1</Chip>}
            {w.weapon.npc.auto && <Chip tone="accent">3P auto</Chip>}
            {(w.weapon.npc.silencedSingle || w.weapon.npc.silencedAuto) && <Chip tone="slate">supp</Chip>}
            {(w.weapon.player?.single || w.weapon.player?.auto) && <Chip tone="team">1P</Chip>}
            {!!w.weapon.reload?.length && <Chip tone="slate">reload {w.weapon.reload.length}</Chip>}
          </div>
          <span className="text-right font-num text-base tabular text-muted">
            {rpm(w.weapon.cadence) ?? '—'}
          </span>
        </button>
      ))}
    </div>
  );
}

const PAGE = 100;

function useCatalog(
  map: SoundMap | null | undefined,
  kind: SoundCatalogQuery['kind'],
  search: string,
  offset: number,
) {
  const [page, setPage] = useState<
    { data: SoundCatalogPage; derived: boolean; error?: string } | undefined
  >();
  useEffect(() => {
    let alive = true;
    const q: SoundCatalogQuery = { kind, search: search || undefined, offset, limit: PAGE };
    invoke('sound:catalog', q).then(
      (data) => {
        if (!alive) return;
        if (data.total > 0) setPage({ data, derived: false });
        else setPage({ data: deriveCatalog(map, q), derived: true });
      },
      (e) =>
        alive &&
        setPage({
          data: deriveCatalog(map, q),
          derived: true,
          error: e instanceof Error ? e.message : String(e),
        }),
    );
    return () => {
      alive = false;
    };
  }, [map, kind, search, offset]);
  return page;
}

function CatalogView({
  map,
  search,
  selected,
  onSelect,
}: {
  map: SoundMap | null | undefined;
  search: string;
  selected?: SoundCatalogItem;
  onSelect(it: SoundCatalogItem): void;
}) {
  const [kind, setKind] = useState<SoundCatalogQuery['kind']>(() =>
    Object.values(map?.recipes ?? {}).some((r) => r.source?.eventId !== undefined) ? 'events' : 'media',
  );
  // the page offset belongs to one (kind, search) pair; changing either starts at 0 again
  const pagerKey = `${kind}|${search}`;
  const [pager, setPager] = useState({ key: pagerKey, offset: 0 });
  const offset = pager.key === pagerKey ? pager.offset : 0;
  const setOffset = (o: number) => setPager({ key: pagerKey, offset: o });
  const page = useCatalog(map, kind, search, offset);
  return (
    <div className="flex h-full flex-col" data-testid="catalog">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        {(['banks', 'events', 'media'] as const).map((k) => (
          <Button key={k} size="sm" active={kind === k} onClick={() => setKind(k)}>
            {k}
          </Button>
        ))}
        <span className="ml-auto font-mono text-[11px] text-slate">
          {page
            ? `${page.data.total} ${kind}${page.derived ? ' · from sound map' : ' · install catalog'}`
            : 'loading…'}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!page && (
          <div className="flex items-center gap-2 p-4 font-mono text-xs text-muted">
            <Spinner /> Querying catalog…
          </div>
        )}
        {page?.data.items.map((it) => (
          // biome-ignore lint/a11y/useSemanticElements: the row hosts a nested play button
          <div
            role="button"
            tabIndex={0}
            key={`${it.kind}:${it.id}`}
            data-testid="catalog-row"
            onClick={() => onSelect(it)}
            onKeyDown={(e) => e.key === 'Enter' && onSelect(it)}
            className={clsx(
              'relative grid h-11 cursor-pointer grid-cols-[28px_minmax(0,1fr)_120px_64px] items-center gap-3 border-b border-border px-4 transition-colors duration-150 ease-in',
              selected?.kind === it.kind && selected.id === it.id ? 'bg-raised' : 'hover:bg-raised/50',
            )}
          >
            {it.previewUrl ? (
              <PlayButton label={`Play ${it.name ?? it.id}`} onPlay={() => void playUrl(it)} />
            ) : (
              <span />
            )}
            <div className="min-w-0">
              <div className="truncate font-mono text-xs text-white">{it.name ?? `${it.kind} ${it.id}`}</div>
              <div className="truncate font-mono text-[10px] text-slate">
                {it.id}
                {it.bankName ? ` · ${it.bankName}` : ''}
              </div>
            </div>
            <span className="truncate font-mono text-[10px] text-muted">
              {it.category ?? (it.tags ?? []).join(', ')}
            </span>
            <span className="text-right font-mono text-[11px] text-slate">
              {it.kind === 'bank' ? `${it.leafCount ?? 0}` : fmtSec(it.durationSec)}
            </span>
          </div>
        ))}
        {page?.error && <div className="p-4 font-mono text-xs text-accent">{page.error}</div>}
      </div>
      {page && page.data.total > PAGE && (
        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2 font-mono text-[11px] text-slate">
          {offset + 1}–{Math.min(page.data.total, offset + PAGE)} of {page.data.total}
          <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Prev
          </Button>
          <Button
            size="sm"
            disabled={offset + PAGE >= page.data.total}
            onClick={() => setOffset(offset + PAGE)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}

function StatusBar() {
  const s = usePreviewStats();
  return (
    <footer
      className="flex h-8 shrink-0 items-center gap-4 border-t border-border bg-raised/60 px-6 font-mono text-[11px] text-slate"
      data-testid="soundlab-status"
    >
      <span className={clsx('h-2 w-2', s.active ? 'bg-accent' : 'bg-border')} />
      <span>
        {s.active} playing · {s.played} played · {s.decoded} decoded ·{' '}
        <span className={s.errors ? 'text-accent' : undefined}>{s.errors} errors</span>
        {s.unavailable > 0 && <span className="text-yellow"> · {s.unavailable} unavailable</span>}
      </span>
      {s.lastUrl && <span className="truncate text-muted">{s.lastUrl}</span>}
      {s.lastError && <span className="truncate text-accent">{s.lastError}</span>}
      <span className="ml-auto">{s.contextState ? `audio ${s.contextState}` : 'audio idle'}</span>
    </footer>
  );
}

export function SoundLabScreen() {
  const { data: map, loading, error } = useSoundMap();
  const [tab, setTab] = useState<Tab>('recipes');
  const [query, setQuery] = useState('');
  const search = useDeferredValue(query);
  const [family, setFamily] = useState<string | undefined>();
  const [category, setCategory] = useState<SoundCategory | undefined>();
  const [selRecipe, setSelRecipe] = useState<string | undefined>();
  const [selWeapon, setSelWeapon] = useState<string | undefined>();
  const [selItem, setSelItem] = useState<SoundCatalogItem | undefined>();
  const [volume, setVolume] = useState(preview.volume);

  const rows = useMemo(() => recipeRows(map), [map]);
  const wrows = useMemo(() => weaponRows(map), [map]);
  const cov = useMemo(() => coverage(map), [map]);
  const filtered = useMemo(
    () => filterRows(rows, search, { family, category }),
    [rows, search, family, category],
  );
  const wfiltered = useMemo(() => {
    const t = search.toLowerCase().split(/\s+/).filter(Boolean);
    return wrows.filter((w) => t.every((x) => w.text.includes(x)));
  }, [wrows, search]);
  const familyCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(r.family, (m.get(r.family) ?? 0) + 1);
    return m;
  }, [rows]);

  const ready = !loading && map !== undefined;
  useEffect(() => {
    if (!ready) return;
    markReady('soundlab');
    return () => markReady('soundlab', false);
  }, [ready]);
  useEffect(
    () =>
      registerTestHook('soundlab', () => ({
        ...preview.stats,
        recipes: rows.length,
        weapons: wrows.length,
        covered: cov.covered,
      })),
    [rows.length, wrows.length, cov.covered],
  );
  useEffect(() => () => preview.stopAll(), []);

  // keep a valid selection
  const firstId = filtered[0]?.id;
  useEffect(() => {
    if (tab === 'recipes' && (!selRecipe || !map?.recipes[selRecipe]) && firstId) setSelRecipe(firstId);
  }, [tab, selRecipe, firstId, map]);
  const firstWeapon = wfiltered[0]?.key;
  useEffect(() => {
    if (tab === 'weapons' && (!selWeapon || !map?.weapons[selWeapon]) && firstWeapon)
      setSelWeapon(firstWeapon);
  }, [tab, selWeapon, firstWeapon, map]);

  const recipe = selRecipe ? map?.recipes[selRecipe] : undefined;
  const weapon = wrows.find((w) => w.key === selWeapon);

  return (
    <div
      className="flex h-full flex-col bg-bg text-white"
      data-testid="soundlab"
      data-ready={ready ? 'true' : undefined}
    >
      <header className="relative flex shrink-0 items-end justify-between gap-6 overflow-hidden border-b border-border bg-raised/40 px-6 pb-4 pt-5">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,rgba(255,61,44,0.10),transparent_55%)]" />
        <div className="relative">
          <h1 className="font-display text-4xl font-bold uppercase leading-none tracking-wide text-accent [text-shadow:0_0_2px_#151D30]">
            Sound Lab
          </h1>
          <p className="mt-1.5 text-sm text-muted">
            Game audio mapped from the installed Wwise banks — preview, trace and tag every sound the replay
            plays.
          </p>
        </div>
        <div className="relative flex items-end gap-4">
          <Stat label="Recipes" value={rows.length} />
          <Stat
            label="Categories"
            value={`${cov.covered}/${cov.total}`}
            tone={cov.missing.length ? 'accent' : undefined}
          />
          <Stat label="Weapons" value={wrows.length} />
          <div className="flex flex-col items-end border-l border-border pl-4">
            <span className="font-mono text-[10px] uppercase tracking-widest text-slate">Built</span>
            <span className="bg-info px-1.5 py-0.5 font-mono text-xs text-muted">
              {map?.builtAt ? map.builtAt.slice(0, 10) : '—'}
            </span>
          </div>
        </div>
      </header>

      <div className="flex shrink-0 items-center gap-6 border-b border-border px-6">
        <TabButton id="recipes" tab={tab} setTab={setTab}>
          Recipes
        </TabButton>
        <TabButton id="weapons" tab={tab} setTab={setTab}>
          Weapons
        </TabButton>
        <TabButton id="catalog" tab={tab} setTab={setTab}>
          Catalog
        </TabButton>
        <input
          data-testid="soundlab-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="SEARCH ID, LABEL, BANK, EVENT, MEDIA…"
          className="ml-4 h-8 w-80 border border-border bg-bg px-3 font-mono text-xs uppercase tracking-wide text-white placeholder:text-slate outline-none transition-colors duration-150 ease-in focus:border-accent"
        />
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-2 font-mono text-[11px] uppercase text-slate">
            Vol
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(e) => {
                const v = Number(e.target.value);
                setVolume(v);
                preview.setVolume(v);
              }}
              className="w-24 accent-[#ff3d2c]"
            />
          </label>
          <Button size="sm" data-testid="stop-all" onClick={() => preview.stopAll()}>
            Stop
          </Button>
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-2 p-6 font-mono text-xs text-muted">
          <Spinner /> Loading sound map…
        </div>
      )}
      {error && <div className="p-6 font-mono text-xs text-accent">{error}</div>}
      {ready && !map && (
        <div className="p-6">
          <h2 className="font-display text-2xl uppercase">No sound map yet</h2>
          <p className="mt-1 text-sm text-muted">
            Run the asset extraction (Settings) to index the game's sound banks; recipes appear here once the
            sound map is built.
          </p>
        </div>
      )}

      {ready && map && (
        <div className="grid min-h-0 flex-1 grid-cols-[232px_minmax(0,1fr)_400px]">
          <nav className="min-h-0 overflow-auto border-r border-border py-2" data-testid="soundlab-nav">
            {tab === 'recipes' ? (
              <>
                <NavItem
                  active={!family && !category}
                  count={rows.length}
                  onClick={() => {
                    setFamily(undefined);
                    setCategory(undefined);
                  }}
                >
                  All recipes
                </NavItem>
                {[...FAMILIES, { id: 'other', label: 'Other', categories: [] as SoundCategory[] }].map((f) =>
                  !familyCount.get(f.id) && f.id === 'other' ? null : (
                    <div key={f.id}>
                      <NavItem
                        active={family === f.id && !category}
                        dim={!familyCount.get(f.id)}
                        count={familyCount.get(f.id) ?? 0}
                        onClick={() => {
                          setFamily(f.id);
                          setCategory(undefined);
                        }}
                      >
                        {f.label}
                      </NavItem>
                      {family === f.id &&
                        f.categories.map((c) => (
                          <NavItem
                            key={c}
                            sub
                            active={category === c}
                            dim={!map.categories[c]?.length}
                            count={map.categories[c]?.length ?? '—'}
                            onClick={() => setCategory(c)}
                          >
                            {c}
                          </NavItem>
                        ))}
                    </div>
                  ),
                )}
                {!!cov.missing.length && (
                  <div className="mx-5 mt-4 border-t border-border pt-3 font-mono text-[10px] uppercase text-accent">
                    Missing: {cov.missing.join(', ')}
                  </div>
                )}
              </>
            ) : (
              <div className="px-5 py-2 font-mono text-[11px] leading-5 text-slate">
                {tab === 'weapons'
                  ? 'Weapon banks (BNK_S_W_<Class>_<Weapon>) classified by structure: gunfire plugin → auto (PLUG slices), RanSeq of mono PCM → 3P single, 3-channel PCM → 1P, adjacent event ids → reload parts.'
                  : 'Banks, events and media of the install (main `sound:catalog`); falls back to what the sound map references. Tag anything to route it to a category.'}
              </div>
            )}
          </nav>

          <section className="min-h-0 border-r border-border">
            {tab === 'recipes' && <RecipeList rows={filtered} selected={selRecipe} onSelect={setSelRecipe} />}
            {tab === 'weapons' && (
              <WeaponList rows={wfiltered} selected={selWeapon} onSelect={setSelWeapon} />
            )}
            {tab === 'catalog' && (
              <CatalogView map={map} search={search} selected={selItem} onSelect={setSelItem} />
            )}
          </section>

          <aside className="min-h-0 overflow-auto bg-raised/30 p-5">
            {tab === 'recipes' && recipe && <RecipeDetail r={recipe} map={map} />}
            {tab === 'weapons' && weapon && (
              <WeaponDetail
                w={weapon}
                map={map}
                onInspect={(id) => {
                  setQuery('');
                  setFamily(undefined);
                  setCategory(undefined);
                  setSelRecipe(id);
                  setTab('recipes');
                }}
              />
            )}
            {tab === 'catalog' &&
              (selItem ? (
                <CatalogDetail it={selItem} map={map} />
              ) : (
                <p className="font-mono text-xs text-slate">Select an item.</p>
              ))}
          </aside>
        </div>
      )}
      <StatusBar />
    </div>
  );
}
