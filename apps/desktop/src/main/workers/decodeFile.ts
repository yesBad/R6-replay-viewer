/**
 * A round cache file (`.r6rd`, unit 05's `encodeRound` format) read and decoded in a worker (unit 97), so the
 * main thread never decodes. The typed arrays `decodeRound` makes each own a fresh buffer (sliced from the file
 * bytes), so they go to main by transfer, not by copy.
 */
import fsp from 'node:fs/promises';
import { decodeRound } from '@r6/rec-parser';
import type { RoundData } from '@r6/shared';
import { Transfer, transferables } from './serve';

export async function decodeRoundFile(file: string): Promise<Transfer<RoundData>> {
  const b = await fsp.readFile(file);
  const round = decodeRound(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  return new Transfer(round, transferables(round));
}
