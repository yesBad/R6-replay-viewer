import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { JobContext, MediaIndex, WwiseBank, WwiseVoice } from '../../contracts';
import type { Forge } from '../../core/forge';
import { GUNFIRE_PLUGIN_ID } from './classify';
import { fnv1Lower } from './fnv';
import {
  asVariantList,
  attenuationMaxDistance,
  containerKind,
  createForgeProvider,
  extractBankBlob,
  lpfToHz,
  randRange,
  readSoundTags,
  rtpcWithInputs,
  SOUND_TAGS_FILE,
  scanGunfireNames,
  soundTagFiles,
  USER_SOUND_TAGS_FILE,
} from './forgeProvider';
import { voiceToLayer } from './variants';

// Stand-ins for units 15/16 (their real implementations are built in parallel).
const fx = vi.hoisted(() => ({
  banks: new Map<number, WwiseBank>(),
  voices: new Map<number, WwiseVoice[]>(),
  variants: new Map<number, unknown>(),
  scopes: [] as unknown[],
}));
// unit 16's merged API: resolveEvent/eventVariants take `{ bankId }`, voices carry augmented fields
vi.mock('../wwise', () => ({
  parseBank: (bytes: Uint8Array) => {
    const id = new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true);
    return fx.banks.get(id);
  },
  resolveEvent: (_banks: Map<number, WwiseBank>, id: number, opts?: unknown) => {
    fx.scopes.push(opts);
    return fx.voices.get(id) ?? [];
  },
  eventVariants: (_banks: Map<number, WwiseBank>, id: number) => fx.variants.get(id),
  loadNames: () => new Map(),
}));
vi.mock('../codecs', () => ({
  plugToPlayable: async (_b: Uint8Array, mediaId: number) => ({
    audio: { mime: 'audio/wav', bytes: new Uint8Array(0), channels: 1, rate: 48000 },
    info: {
      mediaId,
      channels: 1,
      rate: 48000,
      samples: 9600,
      slices: [{ start: 0, end: 3200, kind: 'shot' }],
    },
  }),
}));

const enc = new TextEncoder();

/** Bank resource payload: u32 class, u32 id, u32 0, u32 blobLen, blob("BKHD" u32 size u32 version u32 id …). */
function bankPayload(bankId: number, extra = 24): Uint8Array {
  const blob = new Uint8Array(16 + extra);
  const dv = new DataView(blob.buffer);
  blob.set(enc.encode('BKHD'), 0);
  dv.setUint32(4, 8 + extra, true);
  dv.setUint32(8, 154, true);
  dv.setUint32(12, bankId, true);
  const out = new Uint8Array(16 + blob.length + 7);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, 0x82688e42, true);
  odv.setUint32(4, bankId, true);
  odv.setUint32(12, blob.length, true);
  out.set(blob, 16);
  return out;
}

