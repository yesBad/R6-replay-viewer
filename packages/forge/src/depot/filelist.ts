/**
 * DepotDownloader `-filelist` text.
 *
 * Semantics (DepotDownloader 3.4.0 `Program.cs` / `ContentDownloader.cs`, read only):
 *   - the file is read line by line (`\r\n`, `\n` or `\r`); blank / whitespace-only lines are skipped; there are no
 *     comments and lines are **not** trimmed;
 *   - a line starting with `regex:` (case-sensitive prefix) is a .NET regex compiled with IgnoreCase and tested
 *     unanchored (`Match`) against the manifest path with `\` replaced by `/`;
 *   - any other line has `\` replaced by `/` and goes into a case-insensitive (OrdinalIgnoreCase) set that is tested
 *     against the manifest path, also with `\` → `/`;
 *   - directories are filtered like files (they are created only when listed, or implicitly as a file's parent);
 *   - `-manifest-only` output is never filtered.
 * So plain paths need no escaping and either separator works. `toFilelist` writes `/` and falls back to an
 * anchored, escaped `regex:` line only where a plain line cannot express the path: a path that itself starts with
 * `regex:`, a blank one, or one containing a line break.
 */
import type { DepotFile } from './listing';

const RE_PREFIX = 'regex:';
/** Characters with a meaning in a .NET (and JS) regex outside a class. */
const RE_META = /[\\^$.|?*+()[\]{}#]/g;

/** A path as a filelist line. */
export function filelistLine(p: string): string {
  const slash = p.replace(/\\/g, '/');
  const plainOk = slash.trim() !== '' && !/[\r\n]/.test(slash) && !slash.startsWith(RE_PREFIX);
  if (plainOk) return slash;
  const esc = slash
    .replace(RE_META, (c) => `\\${c}`)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `${RE_PREFIX}^${esc}$`;
}

/** DepotDownloader `-filelist` text: one path (or `regex:<pattern>`) per line, deduplicated case-insensitively. */
export function toFilelist(files: readonly Pick<DepotFile, 'path'>[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const f of files) {
    const k = f.path.replace(/\\/g, '/').toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    lines.push(filelistLine(f.path));
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

export interface ParsedFilelist {
  /** Plain entries, lower-cased, `/` separators. */
  paths: Set<string>;
  regexes: RegExp[];
}

/** Read filelist text the way DepotDownloader does (for tests and for checking a filelist before a run). */
export function parseFilelist(text: string): ParsedFilelist {
  const out: ParsedFilelist = { paths: new Set(), regexes: [] };
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!line.trim()) continue;
    if (line.startsWith(RE_PREFIX)) out.regexes.push(new RegExp(line.slice(RE_PREFIX.length), 'i'));
    else out.paths.add(line.replace(/\\/g, '/').toLowerCase());
  }
  return out;
}

/** Whether DepotDownloader would download manifest path `p` with this filelist. */
export function filelistIncludes(list: ParsedFilelist, p: string): boolean {
  const n = p.replace(/\\/g, '/');
  if (list.paths.has(n.toLowerCase())) return true;
  return list.regexes.some((r) => r.test(n));
}
