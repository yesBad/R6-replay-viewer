/**
 * Sound Lab view model (pure): recipe rows with family/category, search, weapon rows, coverage and a
 * catalog derived from the SoundMap when main's `sound:catalog` has nothing (mock mode, no index yet).
 */
import type {
  MediaKind,
  SoundCatalogItem,
  SoundCatalogPage,
  SoundCatalogQuery,
  SoundCategory,
  SoundLayer,
  SoundMap,
  SoundRecipe,
  WeaponSound,
} from '@r6/shared';

// a Record over the union: adding a SoundCategory to the contract fails to compile until it is listed
const CATEGORY_SET: Record<SoundCategory, true> = {
  'ui.click': true,
  'ui.hover': true,
  'ui.back': true,
  'round.start': true,
  'round.end': true,
  'round.countdownBeep': true,
  'round.win': true,
  'round.loss': true,
  'kill.confirm': true,
  'kill.headshot': true,
  'player.death': true,
  'player.dbno': true,
  'player.revive': true,
  'damage.npc': true,
  'damage.player': true,
  'footstep.walk': true,
  'footstep.run': true,
  'footstep.crouch': true,
  'footstep.prone': true,
  'footstep.land': true,
  'drone.engine': true,
  'drone.jump': true,
  'drone.land': true,
  'defuser.plantStart': true,
  'defuser.planted': true,
  'defuser.disableStart': true,
  'defuser.disabled': true,
  'defuser.beep': true,
  'explosion.frag': true,
  'explosion.breach': true,
  'explosion.c4': true,
  'explosion.claymore': true,
  'explosion.generic': true,
  'gadget.throw': true,
  'gadget.deploy': true,
  'gadget.destroy': true,
  'reload.generic': true,
  'weapon.switch': true,
  'shot.generic': true,
  'bullet.impact': true,
  'ambience.map': true,
};
export const CATEGORIES = Object.keys(CATEGORY_SET) as SoundCategory[];

export interface Family {
  id: string;
  label: string;
  categories: SoundCategory[];
}

export const FAMILIES: Family[] = [
  { id: 'ui', label: 'UI', categories: ['ui.click', 'ui.hover', 'ui.back'] },
  {
    id: 'round',
    label: 'Round',
    categories: ['round.start', 'round.end', 'round.countdownBeep', 'round.win', 'round.loss'],
  },
  {
    id: 'kill',
    label: 'Kills & deaths',
    categories: ['kill.confirm', 'kill.headshot', 'player.death', 'player.dbno', 'player.revive'],
  },
  { id: 'damage', label: 'Damage', categories: ['damage.npc', 'damage.player'] },
  {
    id: 'footstep',
    label: 'Footsteps',
    categories: ['footstep.walk', 'footstep.run', 'footstep.crouch', 'footstep.prone', 'footstep.land'],
  },
  { id: 'drone', label: 'Drones', categories: ['drone.engine', 'drone.jump', 'drone.land'] },
  {
    id: 'defuser',
    label: 'Defuser',
    categories: [
      'defuser.plantStart',
      'defuser.planted',
      'defuser.disableStart',
      'defuser.disabled',
      'defuser.beep',
    ],
  },
  {
    id: 'explosion',
    label: 'Explosions',
    categories: [
      'explosion.frag',
      'explosion.breach',
      'explosion.c4',
      'explosion.claymore',
      'explosion.generic',
    ],
  },
  { id: 'gadget', label: 'Gadgets', categories: ['gadget.throw', 'gadget.deploy', 'gadget.destroy'] },
  { id: 'weapon', label: 'Weapons', categories: ['shot.generic'] },
  { id: 'reload', label: 'Reloads', categories: ['reload.generic'] },
  { id: 'switch', label: 'Weapon switch', categories: ['weapon.switch'] },
  { id: 'impact', label: 'Impacts', categories: ['bullet.impact'] },
  { id: 'ambience', label: 'Ambience', categories: ['ambience.map'] },
];

