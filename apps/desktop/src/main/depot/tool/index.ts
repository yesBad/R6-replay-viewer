/**
 * DepotDownloader binary and process runner (unit 72). Plain Node (no `electron` import): unit 75 passes
 * `userData` in, and vitest runs it directly.
 *
 * DepotDownloader (https://github.com/SteamRE/DepotDownloader) is GPL-2.0: the app downloads the official release
 * at runtime and runs its CLI. None of its code is copied or bundled.
 *
 *   ensureTool      override / `R6_DEPOT_TOOL`, else the pinned release, SHA-256 checked, unpacked to the FIXED
 *                   path `<userData>/tools/DepotDownloader/<version>/` (the remembered Steam login is keyed by the
 *                   exe's location, see ./install.ts)
 *   runDepot        spawn, parsed lines, QR prompts, cancel (process tree), "login ok, then silent" (./run.ts)
 *   parseDepotLine  one output line → `DepotLine` (./parse.ts)
 *   buildDepotArgs  argument vectors without passwords (./args.ts)
 *
 * Secrets: DepotDownloader never prints a password or token, and this module never passes one. It does print
 * the Steam username (`Logging '<user>' into Steam3...`, the QR success line); `runDepot` hands it to the caller,
 * which must pass anything it logs through `redactUsername`.
 */

import type { DepotLine, DepotToolApi } from '../contracts';
import { type EnsureToolOptions, ensureToolImpl } from './install';
import { parseDepotLine as parse } from './parse';
import { type RunDepotOptions, type RunDepotResult, runDepotImpl } from './run';

export type { DepotArgsOptions } from './args';
export { buildDepotArgs } from './args';
export type { EnsureToolOptions, ToolRelease } from './install';
export { systemTar, toolInstallDir } from './install';
export { QR_CHANGED, QR_START, redactUsername } from './parse';
export type { RunDepotOptions, RunDepotResult } from './run';
export { DEFAULT_SILENT_AFTER_LOGIN_MS } from './run';

/** Pinned release (coordinator-verified 2026-12-08). */
export const DEPOT_TOOL_RELEASE = {
  version: '3.4.0',
  url: 'https://github.com/SteamRE/DepotDownloader/releases/download/DepotDownloader_3.4.0/DepotDownloader-windows-x64.zip',
  sha256: '41c9e9f0df54b3ad02e67a11726756e5c73283bd7c2e1b04acfa5ae4c2ed3767',
  exe: 'DepotDownloader.exe',
} as const;

/** Path of a ready DepotDownloader.exe: `override` / `R6_DEPOT_TOOL`, else the pinned release under `<userData>/tools`. */
export async function ensureTool(opts: EnsureToolOptions): Promise<string> {
  return ensureToolImpl(opts, DEPOT_TOOL_RELEASE);
}

export async function runDepot(
  tool: string,
  args: string[],
  opts?: RunDepotOptions,
): Promise<RunDepotResult> {
  return runDepotImpl(tool, args, opts);
}

export function parseDepotLine(raw: string): DepotLine {
  return parse(raw);
}

export const depotTool: DepotToolApi = { ensureTool, runDepot, parseDepotLine };
