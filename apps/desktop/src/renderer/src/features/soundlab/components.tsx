/** Sound Lab building blocks (Siege X look: hard edges, condensed caps, mono chips, accent bars). */
import type { SoundCatalogItem, SoundCategory, SoundMap, SoundRecipe, SoundTagPatch } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useState } from 'react';
import { invoke } from '../../bridge';
import { Button } from '../../ui';
import {
  CATEGORIES,
  fmtDb,
  fmtSec,
  hex,
  layerUrl,
  rpm,
  tagKeyFor,
  tagKeyForItem,
  type WeaponRow,
} from './model';
import { plugCadence, preview } from './preview';

export function Chip({
  children,
  tone = 'info',
  className,
}: {
  children: ReactNode;
  tone?: 'info' | 'accent' | 'yellow' | 'slate' | 'team';
  className?: string;
}) {
  return (
    <span
      className={clsx(
        'inline-flex h-5 items-center px-1.5 font-mono text-[11px] uppercase leading-none tracking-wide',
        tone === 'info' && 'bg-info text-muted',
        tone === 'accent' && 'bg-accent/15 text-accent',
        tone === 'yellow' && 'bg-yellow/15 text-yellow',
        tone === 'slate' && 'bg-border text-slate',
        tone === 'team' && 'bg-team-a/15 text-team-a',
        className,
      )}
    >
      {children}
    </span>
  );
}

export function ConfidenceChip({ c }: { c: 'high' | 'medium' | 'low' | undefined }) {
  if (!c) return null;
  return <Chip tone={c === 'high' ? 'team' : c === 'medium' ? 'yellow' : 'slate'}>{c}</Chip>;
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-2 mt-5 flex items-center justify-between first:mt-0">
      <h3 className="font-display text-sm font-semibold uppercase tracking-[0.18em] text-slate">
        {children}
      </h3>
      {right}
    </div>
  );
}

export function PlayButton({
  onPlay,
  label = 'Play',
  testId = 'preview-play',
  size = 'sm',
}: {
  onPlay(): void;
  label?: string;
  testId?: string;
  size?: 'sm' | 'xs';
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      data-testid={testId}
      onClick={(e) => {
        e.stopPropagation();
        onPlay();
      }}
      className={clsx(
        'group inline-flex shrink-0 items-center justify-center border border-border bg-raised text-white transition-colors duration-150 ease-in hover:border-accent hover:bg-accent',
        size === 'sm' ? 'h-7 w-7' : 'h-6 w-6',
      )}
    >
      <svg viewBox="0 0 10 10" className="h-2.5 w-2.5 fill-current" aria-hidden="true">
        <path d="M2 1 L9 5 L2 9 Z" />
      </svg>
    </button>
  );
}

function KV({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt className="font-mono text-[11px] uppercase tracking-wide text-slate">{k}</dt>
      <dd className="min-w-0 truncate font-mono text-xs text-muted">{children}</dd>
    </>
  );
}

/** Distance attenuation curve (metres → dB). */
export function AttenuationPlot({ att }: { att: SoundRecipe['attenuation'] }) {
  if (!att) return <p className="font-mono text-xs text-slate">Bus default (no distance curve)</p>;
  const pts = att.curve?.length
    ? att.curve
    : ([
        [0, 0],
        [att.maxDistance, -48],
      ] as [number, number][]);
  const W = 320;
  const H = 96;
  const pad = { l: 30, r: 8, t: 8, b: 18 };
  const minDb = Math.min(-48, ...pts.map((p) => p[1]));
  const x = (d: number) => pad.l + (d / att.maxDistance) * (W - pad.l - pad.r);
  const y = (db: number) => pad.t + (db / minDb) * (H - pad.t - pad.b);
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Distance attenuation curve">
      {[0, -12, -24, -36, -48].map((db) => (
        <g key={db}>
          <line x1={pad.l} x2={W - pad.r} y1={y(db)} y2={y(db)} className="stroke-border" strokeWidth={1} />
          <text x={pad.l - 4} y={y(db) + 3} textAnchor="end" className="fill-slate font-mono text-[9px]">
            {db}
          </text>
        </g>
      ))}
      <path
        d={`${path} L${x(pts[pts.length - 1][0])},${y(minDb)} L${x(0)},${y(minDb)} Z`}
        className="fill-accent/10"
      />
      <path d={path} className="fill-none stroke-accent" strokeWidth={2} />
      {pts.map((p) => (
        <circle key={`${p[0]}:${p[1]}`} cx={x(p[0])} cy={y(p[1])} r={2.5} className="fill-accent" />
      ))}
      <text x={pad.l} y={H - 4} className="fill-slate font-mono text-[9px]">
        0 m
      </text>
      <text x={W - pad.r} y={H - 4} textAnchor="end" className="fill-slate font-mono text-[9px]">
        {att.maxDistance} m
      </text>
    </svg>
  );
}

