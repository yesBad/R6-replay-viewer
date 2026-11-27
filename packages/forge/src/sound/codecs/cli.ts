/**
 * `cli wem …` — WEM / PLUG conversion (unit 15). Writes only to `--out` or `%TEMP%/r6-e2e/15`.
 *
 *   wem <file.wem|file.plug|mediaId>…   convert files or media ids (0x hex or decimal) → .ogg / .wav
 *   wem info <file|mediaId>             header + conversion diagnostics (no output files)
 *   wem plug [mediaId]                  PLUG → .wav + .slices.json (default: AK-12 NPC 0x2B14F8DF)
 *   wem sweep [--per-key N] [--max-bytes B] [--no-soundmedia] [--no-inmem] [--ffmpeg] [--no-write]
 *                                       stratified sample of real media → outputs + manifest.json;
 *                                       --ffmpeg cross-checks each output with a local ffmpeg (dev aid)
 *
 * Media ids resolve through unit 14's media index when it has entries, else through the local probe
 * (in-memory media by id, then soundmedia RIFFs by hash32/cacheID).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { MediaIndex } from '../../contracts';
import { hex, view } from '../../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../../core/cliUtil';
import { buildMediaIndex, readMediaBytes } from '../media';
import { convertPlug, convertWem, type PlayableAudio, parseMediaPayload, unwrapMediaPayload } from './index';
import { isPlug, parsePlug } from './plug';
import {
  type InMemoryMedia,
  mediaKey,
  readForgeRange,
  readInMemoryMedia,
  type SoundmediaRiff,
  scanInMemoryMedia,
  scanSoundmediaRiffs,
  stratify,
} from './probe';
import { parseWem } from './riff';

export const AK12_NPC_PLUG = 0x2b14f8df;

export interface ManifestEntry {
  file: string;
  source: 'soundmedia' | 'inmemory' | 'file';
  forge?: string;
  offset?: number;
  uid?: string;
  mediaId?: number;
  hash32?: number;
  key: string;
  mime: PlayableAudio['mime'];
  codec?: PlayableAudio['codec'];
  channels: number;
  rate: number;
  samples: number;
  /** Sample count declared by the source header. */
  declaredSamples?: number;
  inputBytes: number;
  bytes: number;
  truncated?: boolean;
  channelMap?: number[];
  slices?: { shots: number; tails: number };
  ffmpeg?: { frames: number; errors: string };
}

export interface Manifest {
  builtAt: string;
  entries: ManifestEntry[];
  failures: { key: string; where: string; error: string }[];
}

function parseId(s: string): number | undefined {
  if (/^0x[0-9a-f]+$/i.test(s)) return Number.parseInt(s.slice(2), 16);
  if (/^\d+$/.test(s)) return Number(s);
  return undefined;
}

function extOf(a: PlayableAudio): string {
  return a.mime === 'audio/ogg' ? 'ogg' : 'wav';
}

/**
 * Media id → raw bytes: unit 14's media index first, then the local probe (in-memory media by id,
 * soundmedia RIFFs by hash32). Each source is built/scanned once per CLI run.
 */
class MediaFinder {
  private index?: Promise<MediaIndex>;
  private inMemory?: Map<number, InMemoryMedia>;
  private soundmedia?: Map<number, SoundmediaRiff>;

  constructor(private readonly ctx: CliContext) {}

  async find(id: number): Promise<{ bytes: Uint8Array; where: string } | undefined> {
    const forge = await this.ctx.forge();
    this.index ??= buildMediaIndex(forge);
    const index = await this.index;
    const entry = index.media.find((m) => m.id === id) ?? index.media.find((m) => m.hash32 === id);
    const fromIndex = entry && readMediaBytes(forge, entry);
    if (entry && fromIndex) return { bytes: fromIndex, where: `index ${entry.forge} ${entry.resourceUid}` };
    if (!this.inMemory) {
      this.inMemory = new Map();
      for (const m of scanInMemoryMedia(forge))
        if (!this.inMemory.has(m.id)) this.inMemory.set(m.id, { ...m, blob: new Uint8Array(0) });
    }
    const m = this.inMemory.get(id);
    const blob = m && readInMemoryMedia(forge, m.entry);
    if (m && blob) return { bytes: blob, where: `${m.forge} ${hex(m.uid)}` };
    if (!this.soundmedia) {
      this.soundmedia = new Map();
      for (const r of scanSoundmediaRiffs(this.ctx.gameDir)) {
        const h = parseWem(r.head)?.hash32;
        if (h !== undefined && !this.soundmedia.has(h))
          this.soundmedia.set(h, { ...r, head: new Uint8Array(0) });
      }
    }
    const r = this.soundmedia.get(id);
    if (r)
      return {
        bytes: readForgeRange(this.ctx.gameDir, r.forge, r.offset, r.length),
        where: `${r.forge} @${hex(r.offset)}`,
      };
    return undefined;
  }
}

