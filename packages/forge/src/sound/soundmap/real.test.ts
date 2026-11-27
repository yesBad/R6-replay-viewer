/**
 * Real-install check (R6_REAL=1). Units 14 (media index) and 16 (HIRC) are stubs in this worktree, so
 * this test carries a THROWAWAY probe: it enumerates bank + in-memory media resources of the soundbank
 * forges and walks the HIRC parent-id tree (sound.md §1.2, §3 layouts) just far enough to feed the real
 * classifier through a SoundMapProvider. Production code uses units 14/16 (forgeProvider.ts).
 * Optional: R6_WWNAMES=<wwnames .txt> to name more banks/events (never committed).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaKind, PlugInfo } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { openForge } from '../../core/forge';
import { buildSoundMapFrom, knownNames } from './build';
import { GUNFIRE_PLUGIN_ID } from './classify';
import { parseNameList } from './fnv';
import type { ContainerKind, SoundBankInfo, SoundMapProvider, SoundVoiceInfo } from './provider';
import { NAMED_RULES } from './rules';
import { classifyBankNames, parseWeaponBankName, weaponEntries } from './weapons';

const env = testEnv();
const CLASS_BANK = 0x82688e42;
const CLASS_MEDIA = 0x427411a3;
const LANG_SFX = 0x17705d3e;

interface ProbeMedia {
  kind: MediaKind;
  channels: number;
  rate: number;
  samples: number;
  plug?: PlugInfo;
}

const tag = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

function find(b: Uint8Array, s: string, from: number, to: number): number {
  for (let i = from; i + 4 <= to; i++) if (tag(b, i) === s) return i;
  return -1;
}

function probeMedia(blob: Uint8Array, mediaId: number): ProbeMedia | undefined {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const magic = tag(blob, 0);
  if (magic === 'RIFF') {
    let o = 12;
    let fmt = -1;
    let data = -1;
    let dataLen = 0;
    while (o + 8 <= blob.length) {
      const t = tag(blob, o);
      const sz = dv.getUint32(o + 4, true);
      if (t === 'fmt ') fmt = o + 8;
      if (t === 'data') {
        data = o + 8;
        dataLen = sz;
        break;
      }
      o += 8 + sz + (sz & 1);
    }
    if (fmt < 0) return undefined;
    const codec = dv.getUint16(fmt, true);
    const channels = dv.getUint16(fmt + 2, true);
    const rate = dv.getUint32(fmt + 4, true);
    if (codec === 0xffff) return { kind: 'vorbis', channels, rate, samples: dv.getUint32(fmt + 0x18, true) };
    return { kind: 'pcm', channels, rate, samples: data >= 0 ? Math.floor(dataLen / (2 * channels)) : 0 };
  }
  if (magic === 'PLUG') {
    const d = find(blob, 'data', 4, Math.min(blob.length, 128));
    if (d < 0) return undefined;
    const p = d + 8;
    const samples = dv.getUint32(p + 8, true);
    const channels = dv.getUint32(p + 12, true);
    const rate = dv.getUint32(p + 16, true);
    const n = dv.getUint32(p + 56, true);
    const slices: PlugInfo['slices'] = [];
    for (let i = 0; i < n && p + 60 + i * 12 + 12 <= blob.length && i < 4096; i++) {
      const at = p + 60 + i * 12;
      slices.push({
        start: dv.getUint32(at, true),
        end: dv.getUint32(at + 4, true),
        kind: dv.getUint32(at + 8, true) === 2 ? 'tail' : 'shot',
      });
    }
    return { kind: 'plug', channels, rate, samples, plug: { mediaId, channels, rate, samples, slices } };
  }
  return undefined;
}

interface HircObj {
  type: number;
  start: number; // offset of the u32 id
  size: number;
}

/** Minimal HIRC walk: objects, Sound sources, parent ids, events → Play targets (sound.md §3). */
function probeBank(blob: Uint8Array) {
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const objects = new Map<number, HircObj>();
  const events: number[] = [];
  let o = 0;
  let hirc = -1;
  while (o + 8 <= blob.length) {
    const t = tag(blob, o);
    const sz = dv.getUint32(o + 4, true);
    if (t === 'HIRC') {
      hirc = o + 8;
      break;
    }
    o += 8 + sz;
  }
  if (hirc < 0) return undefined;
  const count = dv.getUint32(hirc, true);
  let p = hirc + 4;
  for (let i = 0; i < count && p + 5 <= blob.length; i++) {
    const type = blob[p];
    const size = dv.getUint32(p + 1, true);
    const id = dv.getUint32(p + 5, true);
    objects.set(id, { type, start: p + 5, size });
    if (type === 0x04) events.push(id);
    p += 5 + size;
  }
  const parentOf = (s: number): number | undefined => {
    let q = s;
    const nFx = blob[q + 1];
    q += 2 + (nFx ? 1 + nFx * 6 : 0);
    const nMeta = blob[q + 1];
    q += 2 + nMeta * 6;
    return q + 8 <= blob.length ? dv.getUint32(q + 4, true) : undefined;
  };
  const children = new Map<number, number[]>();
  const sounds = new Map<number, { pluginId: number; sourceId: number; stream: number }>();
  for (const [id, ob] of objects) {
    let base: number | undefined;
    if (ob.type === 0x02) {
      const s = ob.start + 4;
      const pluginId = dv.getUint32(s, true);
      const stream = blob[s + 4];
      const sourceId = dv.getUint32(s + 5, true);
      sounds.set(id, { pluginId, sourceId, stream });
      base = s + 18;
      if ((pluginId & 0xf) === 2) base += 4 + dv.getUint32(base, true);
    } else if (ob.type === 0x05 || ob.type === 0x06 || ob.type === 0x07 || ob.type === 0x09)
      base = ob.start + 4;
    if (base === undefined) continue;
    const parent = parentOf(base);
    if (parent === undefined || !objects.has(parent)) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }
  const playTargets = (ev: number): number[] => {
    const e = objects.get(ev);
    if (!e) return [];
    let q = e.start + 4;
    let n = 0;
    let b: number;
    do {
      b = blob[q++];
      n = (n << 7) | (b & 0x7f);
    } while (b & 0x80);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = objects.get(dv.getUint32(q + i * 4, true));
      if (a?.type !== 0x03) continue;
      if (dv.getUint16(a.start + 4, true) === 0x0403) out.push(dv.getUint32(a.start + 6, true));
    }
    return out;
  };
  // FxCustom (gunfire) objects: id == sound sourceID → wav name + PLUG media ids
  const fxCustom = new Map<number, { name: string; media: number[] }>();
  for (const [id, ob] of objects) {
    if (ob.type !== 0x11) continue;
    const end = ob.start + ob.size;
    const at = find(blob, 'S_W_', ob.start, end);
    if (at < 0) continue;
    let z = at;
    while (z < end && blob[z] !== 0) z++;
    const name = new TextDecoder().decode(blob.subarray(at, z));
    const n = blob[z + 1];
    const media: number[] = [];
    for (let k = 0; k < n && k < 8; k++) media.push(dv.getUint32(z + 2 + k * 5 + 1, true));
    fxCustom.set(id, { name, media });
  }
  return { objects, events, children, sounds, playTargets, fxCustom };
}

