/**
 * Decoder runner for round assembly. OWNER: unit 05.
 * Runs the channel decoders in dependency order (contracts.ts) against one DecodeContext. Each decoder is
 * isolated: a throw or a malformed result is caught, reported in `reports[name]` and replaced by an empty
 * result; the shared entity maps in the context are rolled back to their state before the decoder ran.
 */
import type { DecoderReport } from '@r6/shared';
import { decodeDestruction } from '../channels/destruction';
import { decodeDevices } from '../channels/devices';
import { decodePawns } from '../channels/entities';
import { decodeHealth } from '../channels/health';
import { decodeLoadouts } from '../channels/loadout';
import { decodeMisc } from '../channels/misc';
import { decodePossession } from '../channels/possession';
import { decodeMatchEvents } from '../channels/properties';
import { decodeWeapons } from '../channels/weapons';
import type {
  DecodeContext,
  DecoderName,
  DestructionResult,
  DevicesResult,
  HealthResult,
  LoadoutsResult,
  MatchEventsResult,
  MiscResult,
  ParseOptions,
  PawnsResult,
  PossessionResult,
  WeaponsResult,
} from '../contracts';
import type { PacketStream } from '../core/PacketStream';

export interface DecoderResults {
  possession: PossessionResult;
  pawns: PawnsResult;
  matchEvents: MatchEventsResult;
  weapons: WeaponsResult;
  devices: DevicesResult;
  health: HealthResult;
  loadouts: LoadoutsResult;
  misc: MiscResult;
  destruction: DestructionResult;
}

export type DecoderTable = {
  [K in DecoderName]: (ps: PacketStream, ctx: DecodeContext) => DecoderResults[K];
};

/** Dependency order: possession → pawns → matchEvents → weapons → devices / health / loadouts / misc → destruction. */
export const DECODER_ORDER: readonly DecoderName[] = [
  'possession',
  'pawns',
  'matchEvents',
  'weapons',
  'devices',
  'health',
  'loadouts',
  'misc',
  'destruction',
];

export const DEFAULT_DECODERS: DecoderTable = {
  possession: decodePossession,
  pawns: decodePawns,
  matchEvents: decodeMatchEvents,
  weapons: decodeWeapons,
  devices: decodeDevices,
  health: decodeHealth,
  loadouts: decodeLoadouts,
  misc: decodeMisc,
  destruction: decodeDestruction,
};

export function emptyResults(): DecoderResults {
  return {
    possession: { pawnToPlayer: {}, viewing: {}, lookAngles: {}, presence: {} },
    pawns: { tracks: [] },
    matchEvents: { events: [] },
    weapons: { weapons: [], events: [] },
    devices: { devices: [], events: [] },
    health: { health: [], events: [] },
    loadouts: { loadouts: [] },
    misc: { misc: [] },
    destruction: { events: [] },
  };
}

