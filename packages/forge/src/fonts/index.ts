/**
 * Font extraction: carve sfnt (TTF/OTF) files out of type 0x9770EC87 sub-files in
 * datapc64_ui_playgo.forge, name them from the `name` table (forge-format.md §5). OWNER: unit 07.
 * Fonts are commercial: extracted at runtime into the user's cache, never bundled or committed.
 *
 * Resource payload (measured, Y11S3): `u32 kind 0x9770EC87, u32 fontLength, sfnt[fontLength]`.
 * We do not rely on the kind: every sub-file of the UI forges is checked for an sfnt header in its
 * first bytes (`00 01 00 00` / `OTTO` / `true` + a valid table directory), so moved fonts are still found.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cacheUrl, type FontEntry } from '@r6/shared';
import type { Forge } from '../core/forge';
import { forEachSubFile, forgesMatching } from '../extract/subfiles';
import {
  type FontMeta,
  type FontNames,
  findSfnt,
  parseSfntDirectory,
  readFontMeta,
  type SfntInfo,
  sfntCarveLength,
  weightFromStyleName,
} from './sfnt';

export * from './sfnt';

/** Sub-file type holding one embedded font (forge-format.md §5). */
export const FONT_RESOURCE_KIND = 0x9770ec87;
/** How far into a payload we look for an sfnt header. */
const SFNT_SEARCH = 64;

export interface CarvedFont {
  /** The standalone font file bytes (a view into the payload). */
  bytes: Uint8Array;
  info: SfntInfo;
  meta: FontMeta;
}

/** Carve a complete font out of a resource payload, or undefined when it holds none. */
export function carveFont(payload: Uint8Array, searchBytes = SFNT_SEARCH): CarvedFont | undefined {
  const found = findSfnt(payload, 0, Math.min(payload.length, searchBytes + 12));
  if (!found) return undefined;
  const declared =
    found.at >= 4
      ? new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(found.at - 4, true)
      : undefined;
  const len = sfntCarveLength(payload, found, declared);
  const bytes = payload.subarray(found.at, found.at + len);
  const info = parseSfntDirectory(bytes, 0);
  if (!info) return undefined;
  return { bytes, info, meta: readFontMeta(bytes, info) };
}

const WIDTH_WORDS = /\b(condensed|cond|narrow|compressed|extended|expanded|wide)\b/i;

function stripStyleSuffix(name: string, style: string | undefined): string {
  if (!style) return name;
  const esc = style.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out = name.replace(new RegExp(`[- ]${esc}$`, 'i'), '');
  return out || name;
}

/**
 * CSS family for a font: the typographic family (nameID 16) unless its subfamily carries a width
 * ("Condensed Bold" → keep the nameID 1 family so condensed faces don't shadow the normal ones), else the
 * nameID 1 family with a trailing "-Regular"-style suffix removed ("Scout-Regular" → "Scout").
 */
export function fontFamilyOf(meta: FontNames): string {
  const tf = meta.typographicFamily;
  if (tf && !useLegacyNames(meta)) return tf;
  const fam = meta.family ?? meta.postScriptName ?? meta.fullName ?? 'Unknown';
  return stripStyleSuffix(fam, meta.subfamily);
}

/** The typographic subfamily carries a width ("Condensed Bold"): use the nameID 1/2 pair instead. */
function useLegacyNames(meta: FontNames): boolean {
  return !!meta.typographicFamily && WIDTH_WORDS.test(meta.typographicSubfamily ?? '');
}

/** Style label used in the file name ("Bold", "Regular Italic"): nameID 17, else nameID 2. */
export function fontStyleLabel(meta: FontNames): string {
  if (useLegacyNames(meta)) return meta.subfamily ?? 'Regular';
  return meta.typographicSubfamily ?? meta.subfamily ?? 'Regular';
}

/**
 * CSS weight: OS/2 usWeightClass, except when the style name says bold (≥ 600) but the class is lighter
 * (Scout*-Bold ship usWeightClass 450) — then the style name wins so `font-weight: 700` maps to it.
 */
export function fontCssWeight(meta: FontMeta): number {
  const named = weightFromStyleName(fontStyleLabel(meta).replace(/([a-z])([A-Z])/g, '$1 $2'));
  if (named >= 600 && meta.weight < 600) return named;
  return meta.weight;
}

