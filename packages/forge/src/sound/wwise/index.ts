/**
 * Wwise model (sound.md): HIRC v154 parser (strict size check), event → action → container resolution
 * → WwiseVoice[]; FNV-1 names from wwnames (downloaded at first run into the cache, never bundled).
 * OWNER: unit 16. SCAFFOLD STUB.
 */
import type { WwiseBank, WwiseVoice } from '../../contracts';

export function parseBank(bytes: Uint8Array): WwiseBank | undefined {
  void bytes;
  return undefined;
}

export function resolveEvent(_banks: Map<number, WwiseBank>, _eventId: number): WwiseVoice[] {
  return [];
}

/** id → name from a wwnames-style list (lines of names; ids = fnv1Lower(name)). */
export function loadNames(_text: string): Map<number, string> {
  return new Map();
}
