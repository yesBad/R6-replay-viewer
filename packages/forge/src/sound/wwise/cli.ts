/**
 * `cli wwise …` (unit 16). Writes only to `--out` or `%TEMP%/r6-e2e/16`.
 *
 *   wwise --sweep                    strict-parse every HIRC object of every bank; per-type counts
 *   wwise <bank> [--events]          dump a bank (id, 0x-hex or name like BNK_S_W_Assault_AK12);
 *                                    --events resolves every event to voices; --export-pcm also writes
 *                                    their in-memory PCM media to <out>/media/<id>.wav (e2e decode)
 *         [--event <id|name>]        resolve one event of that bank (tree + voices)
 *   wwise --resolve <id|name>        resolve an event across all banks
 *   wwise --fetch-names              download the wwnames list to <out>/sound/wwnames.txt (the app's
 *                                    `<cacheDir>/sound/wwnames.txt` layout; never the repo)
 * Options: --names <file> (wwnames text; default R6_WWNAMES or <out>/sound/wwnames.txt), --scan (skip
 *          the media index and scan forges for banks), --limit <n> (events printed, default 40).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaIndex, WwiseBank, WwiseVoice } from '../../contracts';
import { hex } from '../../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../../core/cliUtil';
import type { Forge } from '../../core/forge';
import { buildMediaIndex } from '../media';
import { checkBank, LANGUAGE_SFX, type ParsedBank, parseBankOrThrow } from './bank';
import { type BankRef, loadBanks, scanBankRefs } from './banks';
import { hircTypeName, PARSED_TYPES, PLUGIN } from './hirc';
import { bankNames, loadNames, nameOf, WWNAMES_ATTRIBUTION, WWNAMES_URL, wwiseId } from './names';
import { ensureWwnames, wwnamesPath } from './namesCache';
import { banksWithObject, type ResolvedNode, resolveEventTree } from './resolve';
import './types';

const hex8 = (v: number) => hex(v >>> 0, 8);

function parseIdArg(s: string): number {
  if (/^0x[0-9a-f]+$/i.test(s)) return Number(s) >>> 0;
  if (/^\d+$/.test(s)) return Number(s) >>> 0;
  return wwiseId(s);
}

/** Options shared by the subcommands (all taken from `args` before the positional bank argument). */
interface Opts {
  scan: boolean;
  namesFile?: string;
  events: boolean;
  event?: string;
  limit: number;
  /** e2e evidence: write the in-memory PCM media of resolved voices to `<out>/media/<id>.wav`. */
  exportPcm: boolean;
}

/** Forge class of an in-memory media resource (payload: u32 class, u32 mediaId, u32 0, u32 len, RIFF…). */
const MEDIA_CLASS = 0x427411a3;

/**
 * e2e helper (not the app path — the app reads media through unit 14's index): scan the soundbank forges
 * for the wanted in-memory media and write each RIFF blob to `<dir>/<mediaId>.wav`.
 */
function exportInMemoryMedia(forge: Forge, ids: Set<number>, dir: string): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const idx = forge.index;
  const best = new Map<number, { mtimeMs: number; blob: Uint8Array }>();
  for (let fi = 0; fi < idx.forges.length && ids.size; fi++) {
    const f = idx.forges[fi];
    if (!/soundbank/i.test(f.name)) continue;
    const assets = new Set<number>();
    for (const e of idx.entriesOfForge(fi)) assets.add(idx.d.entryAsset[e]);
    for (const a of assets)
      for (const s of forge.reader.readAsset(a).subs) {
        if (s.kind !== MEDIA_CLASS || s.payload.length < 24) continue;
        const dv = new DataView(s.payload.buffer, s.payload.byteOffset, s.payload.byteLength);
        const id = dv.getUint32(4, true);
        if (!ids.has(id)) continue;
        const blob = s.payload.subarray(16, 16 + dv.getUint32(12, true));
        if (String.fromCharCode(...blob.subarray(0, 4)) !== 'RIFF') continue;
        const prev = best.get(id);
        if (!prev || prev.mtimeMs < f.mtimeMs) best.set(id, { mtimeMs: f.mtimeMs, blob });
      }
  }
  const files: string[] = [];
  for (const [id, { blob }] of best) {
    const file = path.join(dir, `${id}.wav`);
    fs.writeFileSync(file, blob);
    files.push(file);
  }
  return files;
}

type BankSource = 'media-index' | 'scan';

