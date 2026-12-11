/**
 * Real SoundMapProvider: MediaIndex (unit 14) for banks + media, `parseBank`/`resolveEvent` (unit 16) for
 * the HIRC model, `plugToPlayable` (unit 15) for PLUG slice tables. Tag overrides come from main's
 * `<userData>/sound-tags.json` and/or the cache dir; the optional wwnames list from the cache dir.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaKind, PlugInfo, SoundRtpc, SoundRtpcInput } from '@r6/shared';
import type { JobContext, MediaIndex, MediaIndexEntry, WwiseBank, WwiseVoice } from '../../contracts';
import { plugToPlayable } from '../codecs';
import { readMediaBytes } from '../media';
import * as wwise from '../wwise';
import { GUNFIRE_PLUGIN_ID } from './classify';
import { fnv1Lower, parseNameList } from './fnv';
import type {
  ContainerKind,
  SoundBankInfo,
  SoundEventInfo,
  SoundMapProvider,
  SoundSwitchInfo,
  SoundTags,
  SoundVoiceInfo,
} from './provider';
import { GAME_PARAM_ID_INPUTS, GAME_PARAM_INPUTS, INIT_BANK_ID } from './rules';

/** Tag overrides written by main for `sound:saveTags` (relative to the asset cache dir). */
export const SOUND_TAGS_FILE = path.join('sound', 'tags.json');
/** Optional wwnames list downloaded at first run (relative to the asset cache dir). */
export const WWNAMES_FILES = [path.join('sound', 'wwnames.txt'), path.join('sound', 'wwnames', 'names.txt')];

const HIRC_SOUND = 0x02;
const HIRC_RANSEQ = 0x05;
const HIRC_SWITCH = 0x06;
const HIRC_LAYER = 0x09;
const HIRC_FX_CUSTOM = 0x11;

export function containerKind(type: number | undefined): ContainerKind {
  if (type === HIRC_RANSEQ) return 'random';
  if (type === HIRC_SWITCH) return 'switch';
  if (type === HIRC_LAYER) return 'layer';
  return 'group';
}

/** Wwise LPF value (0..100) → approximate cutoff in Hz (0 = off). */
export function lpfToHz(v: number | undefined): number | undefined {
  if (!v || v <= 0) return undefined;
  return Math.max(20, Math.round(20000 * 2 ** (-Math.min(100, v) / 10)));
}

const GP_INPUTS = new Map<number, SoundRtpcInput>([
  ...Object.entries(GAME_PARAM_INPUTS).map(([name, input]): [number, SoundRtpcInput] => [
    fnv1Lower(name),
    input,
  ]),
  ...Object.entries(GAME_PARAM_ID_INPUTS).map(([id, input]): [number, SoundRtpcInput] => [Number(id), input]),
]);

/**
 * Unit 131: a voice's game-parameter curves for the sound map, naming the ones the viewer drives. Unit 148:
 * `defaults` (game parameter id → value, the Init bank's STMG table) sets each curve's non-zero default.
 */
export function rtpcWithInputs(
  curves: readonly wwise.WwiseRtpc[],
  defaults?: ReadonlyMap<number, number>,
): SoundRtpc[] {
  return curves.map((c) => {
    const out: SoundRtpc = { gp: c.gp, param: c.param, points: c.points.map((p) => [p[0], p[1]]) };
    const input = GP_INPUTS.get(c.gp);
    if (input) out.input = input;
    if (c.step) out.step = true;
    const d = defaults?.get(c.gp);
    if (d !== undefined && d !== 0 && Number.isFinite(d)) out.default = d;
    return out;
  });
}

/** Bank blob (starting at `BKHD`) inside a bank resource payload. */
export function extractBankBlob(payload: Uint8Array): Uint8Array | undefined {
  const at = indexOfAscii(payload, 'BKHD', 0, Math.min(payload.length, 256));
  const i = at >= 0 ? at : indexOfAscii(payload, 'BKHD');
  if (i < 0) return undefined;
  if (i >= 4) {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const len = dv.getUint32(i - 4, true);
    if (len >= 8 && i + len <= payload.length) return payload.subarray(i, i + len);
  }
  return payload.subarray(i);
}

