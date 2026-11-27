import { describe, expect, it } from 'vitest';
import { checkBank, getObject, LANGUAGE_SFX, parseBank, parseBankOrThrow } from './bank';
import {
  type ActionObject,
  type ActorMixerObject,
  type AttenuationObject,
  type BusObject,
  type EventObject,
  type FxObject,
  HIRC,
  HircSizeError,
  type LayerObject,
  type ModulatorObject,
  type MusicRanSeqObject,
  type MusicSegmentObject,
  type MusicSwitchObject,
  type MusicTrackObject,
  type OpaqueObject,
  PLUGIN,
  PROP,
  parseHircObject,
  propF32,
  propU32,
  type RanSeqObject,
  type SoundObject,
  type SwitchObject,
} from './hirc';
import { BinReader, BinWriter, HircRangeError } from './reader';
import { BankBuilder, gunfireParams } from './synth';

const NODE = {
  parentId: 900,
  busId: 901,
  props: { [PROP.Volume]: -3, [PROP.Pitch]: 120, [PROP.AttenuationID]: 555, [PROP.Loop]: 0 },
  ranged: { [PROP.Volume]: [-2, 1] as [number, number] },
  fx: [{ index: 0, fxId: 77, bits: 1 }],
  meta: [{ index: 1, fxId: 78 }],
  positioning: {
    overrideParent: true,
    listenerRouting: true,
    positionType: 1,
    automation: { vertices: 2, items: 1 },
  },
  aux: { ids: [1, 2, 3, 4] as [number, number, number, number], reflections: 9 },
  states: {
    props: [{ propId: 8, accumType: 2, inDb: 1 }],
    groups: [{ groupId: 4000, states: [{ stateId: 4001, props: { 8: -108, 13: 4 } }, { stateId: 4002 }] }],
  },
  rtpcs: [
    {
      rtpcId: 5000,
      paramId: 300,
      points: [
        [0, 0],
        [1, -1, 9],
      ] as [number, number, number?][],
    },
  ],
};

function one<T>(b: BankBuilder, id: number): T {
  const bank = parseBank(b.build());
  if (!bank) throw new Error('no bank');
  const c = checkBank(bank);
  expect(c.mismatches).toEqual([]);
  return getObject(bank, id) as T;
}

describe('BinReader', () => {
  it('reads Wwise varints (MSB group first) and round-trips them', () => {
    for (const v of [0, 1, 127, 128, 300, 16383, 16384, 2_000_000]) {
      const w = new BinWriter().var(v).finish();
      expect(new BinReader(w).var()).toBe(v);
    }
    expect(new BinReader(Uint8Array.of(0x81, 0x00)).var()).toBe(128);
  });

  it('throws on reads past the bound', () => {
    const r = new BinReader(Uint8Array.of(1, 2, 3), 0, 2);
    expect(r.u16()).toBe(0x0201);
    expect(() => r.u8()).toThrow(HircRangeError);
    expect(() => new BinReader(new Uint8Array(4)).list(10, 4, () => 0)).toThrow(HircRangeError);
  });
});

