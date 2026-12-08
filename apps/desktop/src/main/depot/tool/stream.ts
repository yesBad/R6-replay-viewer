/**
 * Byte stream → lines, and QR blocks → module grids (unit 72).
 *
 * DepotDownloader writes through the console code page (CP437 here, the OEM code page in general), so output is
 * read as bytes and decoded as Latin-1: every byte becomes one char, and the CP437 full block 0xDB becomes
 * `Û`. A console set to UTF-8 (code page 65001) writes U+2588 instead; both count as a dark module.
 *
 * A QR block (DepotDownloader 3.4.0, measured on a real login: 29×29 modules, 37 rows of 74 chars) is:
 *   `Use the Steam Mobile App to sign in with this QR code:`
 *   4 rows of spaces (quiet zone), then one text row per module row, then 4 rows of spaces;
 *   each module is two chars (`ÛÛ` dark, two spaces light), with 8 spaces (4 modules) left and right.
 */

/** Dark module chars after Latin-1 decoding: CP437 0xDB, and U+2588 as it arrives from a UTF-8 console. */
const DARK = 'Û';
const UTF8_FULL_BLOCK_AS_LATIN1 = 'â\u0096\u0088';

/** Splits a byte stream into lines on CR, LF or CRLF. */
export class LineSplitter {
  private buf = '';
  private pendingCr = false;

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    let s = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
    if (this.pendingCr && s.startsWith('\n')) s = s.slice(1);
    this.pendingCr = false;
    let start = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      this.onLine(this.buf + s.slice(start, i));
      this.buf = '';
      if (c === 13) {
        if (i + 1 < s.length) {
          if (s.charCodeAt(i + 1) === 10) i++;
        } else {
          this.pendingCr = true;
        }
      }
      start = i + 1;
    }
    this.buf += s.slice(start);
  }

  /** Emit what is left (a last line without a terminator). */
  end(): void {
    if (this.buf.length > 0) this.onLine(this.buf);
    this.buf = '';
    this.pendingCr = false;
  }
}

/** Normalise a decoded line so a dark module is always `Û`. */
function normalise(line: string): string {
  return line.includes(UTF8_FULL_BLOCK_AS_LATIN1)
    ? line.split(UTF8_FULL_BLOCK_AS_LATIN1).join(DARK)
    : line.split('█').join(DARK);
}

/** True for a line that can be part of a QR block: only spaces and dark blocks, not empty. */
export function isQrRow(line: string): boolean {
  const l = normalise(line);
  if (l.length === 0) return false;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (c !== ' ' && c !== DARK) return false;
  }
  return true;
}

/**
 * Collects the rows of one QR block. `push` returns the module grid as soon as the last module row arrives (the
 * process then waits for the scan, so the block's end cannot be detected by the next line), `undefined` while
 * the block is incomplete, and `null` when the line is not part of a QR block.
 */
export class QrAssembler {
  private rows: string[] = [];
  /** Char column of the first module and the number of modules, from the first dark row. */
  private left = -1;
  private size = 0;

  /** True once the first module row arrived. */
  get started(): boolean {
    return this.size > 0;
  }

  push(line: string): boolean[][] | undefined | null {
    // An empty line is a quiet-zone row (or an all-light module row) whose trailing spaces were trimmed.
    const blank = line.trim() === '';
    if (!blank && !isQrRow(line)) return null;
    const l = normalise(line);
    if (this.size === 0) {
      const first = l.indexOf(DARK);
      if (first < 0) return undefined; // top quiet zone
      const last = l.lastIndexOf(DARK);
      // The first dark row is the top edge of the two upper finder patterns, so it spans the whole code.
      const width = last - first + 1;
      if (width % 2 !== 0 || width < 2 * 21) return null;
      this.left = first;
      this.size = width / 2;
    }
    this.rows.push(l);
    if (this.rows.length < this.size) return undefined;
    const grid = this.rows.map((r) => {
      const row: boolean[] = [];
      for (let x = 0; x < this.size; x++) row.push(r[this.left + 2 * x] === DARK);
      return row;
    });
    this.reset();
    return grid;
  }

  reset(): void {
    this.rows = [];
    this.left = -1;
    this.size = 0;
  }
}
