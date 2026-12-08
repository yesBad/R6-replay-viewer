/**
 * DepotDownloader manifest listings and file selection (unit 74 — STUB, filled in by unit 74).
 *
 * `-manifest-only` writes `manifest_<depot>_<manifest>.txt` (real samples: docs/research/depot/). Selection
 * turns a listing into the files a scope needs, and `toFilelist` into DepotDownloader `-filelist` text.
 */

import type { DepotScope } from '@r6/shared';

export interface DepotFile {
  /** Path as listed (backslashes, relative to the install root). */
  path: string;
  size: number;
  chunks: number;
  sha: string;
  /** DepotDownloader flags column (`40` = directory, `100` = install script, `0` = file). */
  flags: number;
}

export interface DepotListing {
  depotId: string;
  manifestId: string;
  /** As printed (`11/25/2026 22:52:33`). */
  date?: string;
  totalFiles?: number;
  totalBytes?: number;
  files: DepotFile[];
}

export interface DepotSelectOptions {
  scope: DepotScope;
  /** Map for `scope: 'map'`. */
  worldId?: string;
  /** Max texture tier wanted (0…4, `settings.assets.textureTier`); higher `textures{k}` forges are skipped. */
  textureTier?: number;
}

export interface DepotSelection {
  files: DepotFile[];
  bytes: number;
  /** Why each pattern was chosen (for logs and the unit report). */
  notes?: string[];
}

const todo = (what: string): Error => new Error(`${what}: not implemented (unit 74)`);

export function parseManifestListing(_text: string): DepotListing {
  throw todo('parseManifestListing');
}

export function selectDepotFiles(_listing: DepotListing, _opts: DepotSelectOptions): DepotSelection {
  throw todo('selectDepotFiles');
}

/** DepotDownloader `-filelist` text: one path (or `regex:<pattern>`) per line. */
export function toFilelist(files: DepotFile[]): string {
  return `${files.map((f) => f.path).join('\n')}\n`;
}
