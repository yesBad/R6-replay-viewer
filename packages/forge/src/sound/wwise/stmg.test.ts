/**
 * Unit 148: the Init bank's STMG chunk → game parameter defaults (synthetic, the v154 layout measured on the
 * game's Init bank: a u16 0, the −60 dB volume threshold, 64 voices, 36 state groups, 13 switch groups, 284
 * parameters).
 */
import { describe, expect, it } from 'vitest';
import { parseBank, readGlobalSettings } from './bank';
import { BinWriter } from './reader';

function chunk(w: BinWriter, tag: string, body: Uint8Array) {
  w.tag(tag).u32(body.length).bytes(body);
}

function bankWith(stmg?: Uint8Array): Uint8Array {
  const w = new BinWriter();
  chunk(w, 'BKHD', new BinWriter().u32(154).u32(1355168291).u32(0).u32(0).u32(0).finish());
  if (stmg) chunk(w, 'STMG', stmg);
  return w.finish();
}

function stmgBody(params: [number, number, number][], extra = true): Uint8Array {
  const w = new BinWriter().u16(0).f32(-60).u16(64).u16(100);
  // two state groups: one without and one with a transition
  w.u32(2);
  w.u32(0x111).u32(1000).u32(0);
  w.u32(0x222).u32(500).u32(1).u32(1).u32(2).s32(300);
  // one switch group driven by a game parameter curve of two points
  w.u32(1).u32(0x333).u32(0x444).u8(0).u32(2).f32(0).f32(0).u32(4).f32(1).f32(1).u32(4);
  w.u32(params.length);
  for (const [id, value, ramp] of params)
    w.u32(id)
      .f32(value)
      .u32(ramp)
      .f32(ramp ? 20 : 0)
      .f32(ramp ? 20 : 0)
      .u8(0);
  // acoustic textures (not read)
  if (extra) w.u32(1).u32(0x555).bytes(new Uint8Array(32));
  return w.finish();
}

describe('readGlobalSettings (STMG)', () => {
  it('reads every game parameter default after the state and switch groups', () => {
    const bank = parseBank(
      bankWith(
        stmgBody([
          [979953254, 0, 0],
          [2026693745, -48, 1],
          [146978508, 20000, 0],
        ]),
      ),
    );
    if (!bank) throw new Error('no bank');
    const gs = readGlobalSettings(bank);
    expect(gs).toMatchObject({ volumeThreshold: -60, maxVoices: 64, stateGroups: 2, switchGroups: 1 });
    expect([...(gs?.params.keys() ?? [])]).toEqual([979953254, 2026693745, 146978508]);
    expect(gs?.params.get(2026693745)).toEqual({
      id: 2026693745,
      value: -48,
      rampType: 1,
      rampUp: 20,
      rampDown: 20,
      builtIn: 0,
    });
    expect(gs?.params.get(146978508)?.value).toBe(20000);
  });

  it('reads only the v154 layout: another bank version has no defaults', () => {
    const bytes = bankWith(stmgBody([[1, 5, 0]]));
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(8, 145, true);
    const old = parseBank(bytes);
    if (!old) throw new Error('no bank');
    expect(old.version).toBe(145);
    expect(readGlobalSettings(old)).toBeUndefined();
  });

  it('is undefined without an STMG chunk and throws on a truncated table', () => {
    const plain = parseBank(bankWith());
    if (!plain) throw new Error('no bank');
    expect(readGlobalSettings(plain)).toBeUndefined();
    const body = stmgBody([[1, 1, 0]], false);
    const cut = parseBank(bankWith(body.subarray(0, body.length - 10)));
    if (!cut) throw new Error('no bank');
    expect(() => readGlobalSettings(cut)).toThrow(RangeError);
  });
});
