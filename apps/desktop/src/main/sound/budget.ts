/**
 * Memory / disk budgets of the sound path (unit 95), scaled with the machine's RAM (`os.totalmem()`), so a
 * 4–8 GB laptop does not hold a desktop's worth of converted audio:
 *   converted-media LRU in main (handler)   ≤ 4 GB: 64 MB · ≤ 8 GB: 128 MB · more: 256 MB
 *   forge payload LRU in the sound worker   ≤ 8 GB: 48 MB · more: 96 MB
 * Misses are cheap once the disk cache holds the conversion (a file read instead of a WEM decode).
 */
const MB = 1024 * 1024;
const GB = 1024 * MB;

export function soundMemoryBytes(totalMem: number): number {
  if (!(totalMem > 0)) return 256 * MB;
  if (totalMem <= 4.5 * GB) return 64 * MB;
  if (totalMem <= 8.5 * GB) return 128 * MB;
  return 256 * MB;
}

export function forgeCacheBytes(totalMem: number): number {
  if (!(totalMem > 0)) return 96 * MB;
  return totalMem <= 8.5 * GB ? 48 * MB : 96 * MB;
}

/** Disk cache cap for converted media (`<cache>/sound/decoded`). */
export const SOUND_DISK_BYTES = 768 * MB;
