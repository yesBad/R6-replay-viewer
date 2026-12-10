/**
 * GUI texture catalog + known HUD icons (forge-format.md §5). OWNER: unit 08.
 * `buildGuiCatalog` renders contact sheets of GUI textures for identification; `known-icons.json`
 * (uid → IconKey, map art per worldid) is curated from them; `extractKnownIcons` writes
 * `<cacheDir>/ui/icons/<IconKey>.png` and `<cacheDir>/ui/mapart/<worldId>.png`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type IconKey, type ImageEntry, iconUrl, mapArtUrl } from '@r6/shared';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { parseTexturePayload } from '../core/texture';
import {
  decodeGuiImage,
  type GuiDescriptor,
  KIND_GUI_DESCRIPTOR,
  KIND_GUI_IMAGE,
  KIND_GUI_TEX_LOW,
  KIND_GUI_TEX_MEDIUM,
  parseGuiDescriptor,
  parseGuiImageObject,
  type ResolvedGuiImage,
  resolveGuiImage,
} from './gui';
import { ICON_KEYS, type KnownIconsFile, type KnownImageRef } from './known';
import knownIconsJson from './known-icons.json' with { type: 'json' };
import {
  fitSize,
  type ImageClass,
  imageStats,
  renderSheet,
  resizeRgba,
  type SheetItem,
  sheetLayout,
} from './sheet';

export * from './gui';
export * from './known';
export * from './pixelFont';
export * from './sheet';
export * from './weaponIcons';

/** Forges holding the GUI image descriptors of the core UI (HUD, menus). */
export const DEFAULT_CATALOG_FORGES = ['datapc64_ui_playgo.forge'];

export interface GuiCatalogOptions {
  outDir: string;
  /**
   * Forges to enumerate. Descriptor forges (`datapc64_ui_playgo`, `datapc64_ondemand_playgo`, …) yield
   * one entry per GUI image; `*guitextures*` forges yield their bare texture tiers (those not already
   * covered by a descriptor). Default: {@link DEFAULT_CATALOG_FORGES}.
   */
  forges?: string[];
  /** Thumbnail box in px (default 96). */
  thumb?: number;
  /** Cells per sheet (default 100 → 10 × 10). */
  perSheet?: number;
  /** Only images whose larger side is ≥ minSize / ≤ maxSize (descriptor size = largest tier). */
  minSize?: number;
  maxSize?: number;
  /** Only render these classes (default all). */
  classes?: ImageClass[];
  /** Cap the number of entries (after filtering, before sorting). */
  limit?: number;
  /** Caption font scale (default 2). */
  scale?: number;
  /** Render exactly these GUI uids (any of object / descriptor / texture) instead of enumerating forges. */
  uids?: string[];
  /** Keep the given order instead of sorting by class and size (default: sort unless `uids`). */
  keepOrder?: boolean;
  onProgress?: (done: number, total: number) => void;
}

/** A resolved GUI image (`uid` = image object uid if known, else descriptor, else texture) + its forge. */
export interface GuiImageRef extends ResolvedGuiImage {
  forge: string;
}

export interface GuiCatalogEntry {
  idx: number;
  uid: string;
  objectUid?: string;
  descriptorUid?: string;
  tiers: string[];
  width: number;
  height: number;
  forge: string;
  cls: ImageClass | 'failed';
  format?: string;
  sheet: string;
  cell: number;
}

/**
 * Index of a forge by its file name, also accepting the short forms the sheets print
 * (`ui_playgo` → `datapc64_ui_playgo.forge`). Throws for unknown names.
 */
export function resolveForgeName(forge: Forge, name: string): number {
  const base = name.replace(/\.forge$/i, '');
  for (const n of [name, `${base}.forge`, `datapc64_${base}.forge`]) {
    const fi = forge.index.forgeIndexOf(n);
    if (fi >= 0) return fi;
  }
  throw new Error(`unknown forge: ${name}`);
}

/**
 * Enumerate GUI images of the given forges (deduplicated by descriptor tier set / texture uid), in
 * forge then asset order. Assets that fail to read are skipped (reported through `onSkip`).
 */