const FAMILY_OF = new Map<SoundCategory, string>();
for (const f of FAMILIES) for (const c of f.categories) FAMILY_OF.set(c, f.id);

export interface RecipeRow {
  id: string;
  recipe: SoundRecipe;
  category?: SoundCategory;
  family: string;
  /** Categories that list this recipe (a recipe may serve several). */
  usedBy: SoundCategory[];
  /** Lower-case haystack for search. */
  text: string;
}

function guessFamily(id: string): string {
  if (/weapon/.test(id)) return /reload/.test(id) ? 'reload' : 'weapon';
  for (const f of FAMILIES) if (id.includes(`${f.id}.`) || id.startsWith(f.id)) return f.id;
  return 'other';
}

export function recipeRows(map: SoundMap | null | undefined): RecipeRow[] {
  if (!map) return [];
  const usedBy = new Map<string, SoundCategory[]>();
  for (const [cat, ids] of Object.entries(map.categories) as [SoundCategory, string[] | undefined][])
    for (const id of ids ?? []) usedBy.set(id, [...(usedBy.get(id) ?? []), cat]);
  return Object.values(map.recipes)
    .map((r) => {
      const cats = usedBy.get(r.id) ?? [];
      const category = r.category ?? cats[0];
      const family = (category && FAMILY_OF.get(category)) ?? guessFamily(r.id);
      const s = r.source;
      const text = [
        r.id,
        r.label,
        category,
        r.bus,
        s?.bankName,
        s?.eventName,
        s?.eventId,
        s?.bankId,
        s?.rule,
        ...r.variants.flatMap((v) => v.map((l) => l.mediaId)),
      ]
        .filter((x) => x !== undefined && x !== '')
        .join(' ')
        .toLowerCase();
      return { id: r.id, recipe: r, category, family, usedBy: cats, text };
    })
    .sort((a, b) => familyIndex(a.family) - familyIndex(b.family) || a.id.localeCompare(b.id));
}

function familyIndex(f: string): number {
  const i = FAMILIES.findIndex((x) => x.id === f);
  return i < 0 ? FAMILIES.length : i;
}

/** All search terms must match (id, label, bank, event, media id…); `cat:<category>` filters exactly. */
export function filterRows(
  rows: RecipeRow[],
  q: string,
  scope: { family?: string; category?: SoundCategory } = {},
): RecipeRow[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (scope.category && r.category !== scope.category && !r.usedBy.includes(scope.category)) return false;
    if (scope.family && r.family !== scope.family) return false;
    return terms.every((t) => r.text.includes(t));
  });
}

export function coverage(map: SoundMap | null | undefined): {
  covered: number;
  total: number;
  missing: SoundCategory[];
} {
  const missing = CATEGORIES.filter((c) => !map?.categories[c]?.length);
  return { covered: CATEGORIES.length - missing.length, total: CATEGORIES.length, missing };
}

export function mediaUrl(id: number, kind: MediaKind): string {
  return kind === 'vorbis' ? `r6snd://media/${id}.ogg` : `r6snd://media/${id}.wav`;
}

export function layerUrl(l: Pick<SoundLayer, 'mediaId' | 'kind'>): string {
  return mediaUrl(l.mediaId, l.kind);
}

