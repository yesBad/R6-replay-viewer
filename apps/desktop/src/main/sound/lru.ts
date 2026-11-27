/** Byte-capped LRU for converted media (Map insertion order = recency). */
export interface CachedMedia {
  mime: string;
  bytes: Uint8Array;
}

export class ByteLru<V extends { bytes: Uint8Array }> {
  private map = new Map<string, V>();
  private total = 0;

  constructor(
    readonly maxBytes: number,
    /** Items larger than this are not cached (default: a quarter of the cap). */
    readonly maxItemBytes = Math.floor(maxBytes / 4),
  ) {}

  get bytes(): number {
    return this.total;
  }
  get size(): number {
    return this.map.size;
  }

  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }

  set(key: string, v: V): void {
    const old = this.map.get(key);
    if (old) {
      this.map.delete(key);
      this.total -= old.bytes.length;
    }
    if (v.bytes.length > this.maxItemBytes) return;
    this.map.set(key, v);
    this.total += v.bytes.length;
    while (this.total > this.maxBytes && this.map.size > 1) {
      const [k, x] = this.map.entries().next().value as [string, V];
      this.map.delete(k);
      this.total -= x.bytes.length;
    }
  }

  clear(): void {
    this.map.clear();
    this.total = 0;
  }
}
