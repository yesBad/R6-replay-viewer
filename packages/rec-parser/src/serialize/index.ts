/**
 * RoundData disk cache encoding. OWNER: unit 05.
 * SCAFFOLD: node:v8 structured serialization (keeps typed arrays) + a small magic/version header.
 * Unit 05 may replace the format (keep the signatures).
 */
import * as v8 from 'node:v8';
import type { RoundData } from '@r6/shared';

const MAGIC = Uint8Array.from([0x52, 0x36, 0x52, 0x44]); // "R6RD"
export const ROUND_CACHE_VERSION = 1;

export function encodeRound(round: RoundData): Uint8Array {
  const body = v8.serialize(round);
  const out = new Uint8Array(8 + body.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(4, ROUND_CACHE_VERSION, true);
  out.set(body, 8);
  return out;
}

export function decodeRound(bytes: Uint8Array): RoundData {
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC[i]) throw new Error('not a round cache file');
  const ver = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  if (ver !== ROUND_CACHE_VERSION) throw new Error(`round cache version ${ver} != ${ROUND_CACHE_VERSION}`);
  return v8.deserialize(bytes.subarray(8)) as RoundData;
}