export function enumerateGuiImages(
  forge: Forge,
  forgeNames: string[],
  onSkip?: (asset: number, err: unknown) => void,
): GuiImageRef[] {
  const out: GuiImageRef[] = [];
  const seenDesc = new Set<bigint>();
  const seenTierSets = new Set<string>();
  const covered = new Set<bigint>();
  const rawPending: GuiImageRef[] = [];
  for (const name of forgeNames) {
    const fi = resolveForgeName(forge, name);
    const forgeName = forge.index.forges[fi].name;
    const assets = [...new Set(forge.index.entriesOfForge(fi).map((e) => forge.index.d.entryAsset[e]))].sort(
      (a, b) => a - b,
    );
    const objectOf = new Map<bigint, bigint>();
    const descs: GuiDescriptor[] = [];
    for (const a of assets) {
      let asset: ReturnType<Forge['reader']['readAsset']>;
      try {
        asset = forge.reader.readAsset(a);
      } catch (err) {
        onSkip?.(a, err);
        continue;
      }
      for (const s of asset.subs) {
        if (s.kind === KIND_GUI_IMAGE) {
          const d = parseGuiImageObject(s.payload);
          if (d !== undefined && !objectOf.has(d)) objectOf.set(d, s.uid);
        } else if (s.kind === KIND_GUI_DESCRIPTOR) {
          if (seenDesc.has(s.uid)) continue;
          const d = parseGuiDescriptor(s.payload, s.uid);
          if (!d) continue;
          seenDesc.add(s.uid);
          descs.push(d);
        } else if (s.kind === KIND_GUI_TEX_LOW || s.kind === KIND_GUI_TEX_MEDIUM) {
          const tex = parseTexturePayload(s.payload);
          if (!tex) continue;
          rawPending.push({
            uid: s.uid,
            kind: s.kind,
            tiers: [s.uid],
            width: tex.width,
            height: tex.height,
            flipY: true,
            forge: forgeName,
          });
        }
      }
    }
    for (const d of descs) {
      // several descriptors can point at the same pixels; one entry per distinct tier set
      const tierKey = d.tiers.map((t) => t.uid).join(',');
      if (seenTierSets.has(tierKey)) continue;
      seenTierSets.add(tierKey);
      for (const t of d.tiers) covered.add(t.uid);
      const objectUid = objectOf.get(d.uid);
      out.push({
        uid: objectUid ?? d.uid,
        kind: objectUid !== undefined ? KIND_GUI_IMAGE : KIND_GUI_DESCRIPTOR,
        objectUid,
        descriptor: d,
        tiers: d.tiers.map((t) => t.uid),
        width: d.width,
        height: d.height,
        flipY: true,
        forge: forgeName,
      });
    }
  }
  const seenRaw = new Set<bigint>();
  for (const r of rawPending) {
    if (covered.has(r.uid) || seenRaw.has(r.uid)) continue;
    seenRaw.add(r.uid);
    out.push(r);
  }
  return out;
}

const CLASS_ORDER: (ImageClass | 'failed')[] = ['glyph', 'alpha', 'opaque', 'empty', 'failed'];
/** Sheet files written by `buildGuiCatalog` (`<class>-NNN.png`, `sel-NNN.png`). */
const SHEET_FILE = /^(glyph|alpha|opaque|empty|failed|sel)-\d{3}\.png$/;