function indexOfAscii(b: Uint8Array, s: string, from = 0, to = b.length): number {
  const c0 = s.charCodeAt(0);
  outer: for (let i = from; i + s.length <= to; i++) {
    if (b[i] !== c0) continue;
    for (let j = 1; j < s.length; j++) if (b[i + j] !== s.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

/**
 * Gunfire plugin wav names (`S_W_NPC_Shot_Assault_AK12.L.wav`) per PLUG media id, from the FxCustom
 * objects (sound.md §2.3: name\0, u8 nMedia, nMedia × (u8 index, u32 mediaId)).
 */
export function scanGunfireNames(bank: Pick<WwiseBank, 'objects' | 'bytes'>): Map<number, string> {
  const out = new Map<number, string>();
  const b = bank.bytes;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (const o of bank.objects.values()) {
    if (o.type !== HIRC_FX_CUSTOM) continue;
    const end = Math.min(b.length, o.offset + o.size + 16);
    let i = indexOfAscii(b, 'S_W_', Math.max(0, o.offset), end);
    while (i >= 0) {
      let j = i;
      while (j < end && b[j] !== 0) j++;
      const name = new TextDecoder().decode(b.subarray(i, j));
      const n = b[j + 1];
      if (/\.wav$/i.test(name) && n > 0 && n < 8 && j + 2 + n * 5 <= end) {
        for (let k = 0; k < n; k++) out.set(dv.getUint32(j + 2 + k * 5 + 1, true), name);
      }
      i = indexOfAscii(b, 'S_W_', j + 1, end);
    }
  }
  return out;
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Where main persists `sound:saveTags` (unit 14): `<userData>/sound-tags.json`. */
export const USER_SOUND_TAGS_FILE = 'sound-tags.json';

/**
 * Tag files in precedence order (later wins): `<cacheDir>/sound/tags.json`, main's
 * `<userData>/sound-tags.json` (found from the default `<userData>/assets` cache dir), `R6_SOUND_TAGS`,
 * then an explicit file.
 */
export function soundTagFiles(cacheDir: string, explicit?: string): string[] {
  const files = [path.join(cacheDir, SOUND_TAGS_FILE)];
  if (path.basename(cacheDir).toLowerCase() === 'assets')
    files.push(path.join(path.dirname(cacheDir), USER_SOUND_TAGS_FILE));
  if (process.env.R6_SOUND_TAGS) files.push(process.env.R6_SOUND_TAGS);
  if (explicit) files.push(explicit);
  return files;
}

/** Unit 148: a randomizer range [min, max] (dB or cents) rounded, or undefined when absent or empty. */
export function randRange(r: unknown): [number, number] | undefined {
  if (!Array.isArray(r) || r.length !== 2) return undefined;
  const lo = Math.round(Math.min(r[0], r[1]) * 100) / 100;
  const hi = Math.round(Math.max(r[0], r[1]) * 100) / 100;
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || (lo === 0 && hi === 0)) return undefined;
  return [lo, hi];
}

/** Merges tag files (a plain record or a `{ tags }` wrapper); a later `null` clears an earlier tag. */
export function readSoundTags(files: string[]): SoundTags {
  const out: SoundTags = {};
  for (const f of files) {
    const raw = readJson<Record<string, unknown>>(f);
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw.tags && typeof raw.tags === 'object' ? (raw.tags as Record<string, unknown>) : raw;
    for (const [k, v] of Object.entries(rec))
      if (v === null || (typeof v === 'object' && !Array.isArray(v))) out[k] = v as SoundTags[string];
  }
  return out;
}

/**
 * Unit 16's merged API, coded with local types (this branch only has its stub signatures):
 * `resolveEvent(banks, id, { bankId })` — always scoped to the bank, 190 event ids are shared across
 * banks (reload parts in 25 weapon banks); voices carry extra fields by module augmentation; and
 * `eventVariants(banks, id, { bankId })` returns the event's alternatives.
 */
export interface ResolveOpts {
  bankId?: number;
  maxDepth?: number;
  maxVoices?: number;
  /** Switch group → state (unit 40: per-material resolves). */
  switches?: Record<number, number>;
  switchFallback?: 'first' | 'none';
}

export type ModelVoice = WwiseVoice & {
  soundId?: number;
  bankId?: number;
  /** Streamed / prefetch media are indexed by this id; in-memory media by `mediaId`. */
  cacheId?: number;
  inMemSize?: number;
  hpf?: number;
  gainRandDb?: [number, number];
  pitchRandCents?: [number, number];
  loopCount?: number;
  attenuation?: unknown;
  pluginName?: string;
  /** Per-trigger probability. */
  weight?: number;
};

interface WwiseModel {
  parseBank(bytes: Uint8Array): WwiseBank | undefined;
  resolveEvent(banks: Map<number, WwiseBank>, eventId: number, opts?: ResolveOpts): ModelVoice[];
  eventVariants?(banks: Map<number, WwiseBank>, eventId: number, opts?: ResolveOpts): unknown;
  loadNames(text: string): Map<number, string>;
}

const model = wwise as unknown as WwiseModel;

const isVoice = (v: unknown): v is ModelVoice =>
  !!v && typeof v === 'object' && typeof (v as { mediaId?: unknown }).mediaId === 'number';

/**
 * `eventVariants` result → alternatives of simultaneous voices. Accepts `voice[][]`, `{ variants }` and
 * variant objects with `voices`/`layers` (the merged shape is confirmed at integration).
 */
export function asVariantList(x: unknown): { variants: ModelVoice[][]; pick?: 'random' | 'sequence' } {
  const o = x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined;
  const list = Array.isArray(x) ? x : Array.isArray(o?.variants) ? (o.variants as unknown[]) : [];
  const variants: ModelVoice[][] = [];
  for (const v of list) {
    const r = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
    const voices = Array.isArray(v) ? v : Array.isArray(r?.voices) ? r.voices : r?.layers;
    if (Array.isArray(voices)) variants.push(voices.filter(isVoice));
  }
  const pick = o?.pick === 'sequence' ? 'sequence' : o?.pick === 'random' ? 'random' : undefined;
  return pick ? { variants, pick } : { variants };
}

/** Max distance (metres) of a voice's Wwise attenuation: a number, `{ maxDistance | maxRadius }` or a curve. */
export function attenuationMaxDistance(a: unknown): number | undefined {
  if (typeof a === 'number') return a > 0 ? a : undefined;
  if (!a || typeof a !== 'object') return undefined;
  const o = a as Record<string, unknown>;
  for (const k of ['maxDistance', 'maxRadius', 'radius'])
    if (typeof o[k] === 'number' && (o[k] as number) > 0) return o[k] as number;
  const pts = Array.isArray(o.curve) ? o.curve : Array.isArray(o.points) ? o.points : undefined;
  let m = 0;
  for (const p of pts ?? []) {
    const x = Array.isArray(p) ? p[0] : (p as { x?: unknown })?.x;
    if (typeof x === 'number') m = Math.max(m, x);
  }
  return m > 0 ? m : undefined;
}

export interface ForgeProviderOptions {
  names?: Map<number, string>;
  /** Extra tag file (highest precedence), e.g. main's `<userData>/sound-tags.json` with a custom cache dir. */
  tagsFile?: string;
}

export function createForgeProvider(
  ctx: JobContext,
  media: MediaIndex,
  opts: ForgeProviderOptions = {},
): SoundMapProvider & { names: Map<number, string> } {
  const mediaById = new Map<number, MediaIndexEntry>();
  for (const m of media.media) if (!mediaById.has(m.id)) mediaById.set(m.id, m);
  const bankEntries = new Map<number, MediaIndex['banks'][number]>();
  for (const b of media.banks) if (!bankEntries.has(b.id)) bankEntries.set(b.id, b);

  const names = new Map<number, string>(opts.names ?? []);
  for (const rel of WWNAMES_FILES) {
    const file = path.join(ctx.cacheDir, rel);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const loaded = model.loadNames(text);
    for (const [id, n] of loaded.size ? loaded : parseNameList(text)) if (!names.has(id)) names.set(id, n);
    break;
  }

  // every parsed bank stays reachable: resolveEvent follows cross-bank references
  const wbanks = new Map<number, WwiseBank>();
  // HIRC object id → type over all loaded banks (first bank wins), filled as each bank is parsed
  const types = new Map<number, number>();
  const typeOf = (id: number): number | undefined => types.get(id);

  // unit 148: game parameter defaults from the Init bank's STMG chunk (read once, on the first curve)
  let defaults: Map<number, number> | undefined;
  const paramDefaults = (): Map<number, number> => {
    if (defaults) return defaults;
    defaults = new Map();
    const entry = bankEntries.get(INIT_BANK_ID);
    try {
      const res = entry ? ctx.forge.read(BigInt(entry.uid)) : undefined;
      const blob = res ? extractBankBlob(res.payload) : undefined;
      const bank = blob ? wwise.parseBank(blob) : undefined;
      const gs = bank ? wwise.readGlobalSettings(bank) : undefined;
      for (const p of gs?.params.values() ?? []) defaults.set(p.id, p.value);
      if (!gs) ctx.log('soundmap: no Init bank STMG; game parameters default to 0');
    } catch (e) {
      ctx.log(`soundmap: Init bank STMG unreadable (${e instanceof Error ? e.message : String(e)})`);
    }
    return defaults;
  };

  /** Model voice → builder voice; undefined for a plugin voice without media (mediaId 0). */
  const toVoice = (v: ModelVoice, gunfire: Map<number, string>): SoundVoiceInfo | undefined => {
    const isPlugin = v.source === 'plugin' || v.pluginId === GUNFIRE_PLUGIN_ID;
    if (isPlugin && !v.mediaId) return undefined;
    // in-memory media are indexed by mediaId, streamed / prefetch media by cacheId
    const id =
      !mediaById.has(v.mediaId) && v.cacheId !== undefined && mediaById.has(v.cacheId)
        ? v.cacheId
        : v.mediaId;
    const e = mediaById.get(id);
    const kind: MediaKind = e?.kind ?? (isPlugin ? 'plug' : 'vorbis');
    const out: SoundVoiceInfo = {
      mediaId: id,
      kind,
      channels: e?.channels ?? 1,
      gainDb: v.gainDb,
      pitchCents: v.pitchCents,
      delayMs: v.delayMs,
      loop: v.loop,
    };
    if (e?.samples && e.rate) out.durationSec = e.samples / e.rate;
    const lpf = lpfToHz(v.lpf);
    if (lpf) out.lpfHz = lpf;
    if (isPlugin || kind === 'plug')
      out.plugin = { id: v.pluginId ?? GUNFIRE_PLUGIN_ID, name: v.pluginName ?? gunfire.get(v.mediaId) };
    const maxDistance = attenuationMaxDistance(v.attenuation);
    if (maxDistance) out.maxDistance = maxDistance;
    if (v.rtpc?.length) out.rtpc = rtpcWithInputs(v.rtpc, paramDefaults());
    const gr = randRange(v.gainRandDb);
    if (gr) out.gainRandDb = gr;
    const pr = randRange(v.pitchRandCents);
    if (pr) out.pitchRandCents = pr;
    if (v.path?.length) {
      out.path = v.path
        .map((id) => ({ id, type: typeOf(id) }))
        .filter((c) => c.type !== HIRC_SOUND && c.type !== 0x03 && c.type !== 0x04)
        .map((c) => ({ id: c.id, kind: containerKind(c.type) }));
    }
    return out;
  };

  const gunfireByBank = new Map<number, Map<number, string>>();
  const eventInfo = (eid: number, scope: ResolveOpts, gunfire: Map<number, string>): SoundEventInfo => {
    const convert = (vs: ModelVoice[]) =>
      vs.map((v) => toVoice(v, gunfire)).filter((v): v is SoundVoiceInfo => v !== undefined);
    const ev: SoundEventInfo = {
      id: eid,
      name: names.get(eid),
      voices: convert(model.resolveEvent(wbanks, eid, scope)),
    };
    if (!model.eventVariants) return ev;
    const alt = asVariantList(model.eventVariants(wbanks, eid, scope));
    const variants = alt.variants.map(convert).filter((v) => v.length);
    if (!variants.length) return ev;
    ev.variants = variants;
    if (alt.pick) ev.pick = alt.pick;
    if (!ev.voices.length) ev.voices = variants.flat();
    return ev;
  };

  return {
    names,
    listBanks: () => [...bankEntries.values()].map((b) => ({ id: b.id, name: b.name ?? names.get(b.id) })),
    loadBank: async (id): Promise<SoundBankInfo | undefined> => {
      const entry = bankEntries.get(id);
      if (!entry) return undefined;
      const res = ctx.forge.read(BigInt(entry.uid));
      const blob = res ? extractBankBlob(res.payload) : undefined;
      const wb = blob ? model.parseBank(blob) : undefined;
      if (!wb) return undefined;
      wbanks.set(id, wb);
      for (const [oid, o] of wb.objects) if (!types.has(oid)) types.set(oid, o.type);
      const gunfire = scanGunfireNames(wb);
      gunfireByBank.set(id, gunfire);
      const scope: ResolveOpts = { bankId: id };
      return {
        id,
        name: entry.name ?? wb.name ?? names.get(id),
        events: wb.events.map((eid) => eventInfo(eid, scope, gunfire)),
      };
    },
    eventSwitches: (bankId, eventId): SoundSwitchInfo[] => {
      if (!wbanks.has(bankId)) return [];
      const out = new Map<number, SoundSwitchInfo>();
      const walk = (n: wwise.ResolvedNode) => {
        if (n.switch) {
          const e = out.get(n.switch.groupId) ?? {
            groupId: n.switch.groupId,
            defaultState: n.switch.stateId,
            states: [],
          };
          const f = wwise.findObject(wbanks, n.id, bankId);
          const so = f && f.obj.type === HIRC_SWITCH ? (f.obj as wwise.SwitchObject) : undefined;
          for (const p of so?.packages ?? [])
            if (p.nodes.length && !e.states.includes(p.switchId)) e.states.push(p.switchId);
          if (!e.states.includes(e.defaultState)) e.states.unshift(e.defaultState);
          out.set(e.groupId, e);
        }
        for (const c of n.children) walk(c);
      };
      for (const a of wwise.resolveEventTree(wbanks, eventId, { bankId, maxVoices: 1024 }).actions)
        if (a.tree) walk(a.tree);
      return [...out.values()];
    },
    resolveSwitched: (bankId, eventId, switches) => {
      if (!wbanks.has(bankId)) return undefined;
      return eventInfo(
        eventId,
        { bankId, switches, switchFallback: 'none' },
        gunfireByBank.get(bankId) ?? new Map(),
      );
    },
    plugInfo: async (mediaId): Promise<PlugInfo | undefined> => {
      const e = mediaById.get(mediaId);
      if (!e) return undefined;
      const bytes = readMediaBytes(ctx.forge, e);
      if (!bytes) return undefined;
      return (await plugToPlayable(bytes, mediaId))?.info;
    },
    media: (id) => {
      const e = mediaById.get(id);
      return e
        ? {
            kind: e.kind,
            channels: e.channels,
            durationSec: e.samples && e.rate ? e.samples / e.rate : undefined,
          }
        : undefined;
    },
    tags: () => readSoundTags(soundTagFiles(ctx.cacheDir, opts.tagsFile)),
    log: (msg) => ctx.log(msg),
  };
}