interface Refs {
  refs: { uid: bigint; id: number; language?: number; forge?: string }[];
  source: BankSource;
}

/** Unit 14's media index (its bank list), unless `--scan` or it lists no banks. */
async function mediaIndex(forge: Forge, scan: boolean): Promise<MediaIndex | undefined> {
  if (scan) return undefined;
  try {
    const media = await buildMediaIndex(forge);
    return media.banks.length ? media : undefined;
  } catch (e) {
    console.warn(`media index unavailable (${e instanceof Error ? e.message : String(e)}); scanning forges`);
    return undefined;
  }
}

async function loadAll(
  forge: Forge,
  scan: boolean,
): Promise<{ banks: Map<number, ParsedBank>; source: BankSource }> {
  const media = await mediaIndex(forge, scan);
  return { banks: loadBanks(forge, { media }), source: media ? 'media-index' : 'scan' };
}

async function bankRefs(forge: Forge, scan: boolean): Promise<Refs> {
  const media = await mediaIndex(forge, scan);
  if (media)
    return {
      refs: media.banks.map((b) => ({ uid: BigInt(b.uid), id: b.id, forge: b.forge })),
      source: 'media-index',
    };
  return { refs: scanBankRefs(forge).map((r: BankRef) => ({ ...r })), source: 'scan' };
}

/** wwnames: --names, R6_WWNAMES, or the cache layout under the output dir (`<out>/sound/wwnames.txt`). */
function readNames(file: string | undefined, outDir: string): { names: Map<number, string>; from?: string } {
  const f = file ?? process.env.R6_WWNAMES ?? wwnamesPath(outDir);
  if (fs.existsSync(f)) return { names: loadNames(fs.readFileSync(f, 'utf8')), from: f };
  return { names: new Map() };
}

/**
 * Add bank-embedded names without parsing every bank: STID tables of all banks (no object parsing) plus
 * the gunfire wav names of the banks in `focus` only.
 */
function addEmbeddedNames(names: Map<number, string>, all: Map<number, ParsedBank>, focus: ParsedBank[]) {
  const add = (id: number, n: string) => {
    if (!names.has(id)) names.set(id, n);
  };
  for (const b of all.values()) if (b.bankNames) for (const [id, n] of b.bankNames) add(id, n);
  for (const [id, n] of bankNames(focus)) add(id, n);
}

function codecOf(v: WwiseVoice): string {
  if (v.source === 'plugin')
    return v.pluginId === PLUGIN.UbiGunfire ? 'PLUG' : `plugin ${hex8(v.pluginId ?? 0)}`;
  if (v.pluginId === PLUGIN.Vorbis) return 'vorbis';
  if (v.pluginId === PLUGIN.Pcm) return 'pcm';
  return `codec ${hex8(v.pluginId ?? 0)}`;
}

function voiceLine(v: WwiseVoice): string {
  const bits = [
    `media ${v.mediaId}`,
    codecOf(v),
    v.source,
    v.cacheId ? `cache ${hex8(v.cacheId)}` : '',
    `gain ${v.gainDb.toFixed(1)} dB`,
    v.pitchCents ? `pitch ${v.pitchCents.toFixed(0)}c` : '',
    v.delayMs ? `delay ${v.delayMs.toFixed(0)} ms` : '',
    v.loop ? `loop ${v.loopCount === 0 ? 'inf' : v.loopCount}` : '',
    v.lpf ? `lpf ${v.lpf.toFixed(0)}` : '',
    v.attenuation ? `att ${v.attenuation.maxDistance.toFixed(0)} m` : '',
    v.pluginName ? `"${v.pluginName}"` : '',
  ];
  return bits.filter(Boolean).join(' · ');
}

function treeLine(n: ResolvedNode, names: Map<number, string>, depth = 0, maxDepth = 5): string {
  const label = n.kind === 'sound' ? 'Sound' : `${n.kind}`;
  const head = `${label} ${nameOf(names, n.id)}`;
  if (n.voices) return `${head}{${n.voices.map(codecOf).join(',')}}`;
  if (depth >= maxDepth) return `${head}[…${n.children.length}]`;
  const kids = n.children.slice(0, 6).map((c) => treeLine(c, names, depth + 1, maxDepth));
  if (n.children.length > 6) kids.push(`+${n.children.length - 6}`);
  return `${head}(${n.children.length})[${kids.join(', ')}]`;
}