/** Render labelled contact sheets of GUI textures (+ `catalog.json`) into `opts.outDir`. */
export async function buildGuiCatalog(
  forge: Forge,
  opts: GuiCatalogOptions,
): Promise<{ sheets: string[]; textures: number }> {
  const thumb = Math.max(8, Math.floor(opts.thumb ?? 96));
  const perSheet = Math.max(1, Math.floor(opts.perSheet ?? 100));
  const scale = Math.max(1, Math.floor(opts.scale ?? 2));
  const forges = opts.uids?.length ? ['uids'] : opts.forges?.length ? opts.forges : DEFAULT_CATALOG_FORGES;
  let skippedAssets = 0;
  const source = opts.uids?.length
    ? refsForUids(forge, opts.uids)
    : enumerateGuiImages(forge, forges, () => skippedAssets++);
  const keepOrder = opts.keepOrder ?? !!opts.uids?.length;
  const refs = source.filter((r) => {
    const m = Math.max(r.width, r.height);
    return (
      (opts.minSize === undefined || m >= opts.minSize) && (opts.maxSize === undefined || m <= opts.maxSize)
    );
  });

  interface Thumb {
    ref: GuiImageRef;
    image?: SheetItem['image'];
    cls: ImageClass | 'failed';
    format?: string;
  }
  // decode until `limit` images of the wanted classes are collected
  const wanted = opts.classes?.length ? new Set<string>(opts.classes) : undefined;
  const kept: Thumb[] = [];
  for (let i = 0; i < refs.length; i++) {
    if (opts.limit !== undefined && kept.length >= opts.limit) break;
    const ref = refs[i];
    const img = await decodeGuiImage(forge, ref, thumb).catch(() => undefined);
    let t: Thumb;
    if (!img) t = { ref, cls: 'failed' };
    else {
      const fit = fitSize(img.width, img.height, thumb);
      t = { ref, image: resizeRgba(img, fit.w, fit.h), cls: imageStats(img).cls, format: img.format };
    }
    if (!wanted || wanted.has(t.cls)) kept.push(t);
    opts.onProgress?.(i + 1, refs.length);
  }
  if (!keepOrder)
    kept.sort(
      (a, b) =>
        CLASS_ORDER.indexOf(a.cls) - CLASS_ORDER.indexOf(b.cls) ||
        Math.max(a.ref.width, a.ref.height) - Math.max(b.ref.width, b.ref.height) ||
        (a.ref.uid < b.ref.uid ? -1 : a.ref.uid > b.ref.uid ? 1 : 0),
    );

  fs.mkdirSync(opts.outDir, { recursive: true });
  // drop sheets of earlier runs so the folder always matches catalog.json
  for (const f of fs.readdirSync(opts.outDir))
    if (SHEET_FILE.test(f)) fs.rmSync(path.join(opts.outDir, f), { force: true });
  const captionsOf = (t: Thumb, idx: number) => [`#${idx} ${t.ref.width}x${t.ref.height}`, String(t.ref.uid)];
  const captionChars = Math.min(
    20, // u64 uids are ≤ 20 digits
    kept.reduce((m, t, i) => Math.max(m, ...captionsOf(t, i).map((c) => c.length)), 8),
  );
  const entries: GuiCatalogEntry[] = [];
  const sheets: string[] = [];
  // sheets per class (glyph sheets first), or one "sel" series when the order is the caller's
  const byClass = new Map<string, { t: Thumb; idx: number }[]>();
  kept.forEach((t, idx) => {
    const g = keepOrder ? 'sel' : t.cls;
    const list = byClass.get(g) ?? [];
    list.push({ t, idx });
    byClass.set(g, list);
  });
  for (const cls of keepOrder ? ['sel'] : CLASS_ORDER) {
    const list = byClass.get(cls);
    if (!list) continue;
    const pages = Math.ceil(list.length / perSheet);
    for (let p = 0; p < pages; p++) {
      const chunk = list.slice(p * perSheet, (p + 1) * perSheet);
      const layout = sheetLayout(chunk.length, {
        thumb,
        perSheet,
        captionLines: 2,
        scale,
        captionChars,
        headerLines: 2,
      });
      const file = path.join(opts.outDir, `${cls}-${String(p).padStart(3, '0')}.png`);
      const header = [
        `GUI ${cls} ${p + 1}/${pages}  #${chunk[0].idx}-#${chunk[chunk.length - 1].idx}`,
        `${forges.map((f) => f.replace(/^datapc64_/i, '').replace(/\.forge$/i, '')).join(' ')}  N=${kept.length}`,
      ];
      const img = renderSheet(
        chunk.map(({ t, idx }) => ({ image: t.image, captions: captionsOf(t, idx) })),
        layout,
        thumb,
        scale,
        header,
      );
      writePng(file, img.rgba, img.width, img.height);
      sheets.push(file);
      chunk.forEach(({ t, idx }, cell) => {
        entries.push({
          idx,
          uid: String(t.ref.uid),
          objectUid: t.ref.objectUid !== undefined ? String(t.ref.objectUid) : undefined,
          descriptorUid: t.ref.descriptor ? String(t.ref.descriptor.uid) : undefined,
          tiers: t.ref.tiers.map(String),
          width: t.ref.width,
          height: t.ref.height,
          forge: t.ref.forge,
          cls: t.cls,
          format: t.format,
          sheet: path.basename(file),
          cell,
        });
      });
    }
  }
  entries.sort((a, b) => a.idx - b.idx);
  fs.writeFileSync(
    path.join(opts.outDir, 'catalog.json'),
    JSON.stringify(
      { builtAt: new Date().toISOString(), forges, thumb, perSheet, skippedAssets, entries },
      null,
      1,
    ),
  );
  return { sheets, textures: kept.length };
}

