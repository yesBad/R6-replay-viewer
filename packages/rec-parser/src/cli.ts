/**
 * rec-parser CLI (run with bun: `bun run --cwd packages/rec-parser cli <cmd> …`).
 *   dump <file.rec> [--decoder <name>] [--channels] [--props <n>] [--json]
 *   plot-tracks <file.rec> [out.png] [--size 1024]
 *   match <folder>                (unit 05)
 *   export <file.rec> [out.json]  (unit 05)
 *   calibrate-eye <folder…>       (unit 03)
 *   versions <dir> [--parse] [--json]  (unit 78: version / season / build / profile / support / failures per match)
 *   weapon-parts <dir…> [--out parts.json] [--code <build>]  (unit 129: every loadout weapon's part uids)
 * Never prints player names unless --names is given.
 */
import fs from 'node:fs';
import { PNG } from 'pngjs';
import { calibrateEyeCli } from './channels/entities/cli';
import { exportCli, matchCli } from './cli/index';
import { versionsCli } from './cli/versions';
import { weaponPartsCli } from './cli/weaponParts';
import type { DecodeContext, DecoderName } from './contracts';
import { channelName } from './core/container';
import { PacketStream } from './core/PacketStream';
import { identityFromKV, profileFor } from './core/profiles';
import { describeToken, tokenizeRecord } from './core/propertyTree';
import { likelyPawns, readRawTransforms } from './core/rawTransforms';
import { headerFromKV } from './core/summary';
import { UnsupportedReplayError } from './core/version';
import { zstdBackend } from './core/zstd';
import {
  decodeDestruction,
  decodeDevices,
  decodeHealth,
  decodeLoadouts,
  decodeMatchEvents,
  decodeMisc,
  decodePawns,
  decodePossession,
  decodeWeapons,
} from './index';

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}
function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