async function probeInstall() {
  const forge = await openForge({
    gameDir: env.gameDir,
    indexPath: env.forgeIndex,
    oodlePath: env.oodleDll,
    refresh: false,
    cacheBytes: 64 << 20,
  });
  const banks = new Map<number, { blob: Uint8Array; lang: number }>();
  const media = new Map<number, ProbeMedia>();
  const forges = forge.index.forges
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => /_soundbank(_en-us)?\.forge$/i.test(f.name))
    .sort((a, b) => a.f.mtimeMs - b.f.mtimeMs); // newest last → overrides
  for (const { i } of forges) {
    for (const entry of forge.index.entriesOfForge(i)) {
      const loc = forge.index.location(entry);
      const r = forge.reader.read(forge.index.uidAt(entry), loc);
      if (!r || r.payload.length < 20) continue;
      const dv = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength);
      const cls = dv.getUint32(0, true);
      if (cls === CLASS_BANK) {
        const at = find(r.payload, 'BKHD', 0, Math.min(r.payload.length, 64));
        if (at < 0) continue;
        const blob = r.payload.slice(at);
        const bdv = new DataView(blob.buffer);
        const id = bdv.getUint32(12, true);
        const lang = bdv.getUint32(16, true);
        const prev = banks.get(id);
        if (!prev || lang === LANG_SFX || prev.lang !== LANG_SFX) banks.set(id, { blob, lang });
      } else if (cls === CLASS_MEDIA) {
        const mid = dv.getUint32(4, true);
        const m = probeMedia(r.payload.subarray(16), mid);
        if (m) media.set(mid, m);
      }
    }
  }
  forge.close();
  return { banks, media };
}

