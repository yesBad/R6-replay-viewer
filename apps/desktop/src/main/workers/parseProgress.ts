/**
 * `parseRound` with progress (unit 32). The rec-parser has no progress callback, so the parse worker runs
 * the same public steps `parseRound` runs — read → container (frame-stream decompression) → decoders in
 * DECODER_ORDER → assembly (`parseRoundFromStream`) — and reports between them. Decoders are wrapped, not
 * reimplemented: every decoder in DECODER_ORDER (including ones added later) runs from DEFAULT_DECODERS
 * through `runDecoders`, with its isolation and context hand-offs unchanged. A container that cannot be
 * read falls back to `parseRound` itself (header-only rounds / readable errors), so the result is always
 * what `parseRound` returns (checked against it on real rounds in parseProgress.test.ts).
 */
import fsp from 'node:fs/promises';
import {
  DECODER_ORDER,
  DEFAULT_DECODERS,
  type DecodeContext,
  type DecoderName,
  type DecoderTable,
  PacketStream,
  parseRound,
  parseRoundFromStream,
  readContainer,
  zstdBackend,
} from '@r6/rec-parser';
import type { RoundData } from '@r6/shared';

export interface ParseStep {
  phase: 'read' | 'container' | 'decode' | 'assemble';
  /** Decoder name during `decode`. */
  step?: string;
  /** Fraction of the whole parse (0..1, monotonic). */
  progress: number;
  bytes?: number;
}

/**
 * Relative cost of each step, measured on the Outback corpus round (5.7 MB .rec, 43 MB frames; bun,
 * node:zlib zstd): read ≈ 5 ms, container 52 ms, decoders possession 4.9 · pawns 108.9 · matchEvents 17.2 ·
 * weapons 7.2 · devices 43.7 · health 0.8 · loadouts 0.7 · misc 1.0 ms, assembly 6.6 ms. Decoders that are
 * not listed (added after this table) count as DEFAULT_DECODER_COST.
 */
export const PARSE_COST: Readonly<Record<string, number>> = {
  read: 5,
  container: 52,
  assemble: 7,
  possession: 5,
  pawns: 109,
  matchEvents: 17,
  weapons: 7,
  devices: 44,
  health: 1,
  loadouts: 1,
  misc: 1,
};
export const DEFAULT_DECODER_COST = 5;

const costOf = (k: string) => PARSE_COST[k] ?? DEFAULT_DECODER_COST;

/** Progress fraction at the start of each step (`end` = 1). */
export function parsePlan(order: readonly string[] = DECODER_ORDER): Record<string, number> {
  const steps = ['read', 'container', ...order, 'assemble'];
  const total = steps.reduce((s, k) => s + costOf(k), 0);
  const at: Record<string, number> = {};
  let acc = 0;
  for (const k of steps) {
    at[k] = acc / total;
    acc += costOf(k);
  }
  return at;
}

const round1 = (ms: number) => Math.round(ms * 10) / 10;

/** Parse one `.rec` like `parseRound(file)`, reporting `ParseStep`s between the steps. */
export async function parseRoundWithProgress(
  file: string,
  report: (s: ParseStep) => void = () => undefined,
): Promise<RoundData> {
  const plan = parsePlan();
  const t0 = performance.now();
  report({ phase: 'read', progress: 0 });
  const b = await fsp.readFile(file);
  const bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  report({ phase: 'container', progress: plan.container, bytes: bytes.length });
  let ps: PacketStream;
  try {
    ps = new PacketStream(readContainer(bytes));
  } catch {
    // unreadable frame stream (header-only round) or unreadable header: parseRound's own handling
    return parseRound(file);
  }
  const containerReport = {
    ok: true,
    ms: round1(performance.now() - t0),
    note: `${(bytes.length / 1048576).toFixed(1)} MB, ${(ps.frames.data.length / 1048576).toFixed(1)} MB frames (${zstdBackend()})`,
  };
  const table: Partial<DecoderTable> = {};
  for (const name of DECODER_ORDER) {
    const fn = DEFAULT_DECODERS[name] as (ps: PacketStream, ctx: DecodeContext) => unknown;
    (table as Record<DecoderName, (ps: PacketStream, ctx: DecodeContext) => unknown>)[name] = (p, ctx) => {
      report({ phase: 'decode', step: name, progress: plan[name] });
      return fn(p, ctx);
    };
  }
  // the assembly runs right after the last decoder inside parseRoundFromStream: report it from there
  const last = DECODER_ORDER[DECODER_ORDER.length - 1];
  const lastFn = table[last] as (ps: PacketStream, ctx: DecodeContext) => unknown;
  (table as Record<DecoderName, (ps: PacketStream, ctx: DecodeContext) => unknown>)[last] = (p, ctx) => {
    try {
      return lastFn(p, ctx);
    } finally {
      report({ phase: 'assemble', progress: plan.assemble });
    }
  };
  return parseRoundFromStream(ps, { file, containerReport }, table);
}
