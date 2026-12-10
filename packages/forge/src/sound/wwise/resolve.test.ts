import { describe, expect, it } from 'vitest';
import type { WwiseBank } from '../../contracts';
import { type ParsedBank, parseBank } from './bank';
import { PLUGIN, PROP } from './hirc';
import { curveGainToDb, eventVariants, resolveEvent, resolveEventTree } from './resolve';
import { BankBuilder, gunfireParams } from './synth';
import './types';

function bankMap(...builders: BankBuilder[]): Map<number, WwiseBank> {
  const m = new Map<number, WwiseBank>();
  for (const b of builders) {
    const bank = parseBank(b.build()) as ParsedBank;
    m.set(bank.id, bank);
  }
  return m;
}

const PLAY = 0x0403;

/** A weapon-like bank: event → layer[random(2 pcm), gunfire plugin]; parents in a shared "master" bank. */
function weaponBanks() {
  const master = new BankBuilder(100)
    .actorMixer(1000, { node: { props: { [PROP.Volume]: -2 } }, children: [] })
    .attenuation(1001, {
      curveToUse: [0],
      curves: [
        {
          scaling: 2,
          points: [
            [0, 0],
            [20, -0.5],
            [50, -1],
          ],
        },
      ],
    });
  const weapon = new BankBuilder(200)
    .event(1, [2, 3])
    .action(2, { actionType: PLAY, targetId: 10, bankId: 200, props: { [PROP.DelayTime]: 30 } })
    .action(3, { actionType: 0x0103, targetId: 10 })
    .actorMixer(9, {
      node: {
        parentId: 1000,
        props: { [PROP.Volume]: -1, [PROP.AttenuationID]: 1001 },
        positioning: { overrideParent: true, listenerRouting: true, bits3d: 0x08 },
      },
      children: [10],
    })
    .layer(10, { node: { parentId: 9, props: { [PROP.Volume]: 3 } }, children: [11, 14] })
    .ranSeq(11, { node: { parentId: 10, ranged: { [PROP.Pitch]: [-50, 50] } }, children: [12, 13], mode: 0 })
    .sound(12, {
      source: { pluginId: PLUGIN.Pcm, sourceId: 5001, cacheId: 0x1111, inMemSize: 4000 },
      node: { parentId: 11, props: { [PROP.Pitch]: -100, [PROP.InitialDelay]: 0.02 } },
    })
    .sound(13, {
      source: { pluginId: PLUGIN.Vorbis, sourceId: 5002, cacheId: 0x2222, streamType: 2 },
      node: { parentId: 11, props: { [PROP.LPF]: 30 } },
    })
    .sound(14, { source: { pluginId: PLUGIN.UbiGunfire, sourceId: 15 }, node: { parentId: 10 } })
    .fx(15, {
      pluginId: PLUGIN.UbiGunfire,
      params: gunfireParams('S_W_NPC_Shot_Test_Rifle.L.wav'),
      media: [{ index: 0, mediaId: 6001 }],
    });
  return bankMap(master, weapon);
}

