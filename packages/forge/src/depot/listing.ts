/**
 * DepotDownloader `-manifest-only` listings (`manifest_<depot>_<manifest>.txt`; real samples in docs/research/depot/).
 *
 * Format (DepotDownloader 3.4.0, read from its public source, not copied):
 *
 *   Content Manifest for Depot 359551
 *
 *   Manifest ID / date     : 4626296325385318099 / 11/25/2026 22:52:33
 *   Total number of files  : 483
 *   Total number of chunks : 51639
 *   Total bytes on disk    : 52963963405
 *   Total bytes compressed : 49163627008
 *
 *
 *             Size Chunks File SHA                                 Flags Name
 *         84279296     81 0123…(40 hex)                                 0 datapc64.forge
 *
 * Rows are `{size,14} {chunks,6} {sha1 hex} {flags,5:x} {name}`: the flags column is **hexadecimal** (Steam's
 * EDepotFileFlag: `40` = 0x40 directory, `100` = 0x100 install script, `20` = 0x20 executable), and the name is
 * everything after the single space that follows it (paths may contain spaces; separators are backslashes).
 * Every manifest entry is listed, directories included, and `Total number of files` counts them too.
 */

export interface DepotFile {
  /** Path as listed (backslashes, relative to the install root). */
  path: string;
  size: number;
  chunks: number;
  /** SHA-1 of the whole file, lower-case hex (all zeros for directories). */
  sha: string;
  /**
   * DepotDownloader flags column, parsed as the **hex** number it is printed as (Steam EDepotFileFlag):
   * `0x40` (printed `40`) = directory, `0x100` (printed `100`) = install script, `0` = plain file. Test bits
   * with `DEPOT_FILE_FLAG` / `isDepotDirectory` rather than comparing to the printed text.
   */
  flags: number;
}

export interface DepotListing {
  depotId: string;
  manifestId: string;
  /** As printed (`11/25/2026 22:52:33`). */
  date?: string;
  /** `Total number of files` (directories included). */
  totalFiles?: number;
  totalChunks?: number;
  totalBytes?: number;
  totalBytesCompressed?: number;
  files: DepotFile[];
}

/** Steam EDepotFileFlag bits that appear in listings. */
export const DEPOT_FILE_FLAG = {
  userConfig: 0x1,
  versionedUserConfig: 0x2,
  encrypted: 0x4,
  readOnly: 0x8,
  hidden: 0x10,
  executable: 0x20,
  directory: 0x40,
  customExecutable: 0x80,
  installScript: 0x100,
  symlink: 0x200,
} as const;

export function isDepotDirectory(f: Pick<DepotFile, 'flags'>): boolean {
  return (f.flags & DEPOT_FILE_FLAG.directory) !== 0;
}

export function isDepotInstallScript(f: Pick<DepotFile, 'flags'>): boolean {
  return (f.flags & DEPOT_FILE_FLAG.installScript) !== 0;
}

/** Comparison key of a depot path: backslashes, lower case (Windows paths; DepotDownloader matches case-insensitively). */
export function depotPathKey(p: string): string {
  return p.replace(/\//g, '\\').toLowerCase();
}

const ROW_RE = /^\s*(\d+)\s+(\d+)\s+([0-9a-fA-F]{40})\s+([0-9a-fA-F]+) (.*)$/;
const HEAD_RE = /^([A-Za-z][A-Za-z /]*?)\s*:\s*(.*?)\s*$/;
const BOM = String.fromCharCode(0xfeff);

/**
 * Parse a `-manifest-only` listing. Tolerates CRLF / LF / CR line ends, a BOM, trailing spaces after header
 * values and blank lines. Throws on an unreadable row, or when the text has neither a depot header nor rows.
 */
export function parseManifestListing(text: string): DepotListing {
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  const out: DepotListing = { depotId: '', manifestId: '', files: [] };
  let inRows = false;
  for (const raw of body.split(/\r\n|\n|\r/)) {
    if (!raw.trim()) continue;
    if (!inRows) {
      const line = raw.trim();
      const dm = /^Content Manifest for Depot\s+(\d+)/i.exec(line);
      if (dm) {
        out.depotId = dm[1];
        continue;
      }
      if (/^Size\s+Chunks\s+File SHA\s+Flags\s+Name$/i.test(line)) {
        inRows = true;
        continue;
      }
      const isRow = ROW_RE.test(raw);
      const hm = isRow ? null : HEAD_RE.exec(line);
      if (hm) readHeader(out, hm[1].toLowerCase(), hm[2]);
      if (!isRow) continue; // a header or an unknown line
      inRows = true; // no column header: the rows start here
    }
    const m = ROW_RE.exec(raw);
    if (!m) throw new Error(`depot listing ${out.depotId || '?'}: unreadable row "${raw.slice(0, 120)}"`);
    out.files.push({
      path: m[5],
      size: Number(m[1]),
      chunks: Number(m[2]),
      sha: m[3].toLowerCase(),
      flags: Number.parseInt(m[4], 16),
    });
  }
  if (!out.depotId && !out.files.length) throw new Error('not a DepotDownloader manifest listing');
  if (out.depotId && !out.manifestId) throw new Error(`depot listing ${out.depotId}: no manifest id`);
  // A listing cut short (the tool killed while writing) must not pass for a complete build.
  if (out.totalFiles !== undefined && out.files.length !== out.totalFiles)
    throw new Error(
      `depot listing ${out.depotId}/${out.manifestId}: ${out.files.length} rows, header says ${out.totalFiles}`,
    );
  return out;
}

function readHeader(out: DepotListing, key: string, val: string): void {
  if (key === 'manifest id / date') {
    const m = /^(\d+)(?:\s*\/\s*(.+))?$/.exec(val);
    if (m) {
      out.manifestId = m[1];
      if (m[2]) out.date = m[2].trim();
    }
  } else if (key === 'total number of files') out.totalFiles = num(val);
  else if (key === 'total number of chunks') out.totalChunks = num(val);
  else if (key === 'total bytes on disk') out.totalBytes = num(val);
  else if (key === 'total bytes compressed') out.totalBytesCompressed = num(val);
}

function num(v: string): number | undefined {
  const n = Number(v.replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}