describe('HIRC v154 objects (synthetic, strict size)', () => {
  it('Sound: in-memory codec source + full NodeBase (fx, meta, positioning automation, aux, states, RTPC)', () => {
    const s = one<SoundObject>(
      new BankBuilder(1).sound(10, {
        source: {
          pluginId: PLUGIN.Vorbis,
          sourceId: 777,
          cacheId: 0xabcdef01,
          inMemSize: 1234,
          streamType: 0,
        },
        node: NODE,
      }),
      10,
    );
    expect(s.type).toBe(HIRC.Sound);
    expect(s.source).toMatchObject({
      pluginId: PLUGIN.Vorbis,
      sourceId: 777,
      cacheId: 0xabcdef01,
      inMemSize: 1234,
    });
    expect(s.node.parentId).toBe(900);
    expect(s.node.busId).toBe(901);
    expect(propF32(s.node.props, PROP.Volume)).toBe(-3);
    expect(propF32(s.node.props, PROP.Pitch)).toBe(120);
    expect(propU32(s.node.props, PROP.AttenuationID)).toBe(555);
    expect(propU32(s.node.props, PROP.Loop)).toBe(0);
    expect(s.node.ranged[PROP.Volume]).toEqual([-2, 1]);
    expect(s.node.fx).toEqual([{ index: 0, fxId: 77, bits: 1 }]);
    expect(s.node.meta).toEqual([{ index: 1, fxId: 78, bits: 0 }]);
    expect(s.node.positioning).toMatchObject({
      overrideParent: true,
      positionType: 1,
      attenuationEnabled: true,
    });
    expect(s.node.positioning.automation).toMatchObject({ vertices: 2, playlistItems: 1 });
    expect(s.node.aux.auxIds).toEqual([1, 2, 3, 4]);
    expect(s.node.aux.reflectionsAuxBus).toBe(9);
    expect(s.node.states.groups[0].states[0].props).toEqual({ 8: -108, 13: 4 });
    expect(s.node.states.groups[0].states[1].props).toEqual({});
    expect(s.node.rtpcs[0]).toMatchObject({ rtpcId: 5000, paramId: 300 });
    expect(s.node.rtpcs[0].points[1]).toEqual({ from: 1, to: -1, interp: 9 });
  });

  it('Sound: streamed source and source plugin with inline params (PLUG 0x03200802)', () => {
    const b = new BankBuilder(1)
      .sound(11, { source: { pluginId: PLUGIN.Pcm, sourceId: 5, cacheId: 6, streamType: 2 } })
      .sound(12, { source: { pluginId: PLUGIN.UbiGunfire, sourceId: 13, params: Uint8Array.of(1, 2, 3) } });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    const st = getObject(bank, 11) as SoundObject;
    expect(st.source.streamType).toBe(2);
    expect(st.source.params).toBeUndefined();
    const pl = getObject(bank, 12) as SoundObject;
    expect(pl.source.params?.size).toBe(3);
    expect([...bank.bytes.subarray(pl.source.params?.offset, (pl.source.params?.offset ?? 0) + 3)]).toEqual([
      1, 2, 3,
    ]);
  });

  it('Event: varint action count (0, 1 and 200 actions)', () => {
    const many = Array.from({ length: 200 }, (_, i) => 1000 + i);
    const b = new BankBuilder(1).event(1, []).event(2, [42]).event(3, many);
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    expect((getObject(bank, 1) as EventObject).actions).toEqual([]);
    expect((getObject(bank, 2) as EventObject).actions).toEqual([42]);
    expect((getObject(bank, 3) as EventObject).actions).toEqual(many);
    expect(bank.events).toEqual([1, 2, 3]);
  });

  it('Action: play, stop/pause/resume, mute, set-prop, set state/switch, game parameter, seek, bypass', () => {
    const b = new BankBuilder(1)
      .action(1, { actionType: 0x0403, targetId: 10, bankId: 99, props: { [PROP.DelayTime]: 250 } })
      .action(2, {
        actionType: 0x0103,
        targetId: 10,
        exceptions: [{ id: 7, isBus: 1 }],
        props: { [PROP.TransitionTime]: 100 },
      })
      .action(3, { actionType: 0x0202, targetId: 10 })
      .action(4, { actionType: 0x0302, targetId: 10 })
      .action(5, { actionType: 0x0602, targetId: 10 })
      .action(6, { actionType: 0x0a03, targetId: 10, value: { meaning: 1, base: -6, min: -1, max: 1 } })
      .action(7, { actionType: 0x1204, targetId: 0, groupId: 70, stateId: 71 })
      .action(8, { actionType: 0x1901, targetId: 0, groupId: 80, stateId: 81 })
      .action(9, { actionType: 0x1302, targetId: 90, value: { base: 0.5 } })
      .action(10, { actionType: 0x1e03, targetId: 10, value: { meaning: 1, base: 0.25 } })
      .action(11, { actionType: 0x1a03, targetId: 10 })
      .action(12, { actionType: 0x2103, targetId: 10 })
      .action(13, { actionType: 0x3003, targetId: 10, value: { base: 20 } });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    const a = (id: number) => getObject(bank, id) as ActionObject;
    expect(a(1)).toMatchObject({ actionType: 0x0403, targetId: 10, bankId: 99, bankType: 0 });
    expect(propU32(a(1).props, PROP.DelayTime)).toBe(250);
    expect(a(2).exceptions).toEqual([{ id: 7, isBus: 1 }]);
    expect(a(6).value).toEqual({ meaning: 1, base: -6, min: -1, max: 1 });
    expect(a(7)).toMatchObject({ groupId: 70, stateId: 71 });
    expect(a(8)).toMatchObject({ groupId: 80, stateId: 81 });
    expect(a(9).value?.base).toBe(0.5);
    expect(a(10).value?.base).toBe(0.25);
    expect(a(11).size).toBe(13);
  });

  it('RanSeqCntr: playlist with weights, mode and loop fields', () => {
    const r = one<RanSeqObject>(
      new BankBuilder(1).ranSeq(5, {
        node: { parentId: 1 },
        children: [6, 7],
        playlist: [
          { id: 6, weight: 70000 },
          { id: 7, weight: 30000 },
        ],
        mode: 0,
        randomMode: 1,
        loopCount: 0,
        bits: 0x08,
      }),
      5,
    );
    expect(r).toMatchObject({ mode: 0, randomMode: 1, loopCount: 0, bits: 0x08, children: [6, 7] });
    expect(r.playlist).toEqual([
      { id: 6, weight: 70000 },
      { id: 7, weight: 30000 },
    ]);
    expect(r.transitionTime).toBe(1000);
  });

  it('SwitchCntr: group, default, packages and 13-byte per-child params', () => {
    const s = one<SwitchObject>(
      new BankBuilder(1).switchCntr(6, {
        groupId: 60,
        defaultSwitch: 61,
        children: [7, 8],
        packages: [
          { switchId: 61, nodes: [7] },
          { switchId: 62, nodes: [8] },
        ],
        params: [{ nodeId: 7, bits: 1, fadeOut: 10, fadeIn: 20 }, { nodeId: 8 }],
      }),
      6,
    );
    expect(s).toMatchObject({ groupId: 60, defaultSwitch: 61, children: [7, 8] });
    expect(s.packages[1]).toEqual({ switchId: 62, nodes: [8] });
    expect(s.params[0]).toEqual({ nodeId: 7, bits: 1, fadeOut: 10, fadeIn: 20 });
  });

  it('ActorMixer and LayerCntr (layers with RTPC-curve child associations)', () => {
    const b = new BankBuilder(1)
      .actorMixer(7, { node: { props: { [PROP.Volume]: -1 } }, children: [9] })
      .layer(9, {
        children: [10, 11],
        layers: [
          {
            layerId: 1,
            rtpcId: 33,
            assoc: [
              {
                childId: 10,
                points: [
                  [0, 0],
                  [100, 1],
                ],
              },
            ],
          },
        ],
      });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    expect((getObject(bank, 7) as ActorMixerObject).children).toEqual([9]);
    const l = getObject(bank, 9) as LayerObject;
    expect(l.children).toEqual([10, 11]);
    expect(l.layers[0]).toMatchObject({ layerId: 1, rtpcId: 33 });
    expect(l.layers[0].assoc[0].points).toHaveLength(2);
  });

  it('Bus and AuxBus: device (master), ducks, fx slots, metadata, RTPC, states', () => {
    const b = new BankBuilder(1)
      .bus(20, {
        overrideBusId: 0,
        device: 0xdead,
        props: { [PROP.Volume]: 100 },
        positioning: { overrideParent: true },
        ducks: [{ busId: 21, volume: -18 }],
        fx: [
          { index: 0, fxId: 5 },
          { index: 1, fxId: 6, bits: 1 },
        ],
        rtpcs: [{ rtpcId: 1, paramId: 4, points: [[0, 0]] }],
      })
      .bus(21, { aux: true, overrideBusId: 20, meta: [{ index: 0, fxId: 9 }] });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    const m = getObject(bank, 20) as BusObject;
    expect(m).toMatchObject({ type: HIRC.Bus, overrideBusId: 0, deviceShareset: 0xdead, recoveryTime: 1000 });
    expect(m.ducks[0]).toMatchObject({ busId: 21, volume: -18, fadeOut: 100, fadeIn: 200 });
    expect(m.fx).toHaveLength(2);
    const aux = getObject(bank, 21) as BusObject;
    expect(aux).toMatchObject({ type: HIRC.AuxBus, overrideBusId: 20 });
    expect(aux.deviceShareset).toBeUndefined();
    expect(aux.meta).toEqual([{ index: 0, fxId: 9, bits: 0 }]);
  });

  it('Attenuation: cone, 19 curve slots, curves, RTPC', () => {
    const a = one<AttenuationObject>(
      new BankBuilder(1).attenuation(30, {
        cone: { inside: 90, outside: 270, outsideVolume: -6 },
        curveToUse: [0, 0, -1, 1, -1, 2, -1],
        curves: [
          {
            scaling: 2,
            points: [
              [0, 0],
              [10, -0.5],
              [40, -1],
            ],
          },
          {
            scaling: 0,
            points: [
              [0, 0],
              [40, 50],
            ],
          },
          {
            scaling: 0,
            points: [
              [0, 100],
              [40, 0],
            ],
          },
        ],
      }),
      30,
    );
    expect(a.cone).toMatchObject({ inside: 90, outside: 270, outsideVolume: -6 });
    expect(a.curveToUse).toHaveLength(19);
    expect(a.curveToUse.slice(0, 7)).toEqual([0, 0, -1, 1, -1, 2, -1]);
    expect(a.curveToUse[7]).toBe(-2);
    expect(a.curves[0].points[2]).toEqual({ from: 40, to: -1, interp: 4 });
  });

  it('FxCustom (gunfire wav name + media refs) and FxShareSet (prop values, states)', () => {
    const b = new BankBuilder(1)
      .fx(40, {
        pluginId: PLUGIN.UbiGunfire,
        params: gunfireParams('S_W_NPC_Shot_Test_Rifle.L.wav'),
        media: [{ index: 0, mediaId: 0x2b14f8df }],
      })
      .fx(41, {
        shareSet: true,
        pluginId: 0x00690003,
        params: Uint8Array.of(0, 0, 128, 63),
        states: { props: [{ propId: 1, accumType: 0, inDb: 0 }] },
        propValues: [{ propId: 200, value: 0.5 }],
      });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    const g = getObject(bank, 40) as FxObject;
    expect(g.wavName).toBe('S_W_NPC_Shot_Test_Rifle.L.wav');
    expect(g.media).toEqual([{ index: 0, mediaId: 0x2b14f8df }]);
    const s = getObject(bank, 41) as FxObject;
    expect(s.type).toBe(HIRC.FxShareSet);
    expect(s.propValues).toEqual([{ propId: 200, accum: 0, value: 0.5 }]);
    expect(s.states.props).toHaveLength(1);
  });

  it('MusicTrack: sources, flags byte, playlist, clip automation, switch track params', () => {
    const t = one<MusicTrackObject>(
      new BankBuilder(1).musicTrack(50, {
        sources: [
          { pluginId: PLUGIN.Vorbis, sourceId: 501, cacheId: 502, streamType: 1, inMemSize: 99 },
          { pluginId: PLUGIN.Vorbis, sourceId: 503, streamType: 2 },
        ],
        playlist: [
          { sourceId: 501, playAt: 0, duration: 19862 },
          { trackId: 1, sourceId: 503, playAt: 500 },
        ],
        clipAutomation: [
          {
            clipIndex: 0,
            autoType: 4,
            points: [
              [0, 1],
              [15, 0],
            ],
          },
        ],
        trackType: 3,
        switchParams: { groupId: 7, defaultSwitch: 8, assoc: [8, 9] },
      }),
      50,
    );
    expect(t.sources.map((s) => s.sourceId)).toEqual([501, 503]);
    expect(t.playlist[1]).toMatchObject({ trackId: 1, sourceId: 503, playAt: 500 });
    expect(t.numSubTrack).toBe(1);
    expect(t.clipAutomation[0].points).toHaveLength(2);
    expect(t.switchParams).toEqual({ groupType: 0, groupId: 7, defaultSwitch: 8, assoc: [8, 9] });
    expect(t.lookAheadTime).toBe(200);
  });

  it('MusicSegment (markers with NUL-terminated names), MusicSwitch (decision tree), MusicRanSeq (nested playlist)', () => {
    const b = new BankBuilder(1)
      .musicSegment(60, {
        children: [50],
        stingers: [{ triggerId: 1, segmentId: 2 }],
        duration: 156000,
        markers: [
          { id: 1, position: 0 },
          { id: 2, position: 150000, name: 'Exit' },
        ],
      })
      .musicSwitch(61, {
        children: [60],
        rules: [{ srcIds: [-1], dstIds: [-1] }],
        groups: [{ groupId: 900, groupType: 1 }],
        tree: [
          { key: 0, nodeOrChildren: 0x00010001 },
          { key: 0, nodeOrChildren: 60 },
        ],
      })
      .musicRanSeq(62, {
        children: [60],
        rules: [{ srcIds: [60], dstIds: [60], transitionObject: { segmentId: 60 } }],
        playlist: [
          {
            segmentId: 0,
            itemId: 1,
            rsType: 0,
            children: [
              { segmentId: 60, itemId: 2 },
              { segmentId: 60, itemId: 3, loop: 0 },
            ],
          },
        ],
      });
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    const seg = getObject(bank, 60) as MusicSegmentObject;
    expect(seg.duration).toBe(156000);
    expect(seg.markers.map((m) => m.name)).toEqual(['', 'Exit']);
    expect(seg.stingers[0]).toMatchObject({ triggerId: 1, segmentId: 2 });
    expect(seg.meter.tempo).toBe(120);
    const sw = getObject(bank, 61) as MusicSwitchObject;
    expect(sw.arguments).toEqual([{ groupId: 900, groupType: 1 }]);
    expect(sw.tree).toHaveLength(2);
    expect(sw.rules[0].srcIds).toEqual([-1]);
    const rs = getObject(bank, 62) as MusicRanSeqObject;
    expect(rs.rules[0].transitionObject?.segmentId).toBe(60);
    expect(rs.playlist).toHaveLength(1);
    expect(rs.playlist[0].children.map((c) => c.itemId)).toEqual([2, 3]);
  });

  it('LFO / Envelope / TimeMod modulators', () => {
    const b = new BankBuilder(1)
      .modulator(70, HIRC.Lfo, { props: { 0: 1, 2: 100 }, ranged: { 4: [-750, 3500] } })
      .modulator(71, HIRC.Envelope, { props: { 2: 36.3 } })
      .modulator(72, HIRC.TimeMod);
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(checkBank(bank).mismatches).toEqual([]);
    const lfo = getObject(bank, 70) as ModulatorObject;
    expect(lfo.ranged[4]).toEqual([-750, 3500]);
    expect(propF32(lfo.props, 2)).toBe(100);
  });

  it('unknown / unparsed types (AudioDevice, 0x7F) are skipped by size and counted', () => {
    const b = new BankBuilder(1)
      .raw(HIRC.AudioDevice, 80, Uint8Array.of(1, 2, 3, 4, 5))
      .raw(0x7f, 81, new Uint8Array(9))
      .event(82, []);
    const bank = parseBank(b.build());
    if (!bank) throw new Error('no bank');
    expect(bank.unknownCount).toBe(2);
    expect(bank.typeCounts[0x7f]).toBe(1);
    const c = checkBank(bank);
    expect(c.byType[HIRC.AudioDevice]).toEqual({ total: 1, parsed: 0, skipped: 1, mismatched: 0 });
    expect(c.byType[0x7f].skipped).toBe(1);
    expect((getObject(bank, 81) as OpaqueObject).opaque).toBe(true);
  });
});