/** JSON-friendly summary: typed arrays → "Float32Array(n)", long arrays truncated. */
export function brief(v: unknown, depth = 0): unknown {
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${(v as unknown as ArrayLike<number>).length})`;
  if (Array.isArray(v)) {
    const head = v.slice(0, depth > 1 ? 3 : 12).map((x) => brief(x, depth + 1));
    return v.length > head.length ? [...head, `… ${v.length} total`] : head;
  }
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = brief(x, depth + 1);
    return o;
  }
  return v;
}

function makeCtx(ps: PacketStream, names: boolean): DecodeContext {
  const { header, players } = headerFromKV(ps.header);
  if (!names) for (const p of players) p.name = `P${p.index}`;
  return {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
    profile: profileFor(identityFromKV(ps.header, ps.container.containerVersion)),
  };
}

const DECODERS: Record<DecoderName, (ps: PacketStream, ctx: DecodeContext) => unknown> = {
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

async function dump(args: string[]): Promise<number> {
  const names = flag(args, '--names');
  const channels = flag(args, '--channels');
  const json = flag(args, '--json');
  const decoder = opt(args, '--decoder') as DecoderName | undefined;
  const props = opt(args, '--props');
  const file = args[0];
  if (!file) {
    console.error('usage: dump <file.rec> [--decoder <name>] [--channels] [--props <n>] [--json] [--names]');
    return 2;
  }
  const t0 = performance.now();
  const ps = await PacketStream.open(file);
  const ctx = makeCtx(ps, names);
  console.error(`opened in ${Math.round(performance.now() - t0)} ms (zstd: ${zstdBackend()})`);
  if (!decoder && !props) {
    const h = ctx.header;
    console.log(
      JSON.stringify(
        {
          version: h.version,
          worldId: h.worldId,
          roundNumber: h.roundNumber,
          scores: [h.startingScores, h.finalScores],
          players: ctx.players.map((p) => ({
            i: p.index,
            team: p.teamIndex,
            op: p.operator.name,
            rec: p.isRecordingPlayer,
          })),
          duration: ps.duration,
          frames: ps.container.frameTimes.length,
        },
        null,
        2,
      ),
    );
  }
  if (channels || (!decoder && !props)) {
    for (const id of ps.typeIds()) {
      const pk = ps.byType(id);
      const bytes = pk.reduce((s, p) => s + p.data.length, 0);
      console.log(
        `${channelName(id)}  records ${String(pk.length).padStart(6)}  bytes ${String(bytes).padStart(10)}  static ${ps.static(id)?.length ?? 0}`,
      );
    }
  }
  if (props) {
    const n = Number(props) || 50;
    let printed = 0;
    for (const p of ps.byType(0x0bdd8fa9)) {
      const r = tokenizeRecord(p.data);
      for (const t of r.tokens) {
        console.log(`${p.t.toFixed(3)}  ${describeToken(p.data, t)}`);
        if (++printed >= n) return 0;
      }
    }
  }
  if (decoder) {
    const fn = DECODERS[decoder];
    if (!fn) {
      console.error(`unknown decoder ${decoder}; one of ${Object.keys(DECODERS).join(', ')}`);
      return 2;
    }
    if (decoder !== 'possession') Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
    if (decoder === 'destruction')
      for (const tr of decodePawns(ps, ctx).tracks)
        for (const s of tr.presence) if (s.pawnEntityId) ctx.pawnToPlayer[s.pawnEntityId] ??= tr.playerIndex;
    const t1 = performance.now();
    const res = fn(ps, ctx);
    const ms = Math.round(performance.now() - t1);
    console.log(
      JSON.stringify(
        json ? res : brief(res),
        (_k, v) => (ArrayBuffer.isView(v) ? Array.from(v as never) : v),
        2,
      ),
    );
    console.error(`${decoder}: ${ms} ms; warnings: ${JSON.stringify(ctx.warnings)}`);
  }
  return 0;
}

const PALETTE = [
  [36, 153, 255],
  [80, 190, 255],
  [20, 110, 220],
  [120, 210, 255],
  [60, 130, 200],
  [245, 130, 35],
  [255, 180, 80],
  [220, 90, 20],
  [255, 210, 120],
  [200, 120, 60],
];

async function plotTracks(args: string[]): Promise<number> {
  const size = Number(opt(args, '--size') ?? 1024);
  const [file, out = 'tracks.png'] = args;
  if (!file) {
    console.error('usage: plot-tracks <file.rec> [out.png] [--size 1024]');
    return 2;
  }
  const ps = await PacketStream.open(file);
  const pawns = likelyPawns(ps);
  const raw = readRawTransforms(ps, (id) => pawns.includes(id));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const r of raw.values())
    for (let i = 0; i < r.t.length; i++) {
      minX = Math.min(minX, r.pos[i * 3]);
      maxX = Math.max(maxX, r.pos[i * 3]);
      minY = Math.min(minY, r.pos[i * 3 + 1]);
      maxY = Math.max(maxY, r.pos[i * 3 + 1]);
    }
  const span = Math.max(maxX - minX, maxY - minY, 1) * 1.05;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const png = new PNG({ width: size, height: size });
  png.data.fill(16);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  pawns.forEach((id, k) => {
    const r = raw.get(id);
    if (!r) return;
    const c = PALETTE[k % PALETTE.length];
    for (let i = 0; i < r.t.length; i++) {
      const px = Math.floor(((r.pos[i * 3] - cx) / span + 0.5) * (size - 1));
      const py = Math.floor((0.5 - (r.pos[i * 3 + 1] - cy) / span) * (size - 1));
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const x = px + dx;
          const y = py + dy;
          if (x < 0 || y < 0 || x >= size || y >= size) continue;
          const o = (y * size + x) * 4;
          png.data[o] = c[0];
          png.data[o + 1] = c[1];
          png.data[o + 2] = c[2];
        }
    }
  });
  fs.writeFileSync(out, PNG.sync.write(png));
  console.log(
    `wrote ${out}: ${pawns.length} pawns, x ${minX.toFixed(1)}..${maxX.toFixed(1)}, y ${minY.toFixed(1)}..${maxY.toFixed(1)} (+Y up)`,
  );
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  switch (cmd) {
    case 'dump':
      return dump(args);
    case 'plot-tracks':
      return plotTracks(args);
    case 'match':
      return matchCli(args);
    case 'export':
      return exportCli(args);
    case 'calibrate-eye':
      return calibrateEyeCli(args);
    case 'versions':
      return versionsCli(args);
    case 'weapon-parts':
      return weaponPartsCli(args);
    default:
      console.error(
        'commands: dump | plot-tracks | match | export | calibrate-eye | versions | weapon-parts',
      );
      return 2;
  }
}

if (import.meta.main ?? true) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      // a replay this parser cannot read is a clear message, not a crash
      if (e instanceof UnsupportedReplayError)
        console.error(
          `unsupported replay: ${e.message}${e.season ? ` [season ${e.season}${e.version ? `, ${e.version}` : ''}]` : ''}`,
        );
      else console.error(e);
      process.exit(1);
    },
  );
}
