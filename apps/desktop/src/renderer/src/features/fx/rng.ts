/** Deterministic hashing (unit 42): every particle parameter is a pure function of (effect, layer, index). */

/** 32-bit integer hash (lowbias32). */
export function hash32(x: number): number {
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/** Seeded stream of uniform numbers in [0, 1). */
export class Rng {
  private s: number;
  constructor(...seed: number[]) {
    let h = 0x9e3779b9;
    for (const v of seed) h = hash32((h ^ Math.floor(v * 65_537 + 0.5)) >>> 0);
    this.s = h || 1;
  }
  next(): number {
    this.s = hash32(this.s + 0x6d2b79f5);
    return this.s / 4_294_967_296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.next();
  }
  /** Uniform direction on the unit sphere. */
  sphere(out: [number, number, number]): [number, number, number] {
    const z = 2 * this.next() - 1;
    const a = this.next() * Math.PI * 2;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    out[0] = r * Math.cos(a);
    out[1] = r * Math.sin(a);
    out[2] = z;
    return out;
  }
}