/** Catalog refs for explicit uids (malformed or unresolvable uids are skipped). */
export function refsForUids(forge: Forge, uids: string[]): GuiImageRef[] {
  const out: GuiImageRef[] = [];
  for (const u of uids) {
    const r = safeResolve(forge, u);
    if (r) out.push({ ...r, forge: forge.index.locate(r.uid)?.forgeName ?? '?' });
  }
  return out;
}

/** `resolveGuiImage` that returns undefined instead of throwing (malformed uid, unreadable asset). */
export function safeResolve(forge: Forge, uid: string | bigint): ResolvedGuiImage | undefined {
  try {
    return resolveGuiImage(forge, uid);
  } catch {
    return undefined;
  }
}

// ─────────────── known icons ───────────────

/** The committed curated table (`known-icons.json`). */
export const KNOWN_ICONS = knownIconsJson as KnownIconsFile;

export interface KnownIcons {
  icons: Partial<Record<IconKey, ImageEntry>>;
  mapArt: Record<string, ImageEntry>;
  /** IconKeys / worldIds whose uid was not found or did not decode on this install. */
  missing?: string[];
}

export interface ExtractKnownIconsOptions {
  /** Override the curated table (tests). */
  known?: KnownIconsFile;
  /** Map art: largest tier whose width ≤ this (default 1920). */
  mapArtMaxWidth?: number;
}

function cropRgba(
  img: { rgba: Uint8Array; width: number; height: number },
  rect: [number, number, number, number],
): { rgba: Uint8Array; width: number; height: number } {
  const x0 = Math.max(0, Math.min(img.width - 1, Math.round(rect[0] * img.width)));
  const y0 = Math.max(0, Math.min(img.height - 1, Math.round(rect[1] * img.height)));
  const w = Math.max(1, Math.min(img.width - x0, Math.round(rect[2] * img.width)));
  const h = Math.max(1, Math.min(img.height - y0, Math.round(rect[3] * img.height)));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    out.set(
      img.rgba.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4),
      y * w * 4,
    );
  return { rgba: out, width: w, height: h };
}

/** Decode a curated ref (uid, then `alt` fallbacks) to RGBA. */
export async function decodeKnownRef(
  forge: Forge,
  ref: KnownImageRef,
  pick: 'largest' | number = 'largest',
): Promise<{ rgba: Uint8Array; width: number; height: number } | undefined> {
  for (const uid of [ref.uid, ...(ref.alt ?? [])]) {
    const res = safeResolve(forge, uid);
    const img = res ? await decodeGuiImage(forge, res, pick).catch(() => undefined) : undefined;
    if (img) return ref.rect ? cropRgba(img, ref.rect) : img;
  }
  return undefined;
}

/**
 * Extract every curated HUD icon to `<cacheDir>/ui/icons/<IconKey>.png` and map art to
 * `<cacheDir>/ui/mapart/<worldId>.png`. Unknown/undecodable uids are skipped (listed in `missing`).
 */
export async function extractKnownIcons(
  forge: Forge,
  cacheDir: string,
  opts: ExtractKnownIconsOptions = {},
): Promise<KnownIcons> {
  const known = opts.known ?? KNOWN_ICONS;
  const result: KnownIcons = { icons: {}, mapArt: {}, missing: [] };
  const missing = result.missing as string[];
  // win/loss icons share glyphs: decode each distinct ref once
  const decoded = new Map<string, ReturnType<typeof decodeKnownRef>>();
  for (const key of ICON_KEYS) {
    const ref = known.icons[key];
    if (!ref) continue;
    const id = JSON.stringify([ref.uid, ref.alt, ref.rect]);
    const pending = decoded.get(id) ?? decodeKnownRef(forge, ref);
    decoded.set(id, pending);
    const img = await pending;
    if (!img) {
      missing.push(key);
      continue;
    }
    writePng(path.join(cacheDir, 'ui', 'icons', `${key}.png`), img.rgba, img.width, img.height);
    result.icons[key] = { url: iconUrl(key), w: img.width, h: img.height };
  }
  for (const [worldId, ref] of Object.entries(known.mapArt)) {
    const img = await decodeKnownRef(forge, ref, opts.mapArtMaxWidth ?? 1920);
    if (!img) {
      missing.push(`mapArt:${worldId}`);
      continue;
    }
    writePng(path.join(cacheDir, 'ui', 'mapart', `${worldId}.png`), img.rgba, img.width, img.height);
    result.mapArt[worldId] = { url: mapArtUrl(worldId), w: img.width, h: img.height };
  }
  return result;
}
