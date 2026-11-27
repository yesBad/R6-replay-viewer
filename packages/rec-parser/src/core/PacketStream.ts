/**
 * Demuxed view of a round: per-channel packets with times. Decoders take a PacketStream and read
 * `byType(CHANNEL.X)`; payloads are zero-copy subarrays of the decompressed frame stream.
 */
import { type FrameStream, type RecContainer, readContainer, readFrameStream, staticData } from './container';

/** Stable channel type ids (rec-format.md §1.5). */
export const CHANNEL = {
  entities: 0xe3c4a520,
  properties: 0x0bdd8fa9,
  health: 0xd354fe63,
  possession: 0x35c4a4ac,
  unknown3D: 0x3d6aeef5,
  loadouts: 0x832de4ee,
  spawned: 0x6f97875f,
  pings: 0xc1c2b926,
} as const;

export interface Packet {
  frame: number;
  /** Seconds from recording start. */
  t: number;
  data: Uint8Array;
}

export class PacketStream {
  readonly frames: FrameStream;
  private cache = new Map<number, Packet[]>();
  private staticCache = new Map<number, Uint8Array | null>();

  constructor(readonly container: RecContainer) {
    this.frames = readFrameStream(container);
  }

  static fromBytes(bytes: Uint8Array): PacketStream {
    return new PacketStream(readContainer(bytes));
  }

  static async open(file: string): Promise<PacketStream> {
    const { openRec } = await import('./container');
    return new PacketStream(await openRec(file));
  }

  get header(): [string, string][] {
    return this.container.kv;
  }

  /** First value of a header key. */
  kv(key: string): string | undefined {
    return this.container.kv.find(([k]) => k === key)?.[1];
  }

  get duration(): number {
    const ft = this.container.frameTimes;
    return ft.length ? ft[ft.length - 1] : 0;
  }

  timeOf(frame: number): number {
    const ft = this.container.frameTimes;
    return ft[Math.min(frame, ft.length - 1)] ?? 0;
  }

  typeIds(): number[] {
    return [...new Set(this.frames.sections.map((s) => s.typeId))];
  }

  /** All packets of a channel in frame order (sections of the same type are concatenated). */
  byType(typeId: number): Packet[] {
    const hit = this.cache.get(typeId);
    if (hit) return hit;
    const out: Packet[] = [];
    const data = this.frames.data;
    for (const s of this.frames.sections) {
      if (s.typeId !== typeId) continue;
      for (let i = 0; i < s.frames.length; i++) {
        const frame = s.frames[i];
        out.push({
          frame,
          t: this.timeOf(frame),
          data: data.subarray(s.offsets[i], s.offsets[i] + s.lengths[i]),
        });
      }
    }
    out.sort((a, b) => a.frame - b.frame);
    this.cache.set(typeId, out);
    return out;
  }

  /** Static snapshot of a channel (decompressed, length prefix stripped). */
  static(typeId: number): Uint8Array | undefined {
    if (!this.staticCache.has(typeId))
      this.staticCache.set(typeId, staticData(this.container, typeId) ?? null);
    return this.staticCache.get(typeId) ?? undefined;
  }
}