async function sweep(forge: Forge, ctx: CliContext, scan: boolean): Promise<number> {
  const t0 = performance.now();
  const { refs, source } = await bankRefs(forge, scan);
  const byType: Record<number, { total: number; parsed: number; skipped: number; mismatched: number }> = {};
  const chunkSets = new Map<string, number>();
  const failures: { bank: number; type: string; id: number; message: string }[] = [];
  let banks = 0;
  let objects = 0;
  let bad = 0;
  let unreadable = 0;
  let malformed = 0;
  const seen = new Set<string>();
  const eventBanks = new Map<number, number>();
  for (const ref of refs) {
    let bank: ParsedBank | undefined;
    try {
      const r = forge.read(ref.uid);
      bank = r ? parseBankOrThrow(r.payload) : undefined;
    } catch (e) {
      malformed++;
      if (failures.length < 50)
        failures.push({ bank: ref.id, type: 'container', id: ref.id, message: String(e) });
      continue;
    }
    if (!bank) {
      unreadable++;
      continue;
    }
    const key = `${bank.id}:${bank.language}`;
    if (seen.has(key)) continue;
    seen.add(key);
    banks++;
    for (const e of new Set(bank.events)) eventBanks.set(e, (eventBanks.get(e) ?? 0) + 1);
    const cs = bank.chunks.map((c) => c.tag).join(',');
    chunkSets.set(cs, (chunkSets.get(cs) ?? 0) + 1);
    const c = checkBank(bank, 5);
    objects += c.objects;
    for (const [t, v] of Object.entries(c.byType)) {
      const x = byType[+t] ?? { total: 0, parsed: 0, skipped: 0, mismatched: 0 };
      byType[+t] = x;
      x.total += v.total;
      x.parsed += v.parsed;
      x.skipped += v.skipped;
      x.mismatched += v.mismatched;
      bad += v.mismatched;
    }
    for (const m of c.mismatches)
      if (failures.length < 50)
        failures.push({ bank: bank.id, type: hircTypeName(m.type), id: m.id, message: m.message });
  }
  const ms = Math.round(performance.now() - t0);
  console.log(
    `banks: ${banks} unique (id, language) from ${refs.length} refs via ${source}; unreadable ${unreadable}; malformed container ${malformed}`,
  );
  console.log(`chunk sets: ${[...chunkSets].map(([k, n]) => `${k} ×${n}`).join(' · ')}`);
  console.log(
    `${'type'.padEnd(16)}${'total'.padStart(9)}${'parsed'.padStart(9)}${'skipped'.padStart(9)}${'mismatch'.padStart(10)}`,
  );
  for (const [t, v] of Object.entries(byType).sort((a, b) => +a[0] - +b[0]))
    console.log(
      `${`${hex8(+t).slice(-2)} ${hircTypeName(+t)}`.padEnd(16)}${String(v.total).padStart(9)}${String(v.parsed).padStart(9)}${String(v.skipped).padStart(9)}${String(v.mismatched).padStart(10)}`,
    );
  const skipped = Object.values(byType).reduce((s, v) => s + v.skipped, 0);
  const sharedEvents = [...eventBanks.values()].filter((n) => n > 1).length;
  console.log(
    `objects ${objects}; strict size mismatches ${bad}; skipped by size (no parser) ${skipped}; ${ms} ms`,
  );
  console.log(`event ids: ${eventBanks.size} unique; ${sharedEvents} occur in more than one bank`);
  for (const f of failures.slice(0, 10)) console.log(`  ✗ bank ${f.bank} ${f.type} ${f.id}: ${f.message}`);
  const out = path.join(ctx.out('16'), 'sweep.json');
  fs.writeFileSync(
    out,
    JSON.stringify(
      {
        banks,
        refs: refs.length,
        source,
        objects,
        mismatches: bad,
        unreadable,
        malformed,
        skipped,
        eventIds: eventBanks.size,
        eventIdsInSeveralBanks: sharedEvents,
        parsedTypes: [...PARSED_TYPES].map(hircTypeName),
        byType: Object.fromEntries(Object.entries(byType).map(([t, v]) => [hircTypeName(+t), v])),
        chunkSets: Object.fromEntries(chunkSets),
        failures,
        ms,
      },
      null,
      1,
    ),
  );
  console.log(`→ ${out}`);
  return bad === 0 && malformed === 0 ? 0 : 1;
}