function probeProvider(p: Awaited<ReturnType<typeof probeInstall>>): SoundMapProvider {
  return {
    listBanks: () => [...p.banks.keys()].map((id) => ({ id })),
    loadBank: async (id): Promise<SoundBankInfo | undefined> => {
      const b = p.banks.get(id);
      const h = b ? probeBank(b.blob) : undefined;
      if (!h) return undefined;
      const kindOf = (t: number | undefined): ContainerKind =>
        t === 0x05 ? 'random' : t === 0x06 ? 'switch' : t === 0x09 ? 'layer' : 'group';
      const leaves = (
        id: number,
        path: { id: number; kind: ContainerKind }[],
        out: SoundVoiceInfo[],
        depth = 0,
      ) => {
        if (depth > 12 || out.length > 4000) return;
        const s = h.sounds.get(id);
        if (s) {
          const fx = s.pluginId === GUNFIRE_PLUGIN_ID ? h.fxCustom.get(s.sourceId) : undefined;
          const mid = fx?.media.find((m) => p.media.get(m)?.samples) ?? fx?.media[0] ?? s.sourceId;
          const m = p.media.get(mid);
          const v: SoundVoiceInfo = {
            mediaId: mid,
            kind: m?.kind ?? (fx ? 'plug' : 'vorbis'),
            channels: m?.channels ?? 1,
            gainDb: 0,
            pitchCents: 0,
            delayMs: 0,
            loop: false,
            path,
          };
          if (m?.samples && m.rate) v.durationSec = m.samples / m.rate;
          if (s.pluginId === GUNFIRE_PLUGIN_ID) v.plugin = { id: s.pluginId, name: fx?.name };
          out.push(v);
          return;
        }
        const t = h.objects.get(id)?.type;
        for (const c of h.children.get(id) ?? [])
          leaves(c, [...path, { id, kind: kindOf(t) }], out, depth + 1);
      };
      return {
        id,
        events: h.events.map((e) => {
          const voices: SoundVoiceInfo[] = [];
          for (const t of h.playTargets(e)) leaves(t, [], voices);
          return { id: e, voices };
        }),
      };
    },
    plugInfo: async (id) => p.media.get(id)?.plug,
  };
}

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)(
  'soundmap on the real install (probe)',
  () => {
    it('classifies the weapon banks by name and by structure', { timeout: 900_000 }, async () => {
      const t0 = performance.now();
      const install = await probeInstall();
      const names = knownNames();
      const ww = process.env.R6_WWNAMES;
      if (ww && fs.existsSync(ww))
        for (const [k, v] of parseNameList(fs.readFileSync(ww, 'utf8'))) names.set(k, v);
      const present = [...install.banks.keys()];
      const presentNames = present.map((id) => names.get(id)).filter((n): n is string => !!n);
      const curated = weaponEntries();
      const curatedPresent = curated.filter((w) => install.banks.has(w.bankId));
      const plugs = [...install.media.values()].filter((m) => m.kind === 'plug');
      const provider = probeProvider(install);
      const dump = process.env.R6_SOUNDMAP_DUMP;
      if (dump)
        for (const id of present.filter((x) => names.get(x)?.includes(dump))) {
          const b = await provider.loadBank(id);
          for (const e of b?.events ?? [])
            console.log(
              names.get(id),
              e.id.toString(16),
              e.voices
                .slice(0, 12)
                .map(
                  (v) =>
                    `${v.kind}/${v.channels}ch/${(v.durationSec ?? 0).toFixed(2)}s/${v.path?.map((c) => c.kind[0]).join('') ?? ''}${v.plugin ? `/${v.plugin.name}` : ''}`,
                )
                .join(' '),
              e.voices.length,
            );
        }
      const map = await buildSoundMapFrom(provider, { names });
      const s = map.stats;
      const summary = {
        ms: Math.round(performance.now() - t0),
        banks: install.banks.size,
        media: install.media.size,
        plugs: plugs.length,
        plugsWithSlices: plugs.filter((m) => (m.plug?.slices.length ?? 0) > 1).length,
        namedBanks: presentNames.length,
        curatedWeaponBanksPresent: `${curatedPresent.length}/${curated.length}`,
        missingCurated: curated.filter((w) => !install.banks.has(w.bankId)).map((w) => w.bankName),
        weaponBanksByName: classifyBankNames(presentNames.filter((n) => parseWeaponBankName(n))),
        stats: s,
        cadenceRpm: Object.fromEntries(
          Object.values(map.weapons)
            .filter((w) => w.cadence)
            .map((w) => [w.weaponKey, Math.round(60 / (w.cadence as number))]),
        ),
        categories: Object.fromEntries(Object.entries(map.categories).map(([k, v]) => [k, v?.[0]])),
        namedFound: Object.values(map.recipes).filter((r) => r.source?.rule === 'named').length,
        namedMissing: Object.entries(NAMED_RULES).flatMap(([cat, list]) =>
          (list ?? [])
            .filter((n) => !Object.values(map.recipes).some((r) => r.source?.eventName === n))
            .map((n) => `${cat}:${n}`),
        ),
      };
      const out = path.join(scratchDir('17'), 'real-probe.json');
      fs.writeFileSync(out, JSON.stringify(summary, null, 1));
      console.log(JSON.stringify({ ...summary, cadenceRpm: undefined, categories: undefined }, null, 1));
      console.log(`→ ${out}`);
      expect(curatedPresent.length).toBeGreaterThanOrEqual(120);
      // sound.md §7: ≥ 119 weapon banks classified (the 4 left are skins)
      expect(s?.weaponBanks.classified ?? 0).toBeGreaterThanOrEqual(119);
    });
  },
);
