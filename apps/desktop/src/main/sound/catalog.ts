/**
 * Sound Lab catalog helpers (pure, shared by the mock catalog and the forge backend): tag decoration,
 * search/bank filtering and paging for `sound:catalog`.
 *   search: whitespace-separated tokens, all must match (case-insensitive) one of name, bank name,
 *           category, tags, decimal id or 0x-hex id.
 */
import {
  createMockSoundMap,
  MOCK_MEDIA,
  MOCK_PLUG_ID,
  mockMediaDuration,
  R6SND_SCHEME,
  type SoundCatalogItem,
  type SoundCatalogPage,
  type SoundCatalogQuery,
  type SoundCategory,
  type SoundTagPatch,
} from '@r6/shared';

export type SoundTag = NonNullable<SoundTagPatch['tags'][string]>;
export type TagMap = Record<string, SoundTag>;

export const MAX_PAGE = 1000;

export function tagKey(item: Pick<SoundCatalogItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

export function mediaUrl(id: number, kind: 'vorbis' | 'pcm' | 'plug'): string {
  return `${R6SND_SCHEME}://media/${id}.${kind === 'vorbis' ? 'ogg' : 'wav'}`;
}

/** Item with the user's tag override applied (category + `weapon:<key>` / note tags). */
export function decorate(item: SoundCatalogItem, tags: TagMap): SoundCatalogItem {
  const t = tags[tagKey(item)];
  if (!t) return item;
  const out: SoundCatalogItem = { ...item };
  if (t.category) out.category = t.category;
  const extra = [t.weaponKey ? `weapon:${t.weaponKey}` : undefined, t.note].filter((x): x is string => !!x);
  if (extra.length) out.tags = [...(item.tags ?? []), ...extra];
  return out;
}

function haystack(item: SoundCatalogItem, tags: TagMap): string {
  const t = tags[tagKey(item)];
  return [
    item.name,
    item.bankName,
    item.category,
    t?.category,
    t?.weaponKey,
    t?.note,
    ...(item.tags ?? []),
    String(item.id),
    `0x${item.id.toString(16)}`,
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

export function matches(item: SoundCatalogItem, q: SoundCatalogQuery, tags: TagMap): boolean {
  if (q.bankId !== undefined) {
    const bank = item.kind === 'bank' ? item.id : item.bankId;
    if (bank !== q.bankId) return false;
  }
  const tokens = (q.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const h = haystack(item, tags);
  return tokens.every((t) => h.includes(t));
}

/** Filter + page `items` (already of `q.kind`), decorating only the returned page. */
export function pageItems(items: SoundCatalogItem[], q: SoundCatalogQuery, tags: TagMap): SoundCatalogPage {
  const offset = Math.max(0, Math.floor(Number(q.offset) || 0));
  const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(q.limit) || 50)));
  const filtered =
    q.bankId === undefined && !q.search?.trim() ? items : items.filter((i) => matches(i, q, tags));
  return {
    items: filtered.slice(offset, offset + limit).map((i) => decorate(i, tags)),
    total: filtered.length,
  };
}

// ── mock catalog (R6_MOCK): one bank, the mock soundmap's recipes as events, the synthetic media ──

export const MOCK_BANK_ID = 1;
const MOCK_BANK_NAME = 'MOCK';

let mockCache: Record<SoundCatalogQuery['kind'], SoundCatalogItem[]> | undefined;

export function mockCatalogItems(kind: SoundCatalogQuery['kind']): SoundCatalogItem[] {
  if (!mockCache) {
    const map = createMockSoundMap();
    const categoryOf = new Map<string, SoundCategory>();
    for (const [cat, ids] of Object.entries(map.categories) as [SoundCategory, string[]][])
      for (const id of ids) if (!categoryOf.has(id)) categoryOf.set(id, cat);
    const mediaIds = [...Object.keys(MOCK_MEDIA).map(Number), MOCK_PLUG_ID].sort((a, b) => a - b);
    const media: SoundCatalogItem[] = mediaIds.map((id) => ({
      id,
      kind: 'media',
      bankId: MOCK_BANK_ID,
      bankName: MOCK_BANK_NAME,
      durationSec: mockMediaDuration(id),
      channels: MOCK_MEDIA[id]?.channels ?? 1,
      previewUrl: mediaUrl(id, 'pcm'),
    }));
    const events: SoundCatalogItem[] = Object.values(map.recipes)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((r, i) => {
        const layers = r.variants.flat();
        const first = layers[0];
        return {
          id: i + 1,
          kind: 'event',
          name: r.id,
          bankId: MOCK_BANK_ID,
          bankName: MOCK_BANK_NAME,
          leafCount: layers.length,
          durationSec: Math.max(0, ...layers.map((l) => l.durationSec ?? 0)),
          channels: first?.channels,
          category: categoryOf.get(r.id),
          previewUrl: first ? mediaUrl(first.mediaId, first.kind) : undefined,
        };
      });
    const banks: SoundCatalogItem[] = [
      { id: MOCK_BANK_ID, kind: 'bank', name: MOCK_BANK_NAME, leafCount: media.length },
    ];
    mockCache = { banks, events, media };
  }
  return mockCache[kind] ?? [];
}
