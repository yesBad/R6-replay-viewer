/**
 * Test helpers for unit 72 (not used by production code): synthetic QR grids drawn the way DepotDownloader 3.4.0
 * draws them, and a scripted fake "tool" process (a Node player) so `runDepot` runs a real child process.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** A QR-shaped grid: the three finder patterns (so the top row spans the code) and seeded noise elsewhere. */
export function syntheticQr(size: number, seed: number): boolean[][] {
  let s = seed >>> 0 || 1;
  const rnd = (): boolean => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) % 2 === 0;
  };
  const finder = (r: number, c: number): boolean | undefined => {
    for (const [r0, c0] of [
      [0, 0],
      [0, size - 7],
      [size - 7, 0],
    ] as const) {
      const y = r - r0;
      const x = c - c0;
      if (y >= -1 && y <= 7 && x >= -1 && x <= 7) {
        if (y < 0 || y > 6 || x < 0 || x > 6) return false; // separator
        const ring = Math.min(y, x, 6 - y, 6 - x);
        return ring !== 1;
      }
    }
    return undefined;
  };
  return Array.from({ length: size }, (_, r) =>
    Array.from({ length: size }, (_, c) => finder(r, c) ?? rnd()),
  );
}

/** Bytes of a QR block as DepotDownloader prints it: CP437 0xDB, two chars per module, 4-module quiet zone. */
export function qrBlockBytes(grid: boolean[][], eol = '\r\n'): Buffer {
  const n = grid.length;
  const width = (n + 8) * 2;
  const blank = Buffer.concat([Buffer.alloc(width, 0x20), Buffer.from(eol)]);
  const parts: Buffer[] = [];
  for (let i = 0; i < 4; i++) parts.push(blank);
  for (const row of grid) {
    const b = Buffer.alloc(width, 0x20);
    row.forEach((dark, x) => {
      if (dark) b.fill(0xdb, 8 + 2 * x, 10 + 2 * x);
    });
    parts.push(b, Buffer.from(eol));
  }
  for (let i = 0; i < 4; i++) parts.push(blank);
  return Buffer.concat(parts);
}

export type FakeStep =
  | { out: Buffer | string; stream?: 'stdout' | 'stderr' }
  | { sleep: number }
  | { exit: number }
  | { hang: true }
  /** Print `stdin closed` when stdin reaches EOF (a pipe the parent ended, or the null device). */
  | { stdinProbe: true };

const PLAYER = `
const fs = require('fs');
const steps = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
let i = 0;
function next() {
  if (i >= steps.length) return;
  const s = steps[i++];
  if (s.out !== undefined) {
    (s.stream === 'stderr' ? process.stderr : process.stdout).write(Buffer.from(s.out, 'base64'), next);
  } else if (s.sleep !== undefined) setTimeout(next, s.sleep);
  else if (s.exit !== undefined) process.exit(s.exit);
  else if (s.hang) setInterval(() => {}, 1e6);
  else if (s.stdinProbe) {
    process.stdin.on('end', () => process.stdout.write('stdin closed\\r\\n'));
    process.stdin.on('error', () => {});
    process.stdin.resume();
    next();
  }
}
next();
`;

/** Write a fake tool for `steps`; run it as `runDepot(process.execPath, [...fake.args, ...toolArgs])`. */
export function fakeTool(steps: FakeStep[]): { args: string[]; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-72-fake-'));
  const player = path.join(dir, 'player.cjs');
  const script = path.join(dir, 'steps.json');
  fs.writeFileSync(player, PLAYER);
  fs.writeFileSync(
    script,
    JSON.stringify(
      steps.map((s) =>
        'out' in s ? { out: Buffer.from(s.out as string | Buffer).toString('base64'), stream: s.stream } : s,
      ),
    ),
  );
  return { args: [player, script], dir };
}
