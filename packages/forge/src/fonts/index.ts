/**
 * Font extraction: carve sfnt (TTF/OTF) files out of type 0x9770EC87 sub-files in
 * datapc64_ui_playgo.forge, name them from the `name` table (forge-format.md §5). OWNER: unit 07.
 * Fonts are commercial: extracted at runtime into the user's cache, never bundled or committed.
 * SCAFFOLD STUB.
 */
import type { FontEntry } from '@r6/shared';
import type { Forge } from '../core/forge';

export async function extractFonts(_forge: Forge, _cacheDir: string): Promise<FontEntry[]> {
  return [];
}