/** Required array / record fields of each result (missing ones are filled, wrong types are an error). */
const SHAPE: { [K in DecoderName]: { arrays: string[]; records: string[] } } = {
  possession: { arrays: [], records: ['pawnToPlayer', 'viewing', 'lookAngles', 'presence'] },
  pawns: { arrays: ['tracks'], records: [] },
  matchEvents: { arrays: ['events'], records: [] },
  weapons: { arrays: ['weapons', 'events'], records: [] },
  devices: { arrays: ['devices', 'events'], records: [] },
  health: { arrays: ['health', 'events'], records: [] },
  loadouts: { arrays: ['loadouts'], records: [] },
  misc: { arrays: ['misc'], records: [] },
  destruction: { arrays: ['events'], records: [] },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Validate a decoder result; fills missing containers (with a warning), throws on a wrong shape. */
export function normalizeResult<K extends DecoderName>(name: K, r: unknown, warn: (m: string) => void) {
  if (!isRecord(r))
    throw new TypeError(`invalid result: expected an object, got ${r === null ? 'null' : typeof r}`);
  const shape = SHAPE[name];
  for (const f of shape.arrays) {
    if (r[f] === undefined) {
      warn(`${name}: result has no ${f}[]`);
      r[f] = [];
    } else if (!Array.isArray(r[f])) throw new TypeError(`invalid result: ${f} is not an array`);
  }
  for (const f of shape.records) {
    if (r[f] === undefined) {
      warn(`${name}: result has no ${f}`);
      r[f] = {};
    } else if (!isRecord(r[f])) throw new TypeError(`invalid result: ${f} is not an object`);
  }
  return r as unknown as DecoderResults[K];
}

function describe(name: DecoderName, r: DecoderResults[DecoderName]): string {
  const parts: string[] = [];
  const add = (label: string, v: unknown) => {
    if (Array.isArray(v)) parts.push(`${label} ${v.length}`);
    else if (isRecord(v)) parts.push(`${label} ${Object.keys(v).length}`);
  };
  const o = r as unknown as Record<string, unknown>;
  if (name === 'possession') add('pawns', o.pawnToPlayer);
  else for (const f of SHAPE[name].arrays) add(f, o[f]);
  if (name === 'destruction' && Array.isArray(o.events)) {
    const n = (k: string, a?: string) =>
      (o.events as { kind?: string; action?: string }[]).filter((e) => e.kind === k && (!a || e.action === a))
        .length;
    parts.push(
      `holes ${n('destruction', 'hole')}`,
      `breaks ${n('destruction', 'break')}`,
      `melee ${n('melee')}`,
    );
  }
  if (name === 'matchEvents') {
    if (o.clock) parts.push('clock');
    if (o.phases) parts.push('phases');
    if (o.scoreboard) parts.push('scoreboard');
  }
  return parts.join(', ');
}

function errorNote(e: unknown): string {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  const frame = e instanceof Error ? e.stack?.split('\n')[1]?.trim() : undefined;
  return frame ? `${msg} (${frame})` : msg;
}

export interface RunDecodersResult {
  results: DecoderResults;
  reports: Record<string, DecoderReport>;
}

/**
 * Run the decoders in DECODER_ORDER. Between steps the context is extended:
 *  - possession.pawnToPlayer → ctx.pawnToPlayer
 *  - pawns presence spans     → ctx.pawnToPlayer (pawn entity ids not known yet)
 *  - matchEvents.playerEntityToPlayer → ctx.playerEntityToPlayer
 */
export function runDecoders(
  ps: PacketStream,
  ctx: DecodeContext,
  opts: ParseOptions = {},
  table: Partial<DecoderTable> = DEFAULT_DECODERS,
): RunDecodersResult {
  const results = emptyResults();
  const reports: Record<string, DecoderReport> = {};
  const nPlayers = ctx.players.length;
  const validIndex = (i: unknown): i is number =>
    Number.isInteger(i) && (i as number) >= 0 && (i as number) < nPlayers;
  const warn = (m: string) => ctx.warnings.push(m);

  for (const name of DECODER_ORDER) {
    const fn = (table[name] ?? DEFAULT_DECODERS[name]) as (ps: PacketStream, ctx: DecodeContext) => unknown;
    if (opts.decoders?.[name] === false) {
      reports[name] = { ok: true, ms: 0, note: 'disabled' };
      continue;
    }
    const saved = { pawn: { ...ctx.pawnToPlayer }, ent: { ...ctx.playerEntityToPlayer } };
    const t0 = performance.now();
    try {
      const r = normalizeResult(name, fn(ps, ctx), warn);
      (results as unknown as Record<string, unknown>)[name] = r;
      reports[name] = { ok: true, ms: round1(performance.now() - t0), note: describe(name, r) || undefined };
    } catch (e) {
      ctx.pawnToPlayer = saved.pawn;
      ctx.playerEntityToPlayer = saved.ent;
      const note = errorNote(e);
      reports[name] = { ok: false, ms: round1(performance.now() - t0), note };
      warn(`${name}: failed: ${note}`);
      continue;
    }

    if (name === 'possession') {
      for (const [id, i] of Object.entries(results.possession.pawnToPlayer))
        if (validIndex(i) && ctx.pawnToPlayer[id] === undefined) ctx.pawnToPlayer[id] = i;
    } else if (name === 'pawns') {
      for (const tr of results.pawns.tracks) {
        if (!tr || !validIndex(tr.playerIndex) || !Array.isArray(tr.presence)) continue;
        for (const s of tr.presence)
          if (s?.pawnEntityId && ctx.pawnToPlayer[s.pawnEntityId] === undefined)
            ctx.pawnToPlayer[s.pawnEntityId] = tr.playerIndex;
      }
    } else if (name === 'matchEvents') {
      const m = results.matchEvents.playerEntityToPlayer;
      if (isRecord(m))
        for (const [id, i] of Object.entries(m))
          if (validIndex(i) && ctx.playerEntityToPlayer[id] === undefined) ctx.playerEntityToPlayer[id] = i;
    }
  }
  return { results, reports };
}

export function round1(ms: number): number {
  return Math.round(ms * 10) / 10;
}
