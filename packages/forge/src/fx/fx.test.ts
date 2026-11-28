import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { ARCHETYPE_FX, fxForGadgetName, KIND_GADGET_ARCHETYPE } from './archetypes';
import { archetypeParents, type ForgeLike, gadgetFxTable, resolveGadgetFx } from './index';

/** Fake forge: uid → { kind, refs }. */
function fakeForge(nodes: Record<string, { kind: number; refs?: string[] }>): ForgeLike {
  const payload = (uid: bigint) => {
    const refs = nodes[uid.toString()]?.refs ?? [];
    const b = new Uint8Array(4 + refs.length * 8);
    const dv = new DataView(b.buffer);
    for (const [i, r] of refs.entries()) dv.setBigUint64(4 + i * 8, BigInt(r), true);
    return b;
  };
  return {
    read: (u) => {
      const k = nodes[BigInt(u).toString()];
      return k ? ({ kind: k.kind, size: 0, payload: payload(BigInt(u)) } as never) : undefined;
    },
    kindOf: (u) => nodes[BigInt(u).toString()]?.kind,
    reader: {
      scanRefs: (bytes: Uint8Array, o?: { exclude?: bigint }) => {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const out: { uid: bigint; at: number }[] = [];
        for (let at = 4; at + 8 <= bytes.length; at += 8) {
          const v = dv.getBigUint64(at, true);
          if (v !== o?.exclude && nodes[v.toString()]) out.push({ uid: v, at });
        }
        return out;
      },
    },
  };
}

describe('gadget archetype → fx', () => {
  const forge = fakeForge({
    // Thermite's smoke grenade variant → smoke archetype (first 0x963A496D ref wins; others ignored)
    '359470845379': { kind: KIND_GADGET_ARCHETYPE, refs: ['4412240730', '238373638727', '238373638692'] },
    '4412240730': { kind: 0x7fe5f877 },
    '238373638727': { kind: KIND_GADGET_ARCHETYPE },
    '238373638692': { kind: KIND_GADGET_ARCHETYPE },
    // unknown variant with an unknown parent
    '999000000001': { kind: KIND_GADGET_ARCHETYPE, refs: ['999000000002'] },
    '999000000002': { kind: KIND_GADGET_ARCHETYPE },
  });

  it('resolves per-operator variants through their parent archetype', () => {
    expect(archetypeParents(forge, '359470845379')).toEqual(['238373638727', '238373638692']);
    const r = resolveGadgetFx(forge, '359470845379');
    expect(r?.fx).toBe('smoke');
    expect(r?.archetype).toBe('238373638727');
    expect(r?.name).toBe('SMOKE GRENADE');
  });

  it('resolves operator-unique assets by their own uid, and leaves unknown ones out', () => {
    expect(resolveGadgetFx(forge, '391794703535')?.fx).toBe('breachRound');
    expect(resolveGadgetFx(forge, '999000000001')).toBeUndefined();
    expect(gadgetFxTable(forge, ['359470845379', '999000000001', '359470845379'])).toEqual({
      '359470845379': 'smoke',
    });
  });

  it('every table entry is documented', () => {
    for (const [k, v] of Object.entries(ARCHETYPE_FX)) {
      expect(k).toMatch(/^\d+$/);
      expect(v.evidence.length).toBeGreaterThan(5);
    }
  });

  it('maps gadget names (replay keys and display names) to effects', () => {
    expect(fxForGadgetName('frag_grenade')).toBe('frag');
    expect(fxForGadgetName('SMOKE GRENADE')).toBe('smoke');
    expect(fxForGadgetName('Remote Gas Grenade')).toBe('gas');
    expect(fxForGadgetName('STUN GRENADE')).toBe('stun');
    expect(fxForGadgetName('IMPACT EMP GRENADE')).toBe('emp');
    expect(fxForGadgetName('IMPACT GRENADE')).toBe('impact');
    expect(fxForGadgetName('HARD BREACH CHARGE')).toBe('hardBreach');
    expect(fxForGadgetName('BREACH CHARGE')).toBe('breach');
    expect(fxForGadgetName('NITRO CELL')).toBe('nitro');
    expect(fxForGadgetName('VOLCÁN SHIELD')).toBe('volcan');
    expect(fxForGadgetName('Candela')).toBe('flashPop');
    expect(fxForGadgetName('drone')).toBeUndefined();
    expect(fxForGadgetName(undefined)).toBeUndefined();
  });
});

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real forge archetypes', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('resolves known operator variants', () => {
    // Thermite smoke, Sledge frag, Buck stun, Mute nitro, Ash claymore, Fuze hard breach (survey of 171 rounds)
    const want: Record<string, string> = {
      '359470845379': 'smoke',
      '238373642169': 'frag',
      '238373640324': 'stun',
      '238373641787': 'nitro',
      '307477103266': 'claymore',
      '287579301769': 'hardBreach',
    };
    for (const [uid, fx] of Object.entries(want)) expect(resolveGadgetFx(forge, uid)?.fx, uid).toBe(fx);
  });
});
