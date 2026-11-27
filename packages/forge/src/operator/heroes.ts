/**
 * Discover operator icon / portrait uids from the game data instead of replays. OWNER: unit 07.
 *
 * The header `heroname` uid of a replay player is a hero record of type 0xD0EC9CCC in `datapc64.forge`
 * (characters.md §3). Each record (324 in Y11S3, ~800 B) references a list of 8 UI image objects
 * (0x87CE3D94), in this order (measured over all records):
 *   0: 192×192 icon (= replay `roleimage`)   1: 1040×1776 full body   2: 436×736 (or 328×552) portrait
 *   (= replay `roleportrait`)   3: 1720×1300   4: 400×224   5: ~520×424   6: 256×256   7: 400×400
 * We pick the icon as the first square image (slot 0 in practice) and the portrait as the narrowest
 * portrait-shaped image (h > 1.5 w, w ≤ 640: slot 2 in practice; a few records list only the 1040×1776
 * full-body art, which is not taken).
 */
import { toUid } from '../core/bytes';
import type { Forge } from '../core/forge';
import { forEachSubFile, indexedSize, kindExact, readExact, scanU64 } from '../extract/subfiles';
import { imageSizeOf, ROLE_IMAGE_KIND } from './descriptor';

export const HERO_RECORD_KIND = 0xd0ec9ccc;
/** Image objects are tiny (64–80 B); skip anything bigger without reading it. */
const MAX_IMAGE_OBJECT_SIZE = 512;
const MAX_PORTRAIT_WIDTH = 640;

export interface HeroImages {
  /** Hero record uid (= replay `heroname`). */
  heroUid: string;
  /** Localisation key found in the record (e.g. "THERMITE"), when present. */
  label?: string;
  /** Icon (replay `roleimage`). */
  roleImage?: string;
  /** Portrait (replay `roleportrait`). */
  rolePortrait?: string;
  /** All referenced image objects in record order with descriptor sizes. */
  images: { uid: string; w?: number; h?: number }[];
}

function isImageObject(forge: Forge, v: bigint): boolean {
  const size = indexedSize(forge, v);
  if (size === undefined || size > MAX_IMAGE_OBJECT_SIZE) return false;
  return kindExact(forge, v) === ROLE_IMAGE_KIND;
}

/** Classify the image references of one hero record payload. */
export function heroImagesFromRecord(forge: Forge, heroUid: bigint, payload: Uint8Array): HeroImages {
  const refs = scanU64(payload, (v) => isImageObject(forge, v), { exclude: heroUid });
  const images = refs.map((r) => ({ uid: r.uid.toString(), ...imageSizeOf(forge, r.uid) }));
  const label = /!!([A-Z0-9][A-Z0-9 _.'-]{1,40})/.exec(new TextDecoder('latin1').decode(payload))?.[1];
  const square = (x: (typeof images)[number]) => !!x.w && x.w === x.h;
  // portraits are ~0.59 aspect and ≤ 436 wide; the 1040-wide full-body art is not a portrait
  const portrait = (x: (typeof images)[number]) =>
    !!x.w && !!x.h && x.h > x.w * 1.5 && x.w <= MAX_PORTRAIT_WIDTH;
  const roleImage = images.find(square)?.uid;
  // narrowest portrait-shaped image (stable sort keeps record order on ties: slot 2 in practice)
  const rolePortrait = images.filter(portrait).sort((a, b) => (a.w ?? 0) - (b.w ?? 0))[0]?.uid;
  return { heroUid: heroUid.toString(), label, roleImage, rolePortrait, images };
}

export interface ScanHeroOptions {
  /** Forges to scan for hero records (default `datapc64.forge`). */
  forges?: string[];
  /** Extra hero record uids to resolve directly (e.g. `heroNames` from @r6/game-data). */
  heroUids?: (string | bigint)[];
  signal?: AbortSignal;
}

/** Every hero record with its icon / portrait image uids. */
export function scanHeroImages(forge: Forge, opts: ScanHeroOptions = {}): HeroImages[] {
  const out = new Map<string, HeroImages>();
  for (const name of opts.forges ?? ['datapc64.forge']) {
    forEachSubFile(
      forge,
      name,
      (s) => {
        if (s.kind !== HERO_RECORD_KIND || out.has(s.uid.toString())) return;
        const h = heroImagesFromRecord(forge, s.uid, s.payload);
        if (h.images.length) out.set(h.heroUid, h);
      },
      opts.signal,
    );
  }
  for (const u of opts.heroUids ?? []) {
    let uid: bigint;
    try {
      uid = toUid(u);
    } catch {
      continue;
    }
    if (out.has(uid.toString())) continue;
    const r = readExact(forge, uid);
    if (!r || r.kind !== HERO_RECORD_KIND) continue;
    const h = heroImagesFromRecord(forge, uid, r.payload);
    if (h.images.length) out.set(h.heroUid, h);
  }
  return [...out.values()];
}