export function hex(n: number | undefined): string {
  return n === undefined ? '—' : `0x${(n >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

export function fmtDb(db: number): string {
  return `${db > 0 ? '+' : ''}${Math.round(db * 10) / 10} dB`;
}

export function fmtSec(s: number | undefined): string {
  if (s === undefined || !Number.isFinite(s)) return '—';
  return s < 1 ? `${Math.round(s * 1000)} ms` : `${Math.round(s * 100) / 100} s`;
}

export function rpm(cadence: number | undefined): number | undefined {
  return cadence ? Math.round(60 / cadence) : undefined;
}

export interface WeaponRow {
  key: string;
  weapon: WeaponSound;
  displayName: string;
  roles: { label: string; recipe: string }[];
  text: string;
}

export function weaponRows(map: SoundMap | null | undefined): WeaponRow[] {
  if (!map) return [];
  const names = new Map<string, string>();
  for (const [n, k] of Object.entries(map.weaponNameToKey))
    if (!names.has(k) && /[\s.-]/.test(n)) names.set(k, n);
  for (const [n, k] of Object.entries(map.weaponNameToKey)) if (!names.has(k)) names.set(k, n);
  return Object.values(map.weapons)
    .map((w) => {
      const roles: WeaponRow['roles'] = [];
      const push = (label: string, id: string | undefined) => {
        if (id && map.recipes[id]) roles.push({ label, recipe: id });
      };
      push('3P single', w.npc.single);
      push('3P auto', w.npc.auto);
      push('3P supp. single', w.npc.silencedSingle);
      push('3P supp. auto', w.npc.silencedAuto);
      push('1P single', w.player?.single);
      push('1P auto', w.player?.auto);
      push('1P supp. single', w.player?.silencedSingle);
      push('1P supp. auto', w.player?.silencedAuto);
      for (const [i, id] of (w.reload ?? []).entries()) push(`Reload ${i + 1}`, id);
      const displayName = (w.name ?? names.get(w.weaponKey) ?? w.weaponKey).toUpperCase();
      const text = [w.weaponKey, displayName, w.bankName, w.weaponClass]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return { key: w.weaponKey, weapon: w, displayName, roles, text };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/** Catalog page derived from the SoundMap itself (banks/events from provenance, media from layers). */
export function deriveCatalog(map: SoundMap | null | undefined, q: SoundCatalogQuery): SoundCatalogPage {
  if (!map) return { items: [], total: 0 };
  const items = new Map<string, SoundCatalogItem>();
  const recipes = Object.values(map.recipes);
  for (const r of recipes) {
    const s = r.source;
    if (q.kind === 'banks' && s?.bankId !== undefined) {
      const k = `b${s.bankId}`;
      const it = items.get(k) ?? { id: s.bankId, kind: 'bank', name: s.bankName, leafCount: 0 };
      it.leafCount = (it.leafCount ?? 0) + 1;
      items.set(k, it);
    } else if (q.kind === 'events' && s?.eventId !== undefined) {
      if (q.bankId !== undefined && s.bankId !== q.bankId) continue;
      const l = r.variants[0]?.[0];
      items.set(`e${s.eventId}`, {
        id: s.eventId,
        kind: 'event',
        name: s.eventName,
        bankId: s.bankId,
        bankName: s.bankName,
        durationSec: l?.durationSec,
        channels: l?.channels,
        leafCount: r.variants.reduce((a, v) => a + v.length, 0),
        category: r.category,
        previewUrl: l ? layerUrl(l) : undefined,
      });
    } else if (q.kind === 'media') {
      if (q.bankId !== undefined && s?.bankId !== q.bankId) continue;
      for (const v of r.variants)
        for (const l of v) {
          if (items.has(`m${l.mediaId}`)) continue;
          items.set(`m${l.mediaId}`, {
            id: l.mediaId,
            kind: 'media',
            name: r.label ?? r.id,
            bankId: s?.bankId,
            bankName: s?.bankName,
            durationSec: l.durationSec,
            channels: l.channels,
            category: r.category,
            previewUrl: layerUrl(l),
          });
        }
    }
  }
  const terms = (q.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const all = [...items.values()]
    .filter((it) => {
      const hay = [it.id, it.name, it.bankName, it.category].filter(Boolean).join(' ').toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.id - b.id);
  return { items: all.slice(q.offset, q.offset + q.limit), total: all.length };
}

/** `sound:saveTags` key for a recipe: its event when known, else its first media. */
export function tagKeyFor(r: SoundRecipe): string | undefined {
  if (r.source?.eventId !== undefined) return `event:${r.source.eventId}`;
  const l = r.variants[0]?.[0];
  return l ? `media:${l.mediaId}` : undefined;
}

export function tagKeyForItem(it: SoundCatalogItem): string {
  return `${it.kind}:${it.id}`;
}