function summarizeEvent(
  banks: Map<number, WwiseBank>,
  eventId: number,
  names: Map<number, string>,
  bankId?: number,
) {
  const ev = resolveEventTree(banks, eventId, { bankId });
  const media = [...new Set(ev.voices.map((v) => v.mediaId))];
  const codecs = new Map<string, number>();
  for (const v of ev.voices) codecs.set(codecOf(v), (codecs.get(codecOf(v)) ?? 0) + 1);
  return {
    id: eventId,
    bankId: ev.bankId,
    name: names.get(eventId),
    actions: ev.actions.map((a) => ({
      id: a.id,
      type: hex8(a.actionType).slice(-4),
      target: a.targetId,
      delayMs: a.delayMs,
      tree: a.tree ? treeLine(a.tree, names) : undefined,
    })),
    voices: ev.voices,
    media,
    codecs: Object.fromEntries(codecs),
    truncated: ev.truncated,
  };
}

async function dumpBank(forge: Forge, ctx: CliContext, opts: Opts, bankArg: string): Promise<number> {
  const outDir = ctx.out('16');
  const { names, from } = readNames(opts.namesFile, outDir);
  const { events, event: one, limit } = opts;
  const bankId = parseIdArg(bankArg);
  const t0 = performance.now();
  const { banks: all, source } = await loadAll(forge, opts.scan);
  const bank = all.get(bankId);
  if (!bank) {
    console.error(`bank ${bankArg} (${bankId}) not found among ${all.size} banks (via ${source})`);
    return 1;
  }
  addEmbeddedNames(names, all, [bank]);
  bank.name ??= names.get(bank.id) ?? (/^[A-Za-z]/.test(bankArg) ? bankArg : undefined);
  console.log(
    `bank ${bank.id} ${hex8(bank.id)} ${bank.name ?? ''} · v${bank.version} · language ${bank.language === LANGUAGE_SFX ? 'sfx' : hex8(bank.language)} · ${bank.bytes.length} B · ${all.size} banks loaded via ${source} in ${Math.round(performance.now() - t0)} ms`,
  );
  console.log(
    `names: ${from ? `${names.size} (${from}; ${WWNAMES_ATTRIBUTION})` : `bank-embedded only (${names.size}); no wwnames list — hash-only output`}`,
  );
  console.log(`chunks: ${bank.chunks.map((c) => `${c.tag}(${c.size})`).join(' ')}`);
  console.log(
    `objects: ${bank.order.length} — ${Object.entries(bank.typeCounts)
      .map(([t, n]) => `${hircTypeName(+t)} ${n}`)
      .join(', ')}`,
  );
  const chk = checkBank(bank);
  const mism = Object.values(chk.byType).reduce((s, v) => s + v.mismatched, 0);
  console.log(`strict parse: ${mism} size mismatches`);

  const report: Record<string, unknown> = {
    bank: {
      id: bank.id,
      name: bank.name,
      version: bank.version,
      language: bank.language,
      size: bank.bytes.length,
    },
    typeCounts: Object.fromEntries(Object.entries(bank.typeCounts).map(([t, n]) => [hircTypeName(+t), n])),
    mismatches: mism,
  };
  if (one) {
    const eid = parseIdArg(one);
    const s = summarizeEvent(all, eid, names, bank.id);
    console.log(`event ${eid} ${nameOf(names, eid)}: ${s.voices.length} voices, media ${s.media.length}`);
    for (const a of s.actions) console.log(`  action ${a.id} ${a.type} → ${a.target} ${a.tree ?? ''}`);
    for (const v of s.voices.slice(0, limit)) console.log(`    ${voiceLine(v)}  path ${v.path?.join('>')}`);
    report.event = s;
  }
  if (events) {
    const list = bank.events.map((e) => summarizeEvent(all, e, names, bank.id));
    const withMedia = list.filter((e) => e.media.length);
    const plug = list.filter((e) => e.voices.some((v) => v.pluginId === PLUGIN.UbiGunfire && v.mediaId));
    console.log(
      `events: ${list.length}; with media ${withMedia.length}; with PLUG (gunfire) media ${plug.length}; named ${list.filter((e) => e.name).length}`,
    );
    for (const e of list.slice(0, limit)) {
      console.log(
        `  ${nameOf(names, e.id)} (${e.id}): ${e.voices.length} voices, ${e.media.length} media [${Object.entries(
          e.codecs,
        )
          .map(([k, n]) => `${k}×${n}`)
          .join(' ')}]${e.truncated ? ' (truncated)' : ''}`,
      );
      for (const a of e.actions) if (a.tree) console.log(`      ${a.type} ${a.tree}`);
      for (const v of e.voices.slice(0, 4)) console.log(`      · ${voiceLine(v)}`);
      if (e.voices.length > 4) console.log(`      · … ${e.voices.length - 4} more`);
    }
    report.events = list;
    if (opts.exportPcm) {
      const pcm = new Set(
        list.flatMap((e) =>
          e.voices.filter((v) => v.pluginId === PLUGIN.Pcm && v.source === 'inmemory').map((v) => v.mediaId),
        ),
      );
      const files = exportInMemoryMedia(forge, pcm, path.join(outDir, 'media'));
      console.log(`exported ${files.length}/${pcm.size} in-memory PCM media → ${path.join(outDir, 'media')}`);
      report.pcmMedia = files.map((f) => path.basename(f));
    }
  }
  const out = path.join(outDir, `bank-${bank.id}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  console.log(`→ ${out}`);
  return mism === 0 ? 0 : 1;
}

async function resolveGlobal(forge: Forge, ctx: CliContext, opts: Opts, ev: string): Promise<number> {
  const outDir = ctx.out('16');
  const { names } = readNames(opts.namesFile, outDir);
  const { limit } = opts;
  const { banks: all } = await loadAll(forge, opts.scan);
  const eid = parseIdArg(ev);
  addEmbeddedNames(names, all, banksWithObject(all, eid) as ParsedBank[]);
  const s = summarizeEvent(all, eid, names);
  console.log(
    `event ${eid} ${nameOf(names, eid)} in bank ${s.bankId ?? '—'} ${s.bankId ? nameOf(names, s.bankId) : ''}: ${s.voices.length} voices, ${s.media.length} media`,
  );
  for (const a of s.actions) console.log(`  action ${a.id} ${a.type} → ${a.target} ${a.tree ?? ''}`);
  for (const v of s.voices.slice(0, limit)) console.log(`    ${voiceLine(v)}`);
  const out = path.join(outDir, `event-${eid}.json`);
  fs.writeFileSync(out, JSON.stringify(s, null, 1));
  console.log(`→ ${out}`);
  return s.voices.length ? 0 : 1;
}

/** Same download the app does at first run, with the output dir standing in for the asset cache dir. */
async function fetchNames(ctx: CliContext): Promise<number> {
  const r = await ensureWwnames(ctx.out('16'), { force: true });
  if (!r.downloaded || !r.file) {
    console.error(`download from ${WWNAMES_URL} failed: ${r.error ?? 'unknown error'}`);
    return 1;
  }
  const lines = fs.readFileSync(r.file, 'utf8').split('\n').length;
  console.log(`${lines} lines → ${r.file} (${WWNAMES_ATTRIBUTION}; not for the repo)`);
  return 0;
}

const USAGE =
  'usage: wwise --sweep | wwise <bank> [--events [--export-pcm]] [--event <id>] [--limit n] | wwise --resolve <event> | wwise --fetch-names  [--names <file>] [--scan]';

export async function run(args: string[], ctx: CliContext): Promise<number> {
  // take every option (and its value) first so that only positionals remain
  const opts: Opts = {
    scan: takeFlag(args, '--scan'),
    namesFile: takeOpt(args, '--names'),
    events: takeFlag(args, '--events'),
    event: takeOpt(args, '--event'),
    limit: Number(takeOpt(args, '--limit') ?? 40),
    exportPcm: takeFlag(args, '--export-pcm'),
  };
  if (!Number.isFinite(opts.limit) || opts.limit < 0) {
    console.error(`--limit must be a non-negative number\n${USAGE}`);
    return 2;
  }
  const fetchFlag = takeFlag(args, '--fetch-names');
  const sweepFlag = takeFlag(args, '--sweep');
  const ev = takeOpt(args, '--resolve');
  if (fetchFlag) return fetchNames(ctx);
  if (sweepFlag) return sweep(await ctx.forge(), ctx, opts.scan);
  if (ev) return resolveGlobal(await ctx.forge(), ctx, opts, ev);
  const unknown = args.filter((a) => a.startsWith('--'));
  const [bankArg, ...extra] = args.filter((a) => !a.startsWith('--'));
  if (!bankArg || unknown.length || extra.length) {
    if (unknown.length || extra.length)
      console.error(`unexpected arguments: ${[...unknown, ...extra].join(' ')}`);
    console.error(USAGE);
    return 2;
  }
  return dumpBank(await ctx.forge(), ctx, opts, bankArg);
}
