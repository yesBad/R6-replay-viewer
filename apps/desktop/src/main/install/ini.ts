/**
 * Minimal INI reader for Siege's `GameSettings.ini` (read-only; we never write it).
 * `[SECTION]` headers, `key=value` lines, `;` / `#` full-line comments. Section and key lookups are
 * case-insensitive. Keys before the first section land in section ''.
 */

export type Ini = Record<string, Record<string, string>>;

export function parseIni(text: string): Ini {
  const out: Ini = {};
  let section = '';
  out[section] = {};
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sec = /^\[(.*)\]$/.exec(line);
    if (sec) {
      section = sec[1].trim();
      out[section] ??= {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[section][line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** Value of `key` in `section` (or in any section when `section` is undefined). */
export function iniGet(ini: Ini, section: string | undefined, key: string): string | undefined {
  const lk = key.toLowerCase();
  const ls = section?.toLowerCase();
  for (const [s, kv] of Object.entries(ini)) {
    if (ls !== undefined && s.toLowerCase() !== ls) continue;
    for (const [k, v] of Object.entries(kv)) if (k.toLowerCase() === lk) return v;
  }
  return undefined;
}

/** Plausible vertical FOV range accepted from the game file (the game offers 60–90). */
export const FOV_RANGE: [number, number] = [30, 150];

/**
 * `DefaultFOV` ("Default vertical field of view (degrees)") from `[DISPLAY_SETTINGS]`, falling back to
 * any section. Returns undefined when absent or implausible.
 */
export function readDefaultFov(text: string): number | undefined {
  const ini = parseIni(text);
  const raw = iniGet(ini, 'DISPLAY_SETTINGS', 'DefaultFOV') ?? iniGet(ini, undefined, 'DefaultFOV');
  if (raw === undefined || raw === '') return undefined;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < FOV_RANGE[0] || v > FOV_RANGE[1]) return undefined;
  return Math.round(v * 100) / 100;
}
