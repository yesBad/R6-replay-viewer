/**
 * Sound media index (sound.md): banks (BKHD/DIDX/DATA) in soundbank forges, in-memory media, and
 * soundmedia RIFF/PLUG resources keyed by cacheID (first 4 bytes of the WEM `hash` chunk).
 * Newest-forge precedence; persisted to `<cacheDir>/sound/media-index.json`. OWNER: unit 14.
 * SCAFFOLD STUB.
 */
import type { MediaIndex, MediaIndexEntry } from '../../contracts';
import type { Forge } from '../../core/forge';

export async function buildMediaIndex(_forge: Forge): Promise<MediaIndex> {
  return {
    version: 1,
    builtAt: new Date().toISOString(),
    banks: [],
    media: [],
    stats: { banks: 0, inMemory: 0, riff: 0, streamedResolved: 0, streamedTotal: 0 },
  };
}

/** Raw media bytes (RIFF WEM / PLUG payload) for an index entry. */
export function readMediaBytes(forge: Forge, e: MediaIndexEntry): Uint8Array | undefined {
  const r = forge.read(BigInt(e.resourceUid));
  return r?.payload.subarray(e.offset, e.offset + e.length);
}