describe('resolveEvent', () => {
  it('walks event → play → layer/random → sounds and plugin media, summing the hierarchy', () => {
    const banks = weaponBanks();
    const voices = resolveEvent(banks, 1);
    expect(voices.map((v) => v.mediaId)).toEqual([5001, 5002, 6001]);
    const [pcm, vorbis, plug] = voices;
    // gain: master −2, mixer −1, layer +3
    expect(pcm.gainDb).toBeCloseTo(0);
    expect(pcm).toMatchObject({ source: 'inmemory', pluginId: PLUGIN.Pcm, cacheId: 0x1111, inMemSize: 4000 });
    expect(pcm.pitchCents).toBe(-100);
    expect(pcm.pitchRandCents).toEqual([-50, 50]);
    expect(pcm.delayMs).toBeCloseTo(30 + 20); // action delay + InitialDelay
    expect(pcm.path).toEqual([2, 10, 11, 12]);
    expect(pcm.loop).toBe(false);
    expect(vorbis).toMatchObject({ source: 'stream', lpf: 30, cacheId: 0x2222 });
    expect(plug).toMatchObject({
      source: 'plugin',
      pluginId: PLUGIN.UbiGunfire,
      pluginName: 'S_W_NPC_Shot_Test_Rifle.L.wav',
    });
    // attenuation from the mixer (overrides positioning), curve in the master bank
    expect(pcm.attenuation?.id).toBe(1001);
    expect(pcm.attenuation?.maxDistance).toBe(50);
    expect(pcm.attenuation?.volume[1][1]).toBeCloseTo(-6.02, 1);
    expect(pcm.attenuation?.volume[2][1]).toBe(-96);
    // probability per trigger: 1 of 2 equally weighted random children; the layer's plugin always plays
    expect(pcm.weight).toBeCloseTo(0.5);
    expect(vorbis.weight).toBeCloseTo(0.5);
    expect(plug.weight).toBeUndefined();
  });

  it('weights: random playlist weights normalised over siblings, 1/n under a sequence', () => {
    const b = new BankBuilder(800)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .ranSeq(10, {
        children: [11, 12],
        mode: 0,
        playlist: [
          { id: 11, weight: 75000 },
          { id: 12, weight: 25000 },
        ],
      })
      .ranSeq(11, { node: { parentId: 10 }, children: [13, 14], mode: 1 })
      .sound(12, { source: { pluginId: PLUGIN.Vorbis, sourceId: 2 }, node: { parentId: 10 } })
      .sound(13, { source: { pluginId: PLUGIN.Vorbis, sourceId: 3 }, node: { parentId: 11 } })
      .sound(14, { source: { pluginId: PLUGIN.Vorbis, sourceId: 4 }, node: { parentId: 11 } });
    const w = Object.fromEntries(resolveEvent(bankMap(b), 1).map((v) => [v.mediaId, v.weight]));
    expect(w[2]).toBeCloseTo(0.25);
    expect(w[3]).toBeCloseTo(0.375);
    expect(w[4]).toBeCloseTo(0.375);
  });

  it('variants: every node of the selected switch package plays together', () => {
    const b = new BankBuilder(900)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .switchCntr(10, {
        groupId: 5,
        defaultSwitch: 50,
        children: [11, 12],
        packages: [{ switchId: 50, nodes: [11, 12] }],
      })
      .sound(11, { source: { pluginId: PLUGIN.Vorbis, sourceId: 1 }, node: { parentId: 10 } })
      .sound(12, { source: { pluginId: PLUGIN.Vorbis, sourceId: 2 }, node: { parentId: 10 } });
    const v = eventVariants(bankMap(b), 1);
    expect(v.variants.map((x) => x.map((y) => y.mediaId))).toEqual([[1, 2]]);
  });

  it('sees banks replaced in the map and skips objects that fail the size check', () => {
    const mk = (media: number) =>
      new BankBuilder(1)
        .event(7, [8])
        .action(8, { actionType: PLAY, targetId: 9 })
        .sound(9, { source: { pluginId: PLUGIN.Vorbis, sourceId: media } });
    const banks = bankMap(mk(111));
    expect(resolveEvent(banks, 7).map((v) => v.mediaId)).toEqual([111]);
    const [replacement] = bankMap(mk(222)).values();
    banks.set(1, replacement);
    expect(resolveEvent(banks, 7).map((v) => v.mediaId)).toEqual([222]);
    // a Sound with 3 trailing bytes: strict parse fails → node reported missing, event still resolves
    const bad = new BankBuilder(2)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .layer(10, { children: [11, 12] })
      .sound(11, { source: { pluginId: PLUGIN.Vorbis, sourceId: 5 }, node: { parentId: 10 } })
      .raw(0x02, 12, Uint8Array.of(1, 2, 3));
    const ev = resolveEventTree(bankMap(bad), 1);
    expect(ev.voices.map((v) => v.mediaId)).toEqual([5]);
    expect(ev.actions[0].tree?.children.map((c) => c.kind)).toEqual(['sound', 'missing']);
  });

  it('keeps the action list in the tree (Stop has no voices) and reports the bank', () => {
    const ev = resolveEventTree(weaponBanks(), 1);
    expect(ev.bankId).toBe(200);
    expect(ev.actions.map((a) => [a.actionType, a.delayMs, !!a.tree])).toEqual([
      [PLAY, 30, true],
      [0x0103, 0, false],
    ]);
    expect(ev.actions[0].tree?.kind).toBe('layer');
    expect(ev.actions[0].tree?.children[0].kind).toBe('random');
  });

  it('builds SoundRecipe-shaped variants: layer × random = cartesian product', () => {
    const v = eventVariants(weaponBanks(), 1);
    expect(v.pick).toBe('random');
    expect(v.variants.map((x) => x.map((y) => y.mediaId))).toEqual([
      [5001, 6001],
      [5002, 6001],
    ]);
  });

  it('switch containers: default state, explicit state, fallback to the first non-empty package', () => {
    const b = new BankBuilder(300)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .switchCntr(10, {
        groupId: 77,
        defaultSwitch: 70,
        children: [11, 12],
        packages: [
          { switchId: 70, nodes: [11] },
          { switchId: 71, nodes: [12] },
        ],
      })
      .sound(11, { source: { pluginId: PLUGIN.Vorbis, sourceId: 1 }, node: { parentId: 10 } })
      .sound(12, { source: { pluginId: PLUGIN.Vorbis, sourceId: 2 }, node: { parentId: 10 } })
      .event(3, [4])
      .action(4, { actionType: PLAY, targetId: 20 })
      .switchCntr(20, {
        groupId: 78,
        defaultSwitch: 99,
        children: [11],
        packages: [{ switchId: 80, nodes: [11] }],
      });
    const banks = bankMap(b);
    expect(resolveEvent(banks, 1).map((v) => v.mediaId)).toEqual([1]);
    expect(resolveEvent(banks, 1, { switches: { 77: 71 } }).map((v) => v.mediaId)).toEqual([2]);
    expect(resolveEvent(banks, 1, { switches: new Map([[77, 71]]) }).map((v) => v.mediaId)).toEqual([2]);
    const fb = resolveEventTree(banks, 3);
    expect(fb.voices.map((v) => v.mediaId)).toEqual([1]);
    expect(fb.actions[0].tree?.switch).toEqual({ groupId: 78, stateId: 80, fallback: true });
    expect(resolveEvent(banks, 3, { switchFallback: 'none' })).toEqual([]);
  });

  it('loops: sound Loop prop (0 = infinite) and continuous infinite RanSeq', () => {
    const b = new BankBuilder(400)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .sound(10, { source: { pluginId: PLUGIN.Vorbis, sourceId: 1 }, node: { props: { [PROP.Loop]: 0 } } })
      .event(3, [4])
      .action(4, { actionType: PLAY, targetId: 20 })
      .ranSeq(20, { children: [21], mode: 1, bits: 0x08, loopCount: 0 })
      .sound(21, { source: { pluginId: PLUGIN.Vorbis, sourceId: 2 }, node: { parentId: 20 } });
    const banks = bankMap(b);
    expect(resolveEvent(banks, 1)[0]).toMatchObject({ loop: true, loopCount: 0 });
    expect(resolveEvent(banks, 3)[0]).toMatchObject({ loop: true, loopCount: 0 });
    expect(eventVariants(banks, 3).pick).toBe('sequence');
  });

  it('unit 131: loop voices carry the game-parameter curves of their chain and blend tracks', () => {
    const b = new BankBuilder(410)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .actorMixer(9, {
        node: {
          rtpcs: [
            {
              rtpcId: 555,
              paramId: 5,
              scaling: 2,
              points: [
                [0, 0],
                [200, 0.44],
              ],
            },
          ],
        },
        children: [10],
      })
      .layer(10, {
        node: {
          parentId: 9,
          rtpcs: [
            {
              rtpcId: 777,
              paramId: 0,
              scaling: 2,
              points: [
                [0, -1],
                [100, 0],
              ],
            },
            {
              rtpcId: 777,
              paramId: 42,
              points: [
                [0, 0],
                [1, 100],
              ],
            }, // not modelled
            {
              rtpcId: 778,
              rtpcType: 2,
              paramId: 0,
              scaling: 2,
              points: [
                [0, -1],
                [1, 0],
              ],
            }, // a modulator
          ],
        },
        children: [11, 12],
        layers: [
          {
            layerId: 50,
            rtpcId: 888,
            rtpcs: [
              {
                rtpcId: 888,
                paramId: 1,
                points: [
                  [0, 0],
                  [100, 600],
                ],
              },
            ],
            assoc: [
              {
                childId: 11,
                points: [
                  [0, 1],
                  [50, 0],
                ],
              },
            ],
          },
        ],
      })
      .sound(11, {
        source: { pluginId: PLUGIN.Vorbis, sourceId: 1 },
        node: {
          parentId: 10,
          props: { [PROP.Loop]: 0 },
          rtpcs: [
            {
              rtpcId: 999,
              paramId: 2,
              points: [
                [0, 30, 9],
                [1, 0, 9],
              ],
            },
          ],
        },
      })
      .sound(12, { source: { pluginId: PLUGIN.Vorbis, sourceId: 2 }, node: { parentId: 10 } });
    const [loop, once] = resolveEvent(bankMap(b), 1);
    expect(loop.mediaId).toBe(1);
    expect(loop.rtpc).toEqual([
      {
        gp: 999,
        param: 'lpf',
        points: [
          [0, 30],
          [1, 0],
        ],
        step: true,
      },
      {
        gp: 888,
        param: 'blend',
        points: [
          [0, 1],
          [50, 0],
        ],
      },
      {
        gp: 888,
        param: 'pitch',
        points: [
          [0, 0],
          [100, 600],
        ],
      },
      {
        gp: 777,
        param: 'volume',
        points: [
          [0, 0],
          [100, 1],
        ],
      },
      {
        gp: 555,
        param: 'volume',
        points: [
          [0, 1],
          [200, 1.44],
        ],
      },
    ]);
    // a one-shot keeps its old shape (no curves)
    expect(once.mediaId).toBe(2);
    expect(once.rtpc).toBeUndefined();
  });

  it('prefers the given bank when an event id exists in several banks', () => {
    const mk = (bankId: number, media: number) =>
      new BankBuilder(bankId)
        .event(7, [8])
        .action(8, { actionType: PLAY, targetId: 9 })
        .sound(9, { source: { pluginId: PLUGIN.Vorbis, sourceId: media } });
    const banks = bankMap(mk(1, 111), mk(2, 222));
    expect(resolveEvent(banks, 7, { bankId: 2 }).map((v) => v.mediaId)).toEqual([222]);
    expect(resolveEvent(banks, 7, { bankId: 1 }).map((v) => v.mediaId)).toEqual([111]);
  });

  it('is cycle-safe, follows PlayEvent, caps voices and tolerates missing objects', () => {
    const b = new BankBuilder(500)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .actorMixer(10, { node: { parentId: 11 }, children: [11, 404] })
      .actorMixer(11, { node: { parentId: 10 }, children: [10, 12] })
      .sound(12, { source: { pluginId: PLUGIN.Vorbis, sourceId: 3 }, node: { parentId: 11 } })
      .event(20, [21])
      .action(21, { actionType: 0x2103, targetId: 1 })
      .event(30, [31])
      .action(31, { actionType: 0x2103, targetId: 30 });
    const banks = bankMap(b);
    const ev = resolveEventTree(banks, 1);
    expect(ev.voices.map((v) => v.mediaId)).toEqual([3]);
    expect(ev.actions[0].tree?.children.map((c) => c.kind)).toEqual(['mixer', 'missing']);
    expect(resolveEvent(banks, 20).map((v) => v.mediaId)).toEqual([3]);
    expect(resolveEvent(banks, 30)).toEqual([]);
    expect(resolveEvent(banks, 12345)).toEqual([]);
    const big = new BankBuilder(600).event(1, [2]).action(2, { actionType: PLAY, targetId: 10 });
    const kids = Array.from({ length: 20 }, (_, i) => 100 + i);
    big.layer(10, { children: kids });
    for (const k of kids)
      big.sound(k, { source: { pluginId: PLUGIN.Vorbis, sourceId: k }, node: { parentId: 10 } });
    const capped = resolveEventTree(bankMap(big), 1, { maxVoices: 5 });
    expect(capped.voices).toHaveLength(5);
    expect(capped.truncated).toBe(true);
  });

  it('music: segment → tracks with play-at offsets', () => {
    const b = new BankBuilder(700)
      .event(1, [2])
      .action(2, { actionType: PLAY, targetId: 10 })
      .musicSegment(10, { children: [11], duration: 2000 })
      .musicTrack(11, {
        sources: [{ pluginId: PLUGIN.Vorbis, sourceId: 900, streamType: 2 }],
        playlist: [{ sourceId: 900, playAt: 250 }],
        node: { parentId: 10 },
      });
    expect(resolveEvent(bankMap(b), 1)).toMatchObject([{ mediaId: 900, source: 'stream', delayMs: 250 }]);
  });
});

describe('curveGainToDb', () => {
  it('maps the normalised dB-scaled curve (gain − 1) to dB', () => {
    expect(curveGainToDb(0)).toBe(0);
    expect(curveGainToDb(-0.5)).toBeCloseTo(-6.02, 2);
    expect(curveGainToDb(-1)).toBe(-96);
  });
});