describe('strict size checks', () => {
  const sound = () =>
    new BankBuilder(1).sound(10, { source: { pluginId: PLUGIN.Vorbis, sourceId: 1 } }).build();

  it('fails an object with trailing bytes', () => {
    const bytes = new BankBuilder(1)
      .raw(HIRC.Event, 5, Uint8Array.of(1, 0, 0, 0, 0, 0xff)) // 1 action + 1 extra byte
      .build();
    const bank = parseBank(bytes);
    if (!bank) throw new Error('no bank');
    const c = checkBank(bank);
    expect(c.byType[HIRC.Event].mismatched).toBe(1);
    expect(c.mismatches[0]).toMatchObject({ declared: 10, consumed: 9 });
    expect(() => getObject(bank, 5)).toThrow(HircSizeError);
    expect((getObject(bank, 5, false) as EventObject).actions).toEqual([0]);
  });

  it('fails a truncated object (read past its declared end)', () => {
    const bytes = sound();
    const bank = parseBank(bytes);
    if (!bank) throw new Error('no bank');
    const e = bank.objects.get(10);
    if (!e) throw new Error('missing');
    expect(() => parseHircObject(bank.bytes, e.type, e.offset, e.size - 1)).toThrow(HircSizeError);
    expect(parseHircObject(bank.bytes, e.type, e.offset, e.size - 1, false)).toMatchObject({ opaque: true });
  });

  it('rejects a HIRC chunk whose objects overrun the chunk', () => {
    const bytes = sound();
    const dv = new DataView(bytes.buffer);
    // object size field sits after BKHD(8+40) + HIRC header(8) + count(4) + type(1)
    const at = 48 + 8 + 4 + 1;
    dv.setUint32(at, dv.getUint32(at, true) + 100, true);
    expect(() => parseBankOrThrow(bytes)).toThrow(RangeError);
    expect(parseBank(bytes)).toBeUndefined();
  });

  it('never hands a lenient parse to a strict caller', () => {
    const bank = parseBank(new BankBuilder(1).raw(HIRC.Event, 5, Uint8Array.of(1, 0, 0, 0, 0, 0xff)).build());
    if (!bank) throw new Error('no bank');
    expect((getObject(bank, 5, false) as EventObject).actions).toEqual([0]);
    expect(() => getObject(bank, 5)).toThrow(HircSizeError);
    const ok = parseBank(sound());
    if (!ok) throw new Error('no bank');
    const strict = getObject(ok, 10);
    expect(getObject(ok, 10, false)).toBe(strict);
  });
});