function safeName(s: string): string {
  return s.replace(/\s+/g, '').replace(/[^A-Za-z0-9._-]/g, '_') || 'font';
}

/** File name `<Family>-<Style>.<ext>` with spaces removed. */
export function fontFileName(meta: FontMeta): string {
  return `${safeName(fontFamilyOf(meta))}-${safeName(fontStyleLabel(meta))}.${meta.ext}`;
}

export interface ExtractFontsOptions {
  /** Forges to scan (default: every indexed forge whose name contains `_ui`). */
  forges?: string[];
  /** Rewrite files even if an identical file is already cached. */
  force?: boolean;
  signal?: AbortSignal;
  log?: (msg: string) => void;
  onProgress?: (done: number, total: number, message?: string) => void;
}

/** Extra details per extracted font (FontEntry + provenance), for reports and tests. */
export interface ExtractedFont extends FontEntry {
  uid: string;
  bytes: number;
  postScriptName?: string;
  fullName?: string;
  sha1: string;
}

/** Default forges holding fonts: the UI forges (`datapc64_ui_playgo.forge`). */
export function defaultFontForges(forge: Forge): string[] {
  return forgesMatching(forge, (n) => /_ui[_.]/i.test(n));
}

/**
 * Extract every embedded font to `<cacheDir>/ui/fonts/` and return FontEntry rows (deduplicated by
 * content), sorted by family, weight, style.
 */
export async function extractFonts(
  forge: Forge,
  cacheDir: string,
  opts: ExtractFontsOptions = {},
): Promise<FontEntry[]> {
  return (await extractFontsDetailed(forge, cacheDir, opts)).map(({ family, weight, style, file, url }) => ({
    family,
    weight,
    style,
    file,
    url,
  }));
}

export async function extractFontsDetailed(
  forge: Forge,
  cacheDir: string,
  opts: ExtractFontsOptions = {},
): Promise<ExtractedFont[]> {
  const forges = opts.forges ?? defaultFontForges(forge);
  const dir = path.join(cacheDir, 'ui', 'fonts');
  fs.mkdirSync(dir, { recursive: true });
  const seen = new Map<string, ExtractedFont>();
  const usedNames = new Set<string>();
  const out: ExtractedFont[] = [];
  forges.forEach((name, i) => {
    opts.onProgress?.(i, forges.length, name);
    forEachSubFile(
      forge,
      name,
      (sub) => {
        const carved = carveFont(sub.payload);
        if (!carved) return;
        const sha1 = createHash('sha1').update(carved.bytes).digest('hex');
        if (seen.has(sha1)) return;
        let file = fontFileName(carved.meta);
        if (usedNames.has(file.toLowerCase())) {
          const ext = path.extname(file);
          file = `${file.slice(0, -ext.length)}-${sub.uid.toString(16).toUpperCase()}${ext}`;
        }
        usedNames.add(file.toLowerCase());
        const abs = path.join(dir, file);
        if (opts.force || !sameFile(abs, carved.bytes.length, sha1)) fs.writeFileSync(abs, carved.bytes);
        const rel = `ui/fonts/${file}`;
        const entry: ExtractedFont = {
          family: fontFamilyOf(carved.meta),
          weight: fontCssWeight(carved.meta),
          style: carved.meta.italic ? 'italic' : 'normal',
          file: rel,
          url: cacheUrl(rel),
          uid: sub.uid.toString(),
          bytes: carved.bytes.length,
          postScriptName: carved.meta.postScriptName,
          fullName: carved.meta.fullName,
          sha1,
        };
        seen.set(sha1, entry);
        out.push(entry);
        opts.log?.(`font ${file} (${entry.family} ${entry.weight} ${entry.style}, ${entry.bytes} B)`);
      },
      opts.signal,
    );
  });
  opts.onProgress?.(forges.length, forges.length);
  return out.sort(
    (a, b) => a.family.localeCompare(b.family) || a.weight - b.weight || a.style.localeCompare(b.style) || 0,
  );
}

/** True when `file` already holds exactly these bytes (size check first, then sha1). */
function sameFile(file: string, size: number, sha1: string): boolean {
  try {
    if (fs.statSync(file).size !== size) return false;
    return createHash('sha1').update(fs.readFileSync(file)).digest('hex') === sha1;
  } catch {
    return false;
  }
}