/** FxCustom object bytes with a gunfire wav name + media ids (sound.md §2.3). */
function fxCustom(name: string, mediaIds: number[]): Uint8Array {
  const nm = enc.encode(`${name}\0`);
  const out = new Uint8Array(12 + 4 + nm.length + 1 + mediaIds.length * 5);
  const dv = new DataView(out.buffer);
  dv.setUint32(4, GUNFIRE_PLUGIN_ID, true);
  out.set(nm, 16);
  let o = 16 + nm.length;
  out[o++] = mediaIds.length;
  for (const [i, m] of mediaIds.entries()) {
    out[o] = i;
    dv.setUint32(o + 1, m, true);
    o += 5;
  }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-soundmap-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('forge provider helpers', () => {
  it('reads eventVariants shapes and attenuation distances defensively', () => {
    const v = { mediaId: 1 };
    expect(asVariantList([[v], [v, v]]).variants).toHaveLength(2);
    expect(asVariantList({ variants: [{ layers: [v] }, [{ nope: 1 }]], pick: 'sequence' })).toEqual({
      variants: [[v], []],
      pick: 'sequence',
    });
    expect(asVariantList(undefined).variants).toEqual([]);
    expect(attenuationMaxDistance(80)).toBe(80);
    expect(attenuationMaxDistance({ maxRadius: 35 })).toBe(35);
    expect(
      attenuationMaxDistance({
        curve: [
          [0, 0],
          [60, -96],
        ],
      }),
    ).toBe(60);
    expect(attenuationMaxDistance({ points: [{ x: 10 }, { x: 25 }] })).toBe(25);
    expect(attenuationMaxDistance({})).toBeUndefined();
  });

  it('finds the bank blob after the resource header', () => {
    const p = bankPayload(0x1234);
    const blob = extractBankBlob(p);
    expect(blob?.length).toBe(40);
    expect(new TextDecoder().decode(blob?.subarray(0, 4))).toBe('BKHD');
    expect(extractBankBlob(new Uint8Array(64))).toBeUndefined();
  });

  it('reads gunfire plugin names from FxCustom objects', () => {
    const a = fxCustom('S_W_NPC_Shot_Assault_AK12.L.wav', [0x2b14f8df]);
    const b = fxCustom('S_W_Player_Shot_Assault_AK12_Sil.L.wav', [7, 8]);
    const bytes = new Uint8Array(a.length + b.length + 10);
    bytes.set(a, 3);
    bytes.set(b, 3 + a.length + 4);
    const names = scanGunfireNames({
      bytes,
      objects: new Map([
        [1, { type: 0x11, offset: 3, size: a.length }],
        [2, { type: 0x11, offset: 3 + a.length + 4, size: b.length }],
        [3, { type: 0x02, offset: 0, size: 3 }],
      ]),
    });
    expect(names.get(0x2b14f8df)).toBe('S_W_NPC_Shot_Assault_AK12.L.wav');
    expect(names.get(8)).toBe('S_W_Player_Shot_Assault_AK12_Sil.L.wav');
    expect(names.size).toBe(3);
  });

  it('maps HIRC types and LPF values', () => {
    expect(containerKind(0x05)).toBe('random');
    expect(containerKind(0x06)).toBe('switch');
    expect(containerKind(0x09)).toBe('layer');
    expect(containerKind(0x07)).toBe('group');
    expect(lpfToHz(0)).toBeUndefined();
    expect(lpfToHz(10)).toBe(10000);
    expect(lpfToHz(100)).toBe(20);
  });

  it('unit 131: names the game parameters the viewer drives', () => {
    const vel = fnv1Lower('GP_S_G_GDrone_Velocity');
    const out = rtpcWithInputs([
      {
        gp: vel,
        param: 'blend',
        points: [
          [0, 1],
          [30, 0],
        ],
      },
      {
        gp: 686111808,
        param: 'volume',
        points: [
          [0, 0],
          [1, 1],
        ],
        step: true,
      },
    ]);
    expect(out).toEqual([
      {
        gp: vel,
        input: 'drone.velocity',
        param: 'blend',
        points: [
          [0, 1],
          [30, 0],
        ],
      },
      {
        gp: 686111808,
        input: 'view.firstPerson',
        param: 'volume',
        points: [
          [0, 0],
          [1, 1],
        ],
        step: true,
      },
    ]);
    const rpm = rtpcWithInputs([{ gp: fnv1Lower('GP_S_G_GDrone_RPM'), param: 'pitch', points: [[0, 0]] }]);
    expect(rpm[0].input).toBe('drone.rpm');
  });

  it('unit 148: carries the game parameter defaults (non-zero only)', () => {
    const curve = (gp: number) => ({ gp, param: 'volume' as const, points: [[0, 1]] as [number, number][] });
    const out = rtpcWithInputs(
      [curve(1), curve(2), curve(3)],
      new Map([
        [1, 50],
        [2, 0],
      ]),
    );
    expect(out.map((c) => c.default)).toEqual([50, undefined, undefined]);
  });

  it('unit 148: recipe layers carry the voice randomizer ranges', () => {
    const v = {
      mediaId: 7,
      kind: 'vorbis' as const,
      channels: 1,
      gainDb: -3,
      pitchCents: 0,
      delayMs: 0,
      loop: false,
    };
    expect(voiceToLayer(v)).not.toHaveProperty('pitchRandCents');
    expect(voiceToLayer({ ...v, gainRandDb: [-6, 0], pitchRandCents: [-75, 75] })).toMatchObject({
      gainRandDb: [-6, 0],
      pitchRandCents: [-75, 75],
    });
  });

  it('unit 148: randomizer ranges are ordered, rounded and dropped when empty', () => {
    expect(randRange([0, 0])).toBeUndefined();
    expect(randRange(undefined)).toBeUndefined();
    expect(randRange([3, -3])).toEqual([-3, 3]);
    expect(randRange([-75.004, 75])).toEqual([-75, 75]);
    expect(randRange(5)).toBeUndefined();
  });
});

describe('createForgeProvider (units 14/15/16 via signatures)', () => {
  const ak = fnv1Lower('BNK_S_W_Assault_AK12');
  const fire = fnv1Lower('ak_fire');
  const single = fnv1Lower('ak_single');
  const supp = fnv1Lower('ak_supp');
  const fxObj = fxCustom('S_W_NPC_Shot_Assault_AK12.L.wav', [555]);
  fx.banks.set(ak, {
    id: ak,
    version: 154,
    objects: new Map([
      [10, { type: 0x05, offset: 0, size: 10 }],
      [11, { type: 0x02, offset: 0, size: 10 }],
      [12, { type: 0x11, offset: 0, size: fxObj.length }],
    ]),
    events: [fire, single, supp],
    bytes: fxObj,
  });
  // AK-12-like suppressed shot: a random choice of 2 PCM, each layered with a PLUG (sound.md / unit 16)
  const streamed = {
    mediaId: 9001,
    cacheId: 2,
    source: 'stream',
    gainDb: 0,
    pitchCents: 0,
    loop: false,
    delayMs: 0,
  };
  const pcm1 = { mediaId: 1, source: 'inmemory', gainDb: 0, pitchCents: 0, loop: false, delayMs: 0 };
  const plug = {
    mediaId: 555,
    source: 'plugin',
    pluginId: GUNFIRE_PLUGIN_ID,
    pluginName: 'S_W_NPC_Shot_Assault_AK12_Sil.L.wav',
    attenuation: { maxDistance: 80 },
    gainDb: 3,
    pitchCents: 0,
    loop: false,
    delayMs: 0,
  };
  const empty = { ...plug, mediaId: 0 };
  fx.voices.set(supp, [pcm1, streamed, plug, empty] as WwiseVoice[]);
  fx.variants.set(supp, { variants: [[pcm1, plug, empty], { voices: [streamed, plug] }], pick: 'random' });
  fx.voices.set(fire, [
    {
      mediaId: 555,
      source: 'plugin',
      pluginId: GUNFIRE_PLUGIN_ID,
      gainDb: 0,
      pitchCents: 0,
      loop: false,
      delayMs: 0,
    },
  ]);
  fx.voices.set(single, [
    {
      mediaId: 1,
      source: 'inmemory',
      gainDb: -2,
      pitchCents: 0,
      loop: false,
      delayMs: 0,
      lpf: 10,
      path: [10, 11],
    },
    { mediaId: 2, source: 'inmemory', gainDb: -2, pitchCents: 50, loop: false, delayMs: 0, path: [10, 11] },
  ]);
  const media: MediaIndex = {
    version: 1,
    builtAt: '',
    banks: [
      { id: ak, uid: '4096', forge: 'a.forge', size: 64 },
      { id: ak, uid: '9999', forge: 'dup.forge', size: 64 },
      { id: 77, uid: '77', forge: 'a.forge', size: 64, name: 'BNK_Custom' },
    ],
    media: [
      {
        id: 1,
        kind: 'pcm',
        source: 'inmemory',
        forge: 'a',
        resourceUid: '1',
        offset: 0,
        length: 10,
        channels: 1,
        rate: 48000,
        samples: 24000,
      },
      {
        id: 2,
        kind: 'pcm',
        source: 'inmemory',
        forge: 'a',
        resourceUid: '2',
        offset: 0,
        length: 10,
        channels: 1,
        rate: 48000,
        samples: 12000,
      },
      {
        id: 555,
        kind: 'plug',
        source: 'inmemory',
        forge: 'a',
        resourceUid: '3',
        offset: 0,
        length: 10,
        channels: 1,
        rate: 48000,
      },
    ],
    stats: { banks: 2, inMemory: 3, riff: 0, streamedResolved: 0, streamedTotal: 0 },
  };
  const read = (uid: bigint | string | number) =>
    String(uid) === '4096' ? { payload: bankPayload(ak) } : { payload: new Uint8Array(16) };
  // unit 14's readMediaBytes reads through the index + reader (located by forge name)
  const forge = {
    read,
    index: { locations: () => [] },
    reader: { read: (uid: bigint) => read(uid), locate: () => undefined },
  } as unknown as Forge;
  fs.mkdirSync(path.join(tmp, 'sound'), { recursive: true });
  fs.writeFileSync(path.join(tmp, SOUND_TAGS_FILE), JSON.stringify({ 'event:1': { category: 'ui.click' } }));
  const logs: string[] = [];
  const ctx = {
    forge,
    cacheDir: tmp,
    jobId: 't',
    kind: 'sound',
    textureTier: 0,
    progress: () => undefined,
    log: (m: string) => logs.push(m),
  } as JobContext;

  it('lists banks once, named via FNV-1 or the index', () => {
    const p = createForgeProvider(ctx, media, { names: new Map([[ak, 'BNK_S_W_Assault_AK12']]) });
    expect(p.listBanks()).toEqual([
      { id: ak, name: 'BNK_S_W_Assault_AK12' },
      { id: 77, name: 'BNK_Custom' },
    ]);
  });

  it('resolves events into voices with media info, container kinds and plugin names', async () => {
    const p = createForgeProvider(ctx, media);
    const b = await p.loadBank(ak);
    expect(b?.events.map((e) => e.id)).toEqual([fire, single, supp]);
    const [f, s] = b?.events ?? [];
    expect(f.variants).toBeUndefined(); // eventVariants gave nothing: container expansion applies
    expect(f.voices[0]).toMatchObject({
      kind: 'plug',
      channels: 1,
      plugin: { id: GUNFIRE_PLUGIN_ID, name: 'S_W_NPC_Shot_Assault_AK12.L.wav' },
    });
    expect(s.voices[0]).toMatchObject({ durationSec: 0.5, lpfHz: 10000, path: [{ id: 10, kind: 'random' }] });
    expect(await p.loadBank(77)).toBeUndefined();
    expect(await p.plugInfo(555)).toMatchObject({ mediaId: 555, slices: [{ kind: 'shot' }] });
    expect(p.media?.(2)).toEqual({ kind: 'pcm', channels: 1, durationSec: 0.25 });
    expect(p.tags?.()).toEqual({ 'event:1': { category: 'ui.click' } });
  });

  it('scopes resolution to the bank and takes alternatives, cacheId media and attenuation from the model', async () => {
    fx.scopes.length = 0;
    const p = createForgeProvider(ctx, media);
    const b = await p.loadBank(ak);
    expect(fx.scopes.length).toBeGreaterThan(0);
    expect(fx.scopes.every((s) => (s as { bankId?: number })?.bankId === ak)).toBe(true);
    const e = b?.events.find((x) => x.id === supp);
    // the media-less PLUG voice is dropped; the streamed voice is found by its cacheId
    expect(e?.voices.map((v) => v.mediaId)).toEqual([1, 2, 555]);
    expect(e?.pick).toBe('random');
    expect(e?.variants?.map((v) => v.map((x) => x.mediaId))).toEqual([
      [1, 555],
      [2, 555],
    ]);
    const pl = e?.variants?.[0][1];
    expect(pl).toMatchObject({ kind: 'plug', maxDistance: 80, gainDb: 3 });
    expect(pl?.plugin?.name).toBe('S_W_NPC_Shot_Assault_AK12_Sil.L.wav');
  });

  it("merges main's <userData>/sound-tags.json over the cache tags (record or { tags } wrapper)", () => {
    const userData = path.join(tmp, 'ud');
    const assets = path.join(userData, 'assets');
    fs.mkdirSync(path.join(assets, 'sound'), { recursive: true });
    fs.writeFileSync(
      path.join(assets, SOUND_TAGS_FILE),
      JSON.stringify({ 'event:1': { category: 'ui.click' }, 'event:2': { category: 'ui.back' } }),
    );
    fs.writeFileSync(
      path.join(userData, USER_SOUND_TAGS_FILE),
      JSON.stringify({ tags: { 'event:1': { category: 'ui.hover', note: 'x' }, 'event:2': null } }),
    );
    expect(soundTagFiles(assets)).toEqual([
      path.join(assets, SOUND_TAGS_FILE),
      path.join(userData, USER_SOUND_TAGS_FILE),
    ]);
    // a custom cache dir has no known userData parent
    expect(soundTagFiles(tmp)).toEqual([path.join(tmp, SOUND_TAGS_FILE)]);
    const p = createForgeProvider({ ...ctx, cacheDir: assets }, media);
    expect(p.tags?.()).toEqual({ 'event:1': { category: 'ui.hover', note: 'x' }, 'event:2': null });
    const extra = path.join(tmp, 'extra-tags.json');
    fs.writeFileSync(extra, JSON.stringify({ 'media:9': { category: 'ui.click' }, bad: 3 }));
    expect(readSoundTags([extra, path.join(tmp, 'missing.json')])).toEqual({
      'media:9': { category: 'ui.click' },
    });
  });
});