describe('parseBank container', () => {
  it('reads BKHD, STID names, DIDX media, duplicate ids; accepts the forge payload wrapper', () => {
    const b = new BankBuilder(0x2a74eeda)
      .bankName(0x2a74eeda, 'BNK_Test')
      .inMemoryMedia(0x111, Uint8Array.of(9, 8, 7))
      .event(1, [])
      .event(1, [2]);
    const raw = parseBank(b.build());
    const payload = b.buildForgePayload();
    const wrapped = parseBank(payload);
    // the main process passes the blob: payload[16, 16 + size) starting at BKHD
    const size = new DataView(payload.buffer, payload.byteOffset).getUint32(12, true);
    const blob = parseBank(payload.subarray(16, 16 + size));
    expect(blob?.bytes.length).toBe(size);
    for (const bank of [raw, wrapped, blob]) {
      if (!bank) throw new Error('no bank');
      expect(bank).toMatchObject({ id: 0x2a74eeda, version: 154, language: LANGUAGE_SFX, name: 'BNK_Test' });
      expect(bank.chunks.map((c) => c.tag)).toEqual(['BKHD', 'DIDX', 'DATA', 'HIRC', 'STID']);
      expect(bank.duplicateIds).toBe(1);
      expect(bank.order).toHaveLength(2);
      const m = bank.media?.get(0x111);
      expect(m && [...bank.bytes.subarray(m.offset, m.offset + m.size)]).toEqual([9, 8, 7]);
    }
    expect(parseBank(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8))).toBeUndefined();
  });
});
