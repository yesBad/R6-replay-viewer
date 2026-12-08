/**
 * DepotDownloader binary and process runner (unit 72 — STUB, filled in by unit 72).
 *
 * DepotDownloader (https://github.com/SteamRE/DepotDownloader) is GPL-2.0: the app downloads the official release
 * at runtime and runs its CLI. None of its code is copied or bundled.
 */

import type { DepotLine, DepotRunOptions, DepotRunResult, DepotToolApi } from '../contracts';

/** Pinned release (coordinator-verified 2026-12-08). */
export const DEPOT_TOOL_RELEASE = {
  version: '3.4.0',
  url: 'https://github.com/SteamRE/DepotDownloader/releases/download/DepotDownloader_3.4.0/DepotDownloader-windows-x64.zip',
  sha256: '41c9e9f0df54b3ad02e67a11726756e5c73283bd7c2e1b04acfa5ae4c2ed3767',
  exe: 'DepotDownloader.exe',
} as const;

const todo = (what: string): Error => new Error(`${what}: not implemented (unit 72)`);

/** Path of a ready DepotDownloader.exe: `override` / `R6_DEPOT_TOOL`, else the pinned release under `<userData>/tools`. */
export async function ensureTool(_opts: {
  userData: string;
  override?: string;
  onProgress?(fraction: number): void;
}): Promise<string> {
  throw todo('ensureTool');
}

export async function runDepot(
  _tool: string,
  _args: string[],
  _opts?: DepotRunOptions,
): Promise<DepotRunResult> {
  throw todo('runDepot');
}

export function parseDepotLine(raw: string): DepotLine {
  return { kind: 'text', text: raw };
}

export const depotTool: DepotToolApi = { ensureTool, runDepot, parseDepotLine };