/** PLUG slice table: shot slices alternate, tail in slate. */
export function PlugStrip({ r }: { r: SoundRecipe }) {
  const plug = r.plug;
  if (!plug?.slices.length) return null;
  const end = plug.slices.at(-1)?.end ?? 1;
  const shots = plug.slices.filter((s) => s.kind === 'shot').length;
  const cad = plugCadence(plug);
  return (
    <div data-testid="plug-strip">
      <svg
        viewBox="0 0 320 22"
        className="w-full"
        preserveAspectRatio="none"
        role="img"
        aria-label="PLUG slices"
      >
        {plug.slices.map((s, i) => (
          <rect
            key={`${s.start}`}
            x={(s.start / end) * 320}
            width={Math.max(0.8, ((s.end - s.start) / end) * 320 - 0.6)}
            y={s.kind === 'tail' ? 6 : 0}
            height={s.kind === 'tail' ? 16 : 22}
            className={s.kind === 'tail' ? 'fill-slate/50' : i % 2 ? 'fill-accent/70' : 'fill-accent'}
          />
        ))}
      </svg>
      <p className="mt-1 font-mono text-[11px] text-slate">
        {shots} shots + tail · {fmtSec(end / plug.rate)} ·{' '}
        {cad ? `${Math.round(cad * 1000)} ms ≈ ${rpm(cad)} rpm` : '—'}
      </p>
    </div>
  );
}

