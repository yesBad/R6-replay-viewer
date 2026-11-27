/**
 * Bounded little-endian reader for Wwise bank structures. Every read checks the current limit and throws
 * `HircRangeError` on overrun, so a per-object parse either consumes exactly its declared size or fails.
 * Own implementation (format facts: docs/research/sound.md §3).
 */

export class HircRangeError extends RangeError {
  constructor(
    readonly at: number,
    readonly need: number,
    readonly end: number,
  ) {
    super(`read of ${need} B at ${at} passes the end ${end}`);
  }
}

export class BinReader {
  readonly dv: DataView;
  pos: number;
  end: number;

  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    end = bytes.length,
  ) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = start;
    this.end = end;
  }

  get remaining(): number {
    return this.end - this.pos;
  }

  private need(n: number): number {
    const at = this.pos;
    if (n < 0 || at + n > this.end) throw new HircRangeError(at, n, this.end);
    this.pos = at + n;
    return at;
  }

  u8(): number {
    return this.bytes[this.need(1)];
  }
  s8(): number {
    return this.dv.getInt8(this.need(1));
  }
  u16(): number {
    return this.dv.getUint16(this.need(2), true);
  }
  s16(): number {
    return this.dv.getInt16(this.need(2), true);
  }
  u32(): number {
    return this.dv.getUint32(this.need(4), true);
  }
  s32(): number {
    return this.dv.getInt32(this.need(4), true);
  }
  f32(): number {
    return this.dv.getFloat32(this.need(4), true);
  }
  f64(): number {
    return this.dv.getFloat64(this.need(8), true);
  }
  /** Wwise 7-bit variable-length integer: big-endian groups, MSB = continuation. */
  var(): number {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    throw new RangeError(`varint longer than 5 bytes at ${this.pos - 5}`);
  }
  skip(n: number): void {
    this.need(n);
  }
  bytesOf(n: number): Uint8Array {
    const at = this.need(n);
    return this.bytes.subarray(at, at + n);
  }
  /** Zero-terminated latin1 string (consumes the terminator). */
  cstr(): string {
    let s = '';
    for (;;) {
      const c = this.u8();
      if (!c) return s;
      s += String.fromCharCode(c);
    }
  }
  /** `n` items read by `fn`. Guards absurd counts before allocating. */
  list<T>(n: number, minItemBytes: number, fn: () => T): T[] {
    if (n * minItemBytes > this.remaining) throw new HircRangeError(this.pos, n * minItemBytes, this.end);
    const out = new Array<T>(n);
    for (let i = 0; i < n; i++) out[i] = fn();
    return out;
  }
}

/** Little-endian writer used by the synthetic bank builder (tests, other units' fixtures). */
export class BinWriter {
  private buf = new Uint8Array(256);
  private dv = new DataView(this.buf.buffer);
  length = 0;

  private grow(n: number): number {
    const at = this.length;
    if (at + n > this.buf.length) {
      let cap = this.buf.length * 2;
      while (cap < at + n) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, at));
      this.buf = nb;
      this.dv = new DataView(nb.buffer);
    }
    this.length = at + n;
    return at;
  }

  // `grow` may reallocate `buf`/`dv`: always take the offset first, then touch the (new) view.
  u8(v: number): this {
    const at = this.grow(1);
    this.buf[at] = v & 0xff;
    return this;
  }
  s8(v: number): this {
    const at = this.grow(1);
    this.dv.setInt8(at, v);
    return this;
  }
  u16(v: number): this {
    const at = this.grow(2);
    this.dv.setUint16(at, v, true);
    return this;
  }
  s16(v: number): this {
    const at = this.grow(2);
    this.dv.setInt16(at, v, true);
    return this;
  }
  u32(v: number): this {
    const at = this.grow(4);
    this.dv.setUint32(at, v >>> 0, true);
    return this;
  }
  s32(v: number): this {
    const at = this.grow(4);
    this.dv.setInt32(at, v, true);
    return this;
  }
  f32(v: number): this {
    const at = this.grow(4);
    this.dv.setFloat32(at, v, true);
    return this;
  }
  f64(v: number): this {
    const at = this.grow(8);
    this.dv.setFloat64(at, v, true);
    return this;
  }
  var(v: number): this {
    const groups: number[] = [];
    let x = Math.trunc(v);
    do {
      groups.unshift(x % 128);
      x = Math.floor(x / 128);
    } while (x > 0);
    for (let i = 0; i < groups.length; i++) this.u8(groups[i] | (i < groups.length - 1 ? 0x80 : 0));
    return this;
  }
  bytes(b: Uint8Array): this {
    const at = this.grow(b.length);
    this.buf.set(b, at);
    return this;
  }
  tag(s: string): this {
    for (let i = 0; i < 4; i++) this.u8(s.charCodeAt(i));
    return this;
  }
  cstr(s: string): this {
    for (let i = 0; i < s.length; i++) this.u8(s.charCodeAt(i));
    return this.u8(0);
  }
  /** Patch a u32 at `at`. */
  setU32(at: number, v: number): this {
    this.dv.setUint32(at, v >>> 0, true);
    return this;
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}
