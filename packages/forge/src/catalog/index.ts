/**
 * GUI texture catalog + known HUD icons (forge-format.md §5). OWNER: unit 08.
 * `buildGuiCatalog` renders contact sheets of GUI textures for identification; `known-icons.json`
 * (uid → IconKey, map art per worldid) is curated from them; `extractKnownIcons` writes
 * `<cacheDir>/ui/icons/<IconKey>.png` and `<cacheDir>/ui/mapart/<worldId>.png`.
 * SCAFFOLD STUB.
 */
import type { IconKey, ImageEntry } from '@r6/shared';
import type { Forge } from '../core/forge';

export interface GuiCatalogOptions {
  outDir: string;
  /** Limit forges (default: all *guitextures* forges). */
  forges?: string[];
  thumb?: number;
  perSheet?: number;
}

export async function buildGuiCatalog(
  _forge: Forge,
  _opts: GuiCatalogOptions,
): Promise<{ sheets: string[]; textures: number }> {
  return { sheets: [], textures: 0 };
}

export interface KnownIcons {
  icons: Partial<Record<IconKey, ImageEntry>>;
  mapArt: Record<string, ImageEntry>;
}

export async function extractKnownIcons(_forge: Forge, _cacheDir: string): Promise<KnownIcons> {
  return { icons: {}, mapArt: {} };
}