export function LayerTable({ r }: { r: SoundRecipe }) {
  return (
    <div className="flex flex-col gap-3">
      {r.variants.map((v, vi) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: variants have no ids
        <div key={vi} className="border border-border">
          <div className="flex items-center justify-between border-b border-border bg-raised/60 px-2 py-1">
            <span className="font-display text-xs font-semibold uppercase tracking-widest text-muted">
              Variant {vi + 1}
              <span className="ml-2 text-slate">{v.length > 1 ? `${v.length} layers` : '1 layer'}</span>
            </span>
            <PlayButton
              size="xs"
              testId="variant-play"
              label={`Play variant ${vi + 1}`}
              onPlay={() => void preview.playRecipe(r, vi)}
            />
          </div>
          {v.map((l, li) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: layers have no ids
              key={li}
              className="grid grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-2 border-b border-border/60 px-2 py-1.5 last:border-b-0"
            >
              <PlayButton
                size="xs"
                testId="layer-play"
                label={`Play media ${l.mediaId}`}
                onPlay={() => void preview.playLayer(l)}
              />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="font-mono text-xs text-white">{l.mediaId}</span>
                  <Chip tone="slate">{l.kind}</Chip>
                  {l.channels !== undefined && <Chip tone="slate">{l.channels} ch</Chip>}
                  {l.loop && <Chip tone="yellow">loop</Chip>}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-slate" title={layerUrl(l)}>
                  {layerUrl(l)}
                </div>
              </div>
              <div className="text-right font-mono text-[11px] leading-4 text-muted">
                <div>{fmtSec(l.durationSec)}</div>
                <div className="text-slate">
                  {fmtDb(l.gainDb)}
                  {l.pitchCents ? ` · ${l.pitchCents > 0 ? '+' : ''}${l.pitchCents}¢` : ''}
                  {l.delayMs ? ` · +${l.delayMs}ms` : ''}
                  {l.lpfHz ? ` · LP ${l.lpfHz}Hz` : ''}
                </div>
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function Provenance({ r }: { r: SoundRecipe }) {
  const s = r.source;
  return (
    <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1" data-testid="provenance">
      <KV k="Bank">{s?.bankName ?? '—'}</KV>
      <KV k="Bank id">
        {s?.bankId ?? '—'} {s?.bankId !== undefined && <span className="text-slate">{hex(s.bankId)}</span>}
      </KV>
      <KV k="Event">{s?.eventName ?? (s?.eventId !== undefined ? 'unnamed' : '—')}</KV>
      <KV k="Event id">
        {s?.eventId ?? '—'} {s?.eventId !== undefined && <span className="text-slate">{hex(s.eventId)}</span>}
      </KV>
      <KV k="Rule">{s?.rule ?? '—'}</KV>
      <KV k="Confidence">{s?.confidence ?? '—'}</KV>
    </dl>
  );
}

type TagState = { state: 'idle' | 'saving' | 'saved' | 'error'; msg?: string };

/**
 * Tag override form. Render it with `key={tagKey}` so switching items resets the fields. `initial` is
 * a saved tag only — a derived category (`current`) is shown, never pre-filled, so saving a note does
 * not pin the item to the front of its category.
 */
export function TagForm({
  tagKey,
  initial,
  current,
  weaponKeys,
}: {
  tagKey: string | undefined;
  initial?: { category?: SoundCategory; weaponKey?: string; note?: string };
  current?: string;
  weaponKeys: string[];
}) {
  const [category, setCategory] = useState<SoundCategory | ''>(initial?.category ?? '');
  const [weaponKey, setWeaponKey] = useState(initial?.weaponKey ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [st, setSt] = useState<TagState>({ state: 'idle' });
  if (!tagKey) return <p className="font-mono text-xs text-slate">Nothing to tag.</p>;
  const save = async (value: SoundTagPatch['tags'][string]) => {
    setSt({ state: 'saving' });
    try {
      await invoke('sound:saveTags', { tags: { [tagKey]: value } });
      setSt({ state: 'saved', msg: value ? 'Saved — applied on the next sound map build' : 'Tag cleared' });
    } catch (e) {
      setSt({ state: 'error', msg: e instanceof Error ? e.message : String(e) });
    }
  };
  const field =
    'h-8 w-full border border-border bg-bg px-2 font-mono text-xs text-white outline-none focus:border-accent';
  return (
    <form
      className="flex flex-col gap-2"
      data-testid="tag-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save({
          ...(category ? { category } : {}),
          ...(weaponKey ? { weaponKey } : {}),
          ...(note ? { note } : {}),
        });
      }}
    >
      <div className="font-mono text-[11px] text-slate">
        Key <span className="text-muted">{tagKey}</span>
        {current && (
          <>
            {' · now '}
            <span className="text-muted">{current}</span>
          </>
        )}
      </div>
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[11px] uppercase text-slate">Category</span>
        <select
          className={field}
          value={category}
          onChange={(e) => setCategory(e.target.value as SoundCategory | '')}
        >
          <option value="">— none —</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[11px] uppercase text-slate">Weapon key</span>
        <input
          className={field}
          list="soundlab-weapon-keys"
          value={weaponKey}
          onChange={(e) => setWeaponKey(e.target.value)}
          placeholder="e.g. r4_c"
        />
        <datalist id="soundlab-weapon-keys">
          {weaponKeys.map((k) => (
            <option key={k} value={k} />
          ))}
        </datalist>
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[11px] uppercase text-slate">Note</span>
        <input
          className={field}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="what this sound is"
        />
      </label>
      <div className="mt-1 flex items-center gap-2">
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={st.state === 'saving' || (!category && !weaponKey && !note)}
        >
          Save tag
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void save(null)}>
          Clear
        </Button>
        {st.msg && (
          <span
            className={clsx('font-mono text-[11px]', st.state === 'error' ? 'text-accent' : 'text-muted')}
            data-testid="tag-status"
          >
            {st.msg}
          </span>
        )}
      </div>
    </form>
  );
}

export function RecipeDetail({ r, map }: { r: SoundRecipe; map: SoundMap }) {
  const weaponKeys = Object.keys(map.weapons).sort();
  const total = r.variants.reduce((a, v) => a + v.length, 0);
  return (
    <div data-testid="recipe-detail">
      <div className="border-b border-border pb-3">
        <div className="font-display text-2xl font-bold uppercase leading-tight tracking-wide">
          {r.label ?? r.id}
        </div>
        <div className="mt-0.5 break-all font-mono text-[11px] text-slate">{r.id}</div>
        <div className="mt-2 flex flex-wrap gap-1">
          <Chip>{r.bus}</Chip>
          <Chip>prio {r.priority}</Chip>
          <Chip>{r.spatial ? '3D' : '2D'}</Chip>
          <Chip>pick {r.pick}</Chip>
          <Chip>
            {r.variants.length} var · {total} layers
          </Chip>
          {r.category && <Chip tone="accent">{r.category}</Chip>}
          <ConfidenceChip c={r.source?.confidence} />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="primary"
            data-testid="detail-play"
            onClick={() => void preview.playRecipe(r)}
          >
            Play
          </Button>
          {r.plug && (
            <>
              <Button size="sm" data-testid="plug-burst" onClick={() => void preview.playPlug(r, 'burst', 8)}>
                Burst ×8
              </Button>
              <Button size="sm" onClick={() => void preview.playPlug(r, 'tail')}>
                Tail
              </Button>
            </>
          )}
        </div>
      </div>
      {r.plug && (
        <>
          <SectionTitle>Auto fire (PLUG)</SectionTitle>
          <PlugStrip r={r} />
        </>
      )}
      <SectionTitle>Provenance</SectionTitle>
      <Provenance r={r} />
      <SectionTitle>Variants</SectionTitle>
      <LayerTable r={r} />
      <SectionTitle
        right={r.attenuation ? <Chip tone="slate">{r.attenuation.maxDistance} m</Chip> : undefined}
      >
        Attenuation
      </SectionTitle>
      <AttenuationPlot att={r.attenuation} />
      <SectionTitle>Tag override</SectionTitle>
      <TagForm key={r.id} tagKey={tagKeyFor(r)} current={r.category} weaponKeys={weaponKeys} />
    </div>
  );
}

export function WeaponDetail({
  w,
  map,
  onInspect,
}: {
  w: WeaponRow;
  map: SoundMap;
  onInspect(id: string): void;
}) {
  const ws = w.weapon;
  return (
    <div data-testid="weapon-detail">
      <div className="border-b border-border pb-3">
        <div className="font-display text-3xl font-bold uppercase leading-none tracking-wide">
          {w.displayName}
        </div>
        <div className="mt-1 font-mono text-[11px] text-slate">{ws.weaponKey}</div>
        <div className="mt-2 flex flex-wrap gap-1">
          {ws.weaponClass && <Chip>{ws.weaponClass}</Chip>}
          {rpm(ws.cadence) && <Chip tone="accent">{rpm(ws.cadence)} rpm</Chip>}
          <ConfidenceChip c={ws.confidence} />
        </div>
      </div>
      <SectionTitle>Bank</SectionTitle>
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1">
        <KV k="Bank">{ws.bankName ?? '—'}</KV>
        <KV k="Bank id">
          {ws.bankId ?? '—'} {ws.bankId !== undefined && <span className="text-slate">{hex(ws.bankId)}</span>}
        </KV>
        <KV k="Names">
          {Object.entries(map.weaponNameToKey)
            .filter(([, k]) => k === ws.weaponKey)
            .map(([n]) => n)
            .join(', ') || '—'}
        </KV>
      </dl>
      <SectionTitle>Sounds</SectionTitle>
      <div className="flex flex-col">
        {w.roles.map((role) => {
          const r = map.recipes[role.recipe];
          return (
            <div key={role.recipe} className="flex items-center gap-2 border-b border-border py-1.5">
              <PlayButton label={`Play ${role.label}`} onPlay={() => void preview.playRecipe(r)} />
              {r.plug && (
                <button
                  type="button"
                  className="h-7 border border-border px-2 font-display text-xs uppercase tracking-wider text-muted transition-colors duration-150 ease-in hover:border-accent hover:text-white"
                  onClick={() => void preview.playPlug(r, 'burst', 8)}
                >
                  Burst
                </button>
              )}
              <span className="font-display text-sm font-semibold uppercase tracking-wider">
                {role.label}
              </span>
              <span className="ml-auto truncate font-mono text-[10px] text-slate">
                {r.source?.eventId ?? ''}
              </span>
              <button
                type="button"
                className="font-mono text-[11px] uppercase text-muted underline-offset-2 hover:text-white hover:underline"
                onClick={() => onInspect(role.recipe)}
              >
                Inspect
              </button>
            </div>
          );
        })}
        {!w.roles.length && <p className="font-mono text-xs text-slate">No classified fire events.</p>}
      </div>
      {ws.bankId !== undefined && (
        <>
          <SectionTitle>Re-map bank</SectionTitle>
          <TagForm
            key={`bank:${ws.bankId}`}
            tagKey={`bank:${ws.bankId}`}
            current={ws.weaponKey}
            weaponKeys={Object.keys(map.weapons).sort()}
          />
        </>
      )}
    </div>
  );
}

export function CatalogDetail({ it, map }: { it: SoundCatalogItem; map: SoundMap | null | undefined }) {
  return (
    <div data-testid="catalog-detail">
      <div className="border-b border-border pb-3">
        <div className="font-display text-2xl font-bold uppercase leading-tight tracking-wide">
          {it.name ?? `${it.kind} ${it.id}`}
        </div>
        <div className="mt-1 flex flex-wrap gap-1">
          <Chip>{it.kind}</Chip>
          <Chip tone="slate">{it.id}</Chip>
          <Chip tone="slate">{hex(it.id)}</Chip>
          {it.category && <Chip tone="accent">{it.category}</Chip>}
          {(it.tags ?? []).map((t) => (
            <Chip key={t} tone="yellow">
              {t}
            </Chip>
          ))}
        </div>
        {it.previewUrl && (
          <div className="mt-3">
            <Button size="sm" variant="primary" onClick={() => void playUrl(it)}>
              Play
            </Button>
          </div>
        )}
      </div>
      <SectionTitle>Details</SectionTitle>
      <dl className="grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1">
        <KV k="Bank">{it.bankName ?? (it.bankId !== undefined ? hex(it.bankId) : '—')}</KV>
        <KV k="Duration">{fmtSec(it.durationSec)}</KV>
        <KV k="Channels">{it.channels ?? '—'}</KV>
        <KV k="Leaves">{it.leafCount ?? '—'}</KV>
        <KV k="Preview">{it.previewUrl ?? '—'}</KV>
      </dl>
      <SectionTitle>Tag</SectionTitle>
      <TagForm
        key={tagKeyForItem(it)}
        tagKey={tagKeyForItem(it)}
        current={it.category}
        weaponKeys={Object.keys(map?.weapons ?? {}).sort()}
      />
    </div>
  );
}

export function playUrl(it: SoundCatalogItem): Promise<boolean> {
  const url = it.previewUrl ?? '';
  const kind = url.endsWith('.ogg') ? 'vorbis' : 'pcm';
  const m = /media\/(\d+)\./.exec(url);
  return preview.playLayer({
    mediaId: m ? Number(m[1]) : it.id,
    kind,
    gainDb: 0,
    pitchCents: 0,
    delayMs: 0,
    loop: false,
  });
}