function ffmpegCheck(file: string, channels: number): { frames: number; errors: string } | undefined {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-acodec', 'pcm_f32le', '-'], {
    maxBuffer: 1 << 30,
  });
  if (r.error) return undefined;
  return { frames: (r.stdout?.length ?? 0) / 4 / channels, errors: (r.stderr?.toString() ?? '').trim() };
}

function describe(a: PlayableAudio): string {
  const dur = a.samples !== undefined ? `${(a.samples / a.rate).toFixed(3)} s` : '?';
  const extra = [
    a.truncated ? 'truncated' : '',
    a.loop ? `loop ${a.loop.start}-${a.loop.end}` : '',
    a.channelMap ? `channelMap [${a.channelMap.join(',')}]` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `${a.mime} ${a.channels} ch ${a.rate} Hz ${a.samples} frames (${dur}) ${a.bytes.length} B ${extra}`.trim();
}

async function convertOne(arg: string, finder: MediaFinder, out: string, write: boolean): Promise<number> {
  let bytes: Uint8Array;
  let name: string;
  let mediaId = 0;
  if (fs.existsSync(arg)) {
    const raw = new Uint8Array(fs.readFileSync(arg));
    mediaId = parseMediaPayload(raw)?.mediaId ?? 0;
    bytes = unwrapMediaPayload(raw);
    name = path.basename(arg).replace(/\.[^.]+$/, '');
  } else {
    const id = parseId(arg);
    if (id === undefined) {
      console.error(`${arg}: not a file or media id`);
      return 1;
    }
    const found = await finder.find(id);
    if (!found) {
      console.error(`${hex(id)}: media not found`);
      return 1;
    }
    console.log(`${hex(id)} ← ${found.where}`);
    bytes = unwrapMediaPayload(found.bytes);
    name = String(id);
    mediaId = id;
  }
  const head = parseWem(bytes);
  if (head?.fmt)
    console.log(
      `  fmt 0x${head.fmt.tag.toString(16)} ${head.fmt.channels} ch ${head.fmt.rate} Hz` +
        `${head.vorb ? ` vorb samples ${head.vorb.sampleCount} blocks ${head.vorb.blocksize0Pow}/${head.vorb.blocksize1Pow}` : ''}` +
        ` chunks ${head.chunks.map((c) => c.id.trim()).join(',')}${head.truncated ? ' (truncated)' : ''}`,
    );
  if (isPlug(bytes)) {
    const p = convertPlug(bytes, mediaId);
    if (!p.audio || !p.info) {
      console.error(`  ${p.error}`);
      return 1;
    }
    const shots = p.info.slices.filter((s) => s.kind === 'shot').length;
    console.log(`  ${describe(p.audio)} | ${shots} shots + ${p.info.slices.length - shots} tail`);
    if (write) {
      fs.writeFileSync(path.join(out, `${name}.wav`), p.audio.bytes);
      fs.writeFileSync(path.join(out, `${name}.slices.json`), JSON.stringify(p.info, null, 1));
      console.log(`  → ${path.join(out, `${name}.wav`)}`);
    }
    return 0;
  }
  const r = convertWem(bytes);
  if (!r.audio) {
    console.error(`  ${r.error}`);
    return 1;
  }
  console.log(`  ${describe(r.audio)}`);
  if (write) {
    const file = path.join(out, `${name}.${extOf(r.audio)}`);
    fs.writeFileSync(file, r.audio.bytes);
    console.log(`  → ${file}`);
  }
  return 0;
}

interface Candidate {
  key: string;
  source: 'soundmedia' | 'inmemory';
  forge: string;
  offset?: number;
  length?: number;
  uid?: bigint;
  entry?: number;
  id?: number;
}

/** `placeholder`, `v207-1ch-s16`, `v20400`, … (sampling key only). */
function plugVariant(blob: Uint8Array): string {
  const r = parsePlug(blob, 0);
  if ('error' in r) return r.placeholder ? 'placeholder' : 'other';
  return `v${r.info.version.toString(16)}-${r.info.channels}ch-s${r.info.bitsPerSample}`;
}

async function sweep(args: string[], ctx: CliContext): Promise<number> {
  const perKeyOpt = takeOpt(args, '--per-key') ?? '4';
  const perKey = perKeyOpt === 'all' ? Number.POSITIVE_INFINITY : Number(perKeyOpt);
  const maxBytes = Number(takeOpt(args, '--max-bytes') ?? 1_500_000);
  const useSoundmedia = !takeFlag(args, '--no-soundmedia');
  const useInmem = !takeFlag(args, '--no-inmem');
  const useFfmpeg = takeFlag(args, '--ffmpeg');
  const write = !takeFlag(args, '--no-write');
  const out = ctx.out('15');
  const t0 = performance.now();
  const cands: Candidate[] = [];
  const forge = useInmem ? await ctx.forge() : undefined;
  if (useSoundmedia) {
    const all: Candidate[] = [];
    for (const r of scanSoundmediaRiffs(ctx.gameDir))
      if (r.length <= maxBytes)
        all.push({
          key: `soundmedia/${mediaKey(r.head)}`,
          source: 'soundmedia',
          forge: r.forge,
          offset: r.offset,
          length: r.length,
        });
    cands.push(...stratify(all, (c) => c.key, perKey));
  }
  if (forge) {
    const all: Candidate[] = [];
    let ak12 = false;
    for (const m of scanInMemoryMedia(forge)) {
      if (m.blob.length > maxBytes) continue;
      let key = `inmemory/${mediaKey(m.blob)}`;
      if (m.id === AK12_NPC_PLUG) {
        if (ak12) continue;
        ak12 = true;
        key = 'inmemory/plug/ak12';
      } else if (key === 'inmemory/plug') key = `inmemory/plug/${plugVariant(m.blob)}`;
      else if (m.blob.length >= 8 && view(m.blob).getUint32(4, true) + 8 > m.blob.length) key += '/prefetch'; // RIFF larger than the in-memory copy: head of a streamed file
      all.push({ key, source: 'inmemory', forge: m.forge, uid: m.uid, entry: m.entry, id: m.id });
    }
    cands.push(...stratify(all, (c) => c.key, perKey));
  }
  console.log(`sweep: ${cands.length} candidates in ${Math.round(performance.now() - t0)} ms → ${out}`);
  const manifest: Manifest = { builtAt: new Date().toISOString(), entries: [], failures: [] };
  const byKey = new Map<string, { ok: number; fail: number }>();
  for (const [i, c] of cands.entries()) {
    if (cands.length > 1000 && i % 1000 === 0) process.stderr.write(`\r${i}/${cands.length}`);
    // Read lazily (the scans do not keep payloads alive).
    const bytes =
      c.source === 'inmemory' && forge
        ? readInMemoryMedia(forge, c.entry as number)
        : readForgeRange(ctx.gameDir, c.forge, c.offset as number, c.length as number);
    if (!bytes) continue;
    const where =
      c.source === 'soundmedia'
        ? `${c.forge}@${hex(c.offset as number)}`
        : `${c.forge} ${hex(c.uid as bigint)}`;
    const stat = byKey.get(c.key) ?? { ok: 0, fail: 0 };
    byKey.set(c.key, stat);
    const plug = isPlug(bytes) ? convertPlug(bytes, c.id ?? 0) : undefined;
    const wem = plug ? undefined : convertWem(bytes);
    const audio = plug?.audio ?? wem?.audio;
    if (!audio) {
      stat.fail++;
      manifest.failures.push({ key: c.key, where, error: (plug?.error ?? wem?.error) || 'unknown' });
      continue;
    }
    stat.ok++;
    // The running index keeps names unique (ids and offsets repeat across base/patch/locale forges).
    const base = c.source === 'soundmedia' ? `sm_${hex(c.offset as number, 0)}` : `im_${c.id?.toString(16)}`;
    const file = `${String(i).padStart(5, '0')}_${c.key.replace(/[^a-z0-9]+/gi, '_')}_${base}.${extOf(audio)}`;
    const head = wem?.info;
    const e: ManifestEntry = {
      file,
      source: c.source,
      forge: c.forge,
      key: c.key,
      mime: audio.mime,
      codec: audio.codec,
      channels: audio.channels,
      rate: audio.rate,
      samples: audio.samples ?? 0,
      declaredSamples: head?.vorb?.sampleCount ?? plug?.info?.declaredSamples,
      inputBytes: bytes.length,
      bytes: audio.bytes.length,
    };
    if (c.offset !== undefined) e.offset = c.offset;
    if (c.uid !== undefined) e.uid = c.uid.toString();
    if (c.id !== undefined) e.mediaId = c.id;
    if (head?.hash32 !== undefined) e.hash32 = head.hash32;
    if (audio.truncated) e.truncated = true;
    if (audio.channelMap) e.channelMap = audio.channelMap;
    if (plug?.info) {
      const shots = plug.info.slices.filter((s) => s.kind === 'shot').length;
      e.slices = { shots, tails: plug.info.slices.length - shots };
    }
    if (write || useFfmpeg) {
      fs.writeFileSync(path.join(out, file), audio.bytes);
      if (plug?.info)
        fs.writeFileSync(path.join(out, file.replace(/\.wav$/, '.slices.json')), JSON.stringify(plug.info));
    }
    if (useFfmpeg) {
      const f = ffmpegCheck(path.join(out, file), audio.channels);
      if (f) e.ffmpeg = f;
    }
    manifest.entries.push(e);
  }
  if (write || useFfmpeg)
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 1));
  for (const [k, s] of [...byKey].sort())
    console.log(`  ${k.padEnd(40)} ok ${s.ok}${s.fail ? ` FAIL ${s.fail}` : ''}`);
  const vorbis = manifest.entries.filter((e) => e.codec === 'vorbis').length;
  const pcm = manifest.entries.filter((e) => e.codec === 'pcm').length;
  const plugs = manifest.entries.filter((e) => e.codec === 'plug').length;
  console.log(
    `converted ${manifest.entries.length} (vorbis ${vorbis}, pcm ${pcm}, plug ${plugs}), failed ${manifest.failures.length}`,
  );
  const reasons = new Map<string, number>();
  for (const f of manifest.failures) reasons.set(f.error, (reasons.get(f.error) ?? 0) + 1);
  for (const [r, n] of [...reasons].sort((a, b) => b[1] - a[1]))
    console.log(`  ${String(n).padStart(6)} × ${r}`);
  for (const f of manifest.failures.slice(0, 20)) console.log(`  FAIL ${f.key} ${f.where}: ${f.error}`);
  const truncated = manifest.entries.filter((e) => e.truncated).length;
  if (truncated) console.log(`  ${truncated} outputs recovered from truncated sources`);
  const mismatched = manifest.entries.filter(
    (e) => e.declaredSamples !== undefined && !e.truncated && e.samples !== e.declaredSamples,
  );
  if (mismatched.length) console.log(`  ${mismatched.length} outputs differ from the declared sample count`);
  if (useFfmpeg) {
    const bad = manifest.entries.filter(
      (e) => e.ffmpeg && (e.ffmpeg.errors || Math.abs(e.ffmpeg.frames - e.samples) > 0),
    );
    console.log(`ffmpeg: ${manifest.entries.length - bad.length}/${manifest.entries.length} exact and clean`);
    for (const e of bad.slice(0, 20))
      console.log(
        `  ${e.file}: frames ${e.ffmpeg?.frames} vs ${e.samples} ${e.ffmpeg?.errors.slice(0, 120)}`,
      );
  }
  console.log(`done in ${Math.round(performance.now() - t0)} ms`);
  return manifest.failures.some((f) => !/placeholder|unsupported PLUG version/.test(f.error)) ? 1 : 0;
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const sub = args[0];
  if (!sub) {
    console.error('usage: wem <file|mediaId>… | wem info <file|id> | wem plug [id] | wem sweep [opts]');
    return 2;
  }
  if (sub === 'sweep') return sweep(args.slice(1), ctx);
  const finder = new MediaFinder(ctx);
  if (sub === 'info') return convertOne(args[1] ?? '', finder, ctx.out('15'), false);
  if (sub === 'plug') return convertOne(args[1] ?? String(AK12_NPC_PLUG), finder, ctx.out('15'), true);
  const out = ctx.out('15');
  let rc = 0;
  for (const a of args) rc |= await convertOne(a, finder, out, true);
  return rc;
}
