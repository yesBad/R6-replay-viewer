import { describe, expect, it } from 'vitest';
import type { MaterialInput } from '../character/glb';
import type { MaterialDef } from '../contracts';
import { tintedMaterial } from './build';
import { AKIND } from './records';
import {
  assignPartMaterials,
  CHILD_SKIN_PARENT_AT,
  EQUIPPED_SKIN_ROLES,
  EQUIPPED_SKIN_SLOTS_AT,
  parseAttachmentKey,
  parseChildSkin,
  parseEquippedSkin,
  weaponPartVersion,
} from './skin';

/** An equipped-skin record payload (153 B, the install's size) with the five weapon-skin slots. */
function equipped(slots: bigint[], kind: number = AKIND.weaponSkin): Uint8Array {
  const p = new Uint8Array(153);
  const d = new DataView(p.buffer);
  d.setUint32(0, kind, true);
  slots.forEach((v, i) => {
    d.setBigUint64(EQUIPPED_SKIN_SLOTS_AT + i * 8, v, true);
  });
  return p;
}

/** A skin record payload (121 B, version 1 children) with its appearance and parent. */
function skin(version: number, appearance: bigint, parent: bigint, len = 121): Uint8Array {
  const p = new Uint8Array(len);
  const d = new DataView(p.buffer);
  d.setUint32(0, 0x0d94badc, true);
  d.setUint32(4, version, true);
  d.setBigUint64(8, appearance, true);
  if (len >= CHILD_SKIN_PARENT_AT + 8) d.setBigUint64(CHILD_SKIN_PARENT_AT, parent, true);
  return p;
}

describe('equipped weapon skins (unit 85)', () => {
  it('reads the five weapon-skin slots in role order', () => {
    // the K1A record of Match-2026-11-22 R01: one weapon skin in every slot
    const k1a = parseEquippedSkin(equipped(Array(5).fill(279656884831n)));
    expect(Object.keys(k1a ?? {})).toEqual([...EQUIPPED_SKIN_ROLES]);
    expect(k1a?.sight).toBe(279656884831n);
    // a mixed record (install 279656922040): barrel, grip, sight, under-barrel, magazine
    const mixed = parseEquippedSkin(equipped([1n, 2n, 3n, 4n, 0n]));
    expect(mixed).toEqual({ barrel: 1n, grip: 2n, sight: 3n, underBarrel: 4n });
    expect(parseEquippedSkin(equipped([1n], 0x0d94badc))).toBeUndefined();
    expect(parseEquippedSkin(new Uint8Array(120))).toBeUndefined();
  });

  it('reads child skins (version 1) with their parent weapon skin', () => {
    expect(parseChildSkin(skin(1, 279656885137n, 279656884831n))).toEqual({
      appearance: 279656885137n,
      parent: 279656884831n,
    });
    expect(parseChildSkin(skin(0, 1n, 2n, 113))).toBeUndefined(); // a weapon skin, not a child
    expect(parseChildSkin(skin(1, 1n, 2n, 40))).toBeUndefined();
  });

  it('tells weapon part versions apart', () => {
    const p = new Uint8Array(122);
    const d = new DataView(p.buffer);
    d.setUint32(0, AKIND.weaponRef, true);
    d.setUint32(4, 1, true);
    expect(weaponPartVersion(p)).toBe(1);
    d.setUint32(4, 0, true);
    expect(weaponPartVersion(p)).toBe(0);
    d.setUint32(0, 0x0d94badc, true);
    expect(weaponPartVersion(p)).toBeUndefined();
  });

  it('assigns the part materials: dressing by shader, the body takes what is left', () => {
    // K1A part 397746883662: body ID (class 19 shader), dressing ID (class 16 shader), skin [body, dressing]
    const body = [{ uid: 25637761772n, shader: '13731104173' }];
    const dressing = [{ uid: 289793181798n, shader: '307222240640' }];
    const mats = [
      { uid: 397746883687n, shader: '1003568030' },
      { uid: 397746883820n, shader: '307222240640' },
    ];
    const m = assignPartMaterials(body, dressing, mats);
    expect(m.get(289793181798n)).toBe(397746883820n);
    expect(m.get(25637761772n)).toBe(397746883687n);
    // a single direct material: every body ID takes it
    const one = assignPartMaterials(
      [
        { uid: 1n, shader: 'a' },
        { uid: 2n, shader: 'b' },
      ],
      [],
      [{ uid: 9n, shader: 'c' }],
    );
    expect([...one]).toEqual([
      [1n, 9n],
      [2n, 9n],
    ]);
    // same-shader wins for the body too
    const same = assignPartMaterials([{ uid: 1n, shader: 's' }], [], [{ uid: 8n }, { uid: 9n, shader: 's' }]);
    expect(same.get(1n)).toBe(9n);
    expect(assignPartMaterials([{ uid: 1n }], [], []).size).toBe(0);
  });

  it('parses cache keys', () => {
    expect(parseAttachmentKey('238373620827')).toEqual({ uid: '238373620827' });
    expect(parseAttachmentKey('238373620827-279656843158')).toEqual({
      uid: '238373620827',
      skin: '279656843158',
    });
    expect(parseAttachmentKey('x-1')).toBeUndefined();
    expect(parseAttachmentKey('1-2-3')).toBeUndefined();
  });

  it('tints textured class-19 skin materials with their header colour', () => {
    const input: MaterialInput = { name: 'm', color: [1, 1, 1, 0.5] };
    const def = (color: number[], extra: object = {}) =>
      ({
        uid: 1n,
        albedo: 2n,
        color,
        alphaMode: 'opaque',
        shaderClass: 19,
        ...extra,
      }) as unknown as MaterialDef;
    expect(tintedMaterial(input, def([0.6, 0.5, 0.3, 1]))?.color).toEqual([0.6, 0.5, 0.3, 0.5]);
    expect(tintedMaterial(input, def([0.6, 0.5, 0.3, 1]))?.name).toBe('m_tint');
    // white headers (default finishes), other shader classes and untextured materials keep the input
    expect(tintedMaterial(input, def([1, 1, 1, 1]))).toBe(input);
    expect(tintedMaterial(input, def([0.2, 0.2, 0.2, 1], { shaderClass: 16 }))).toBe(input);
    expect(tintedMaterial(input, def([0.2, 0.2, 0.2, 1], { albedo: undefined }))).toBe(input);
    expect(tintedMaterial(undefined, def([0.2, 0.2, 0.2, 1]))).toBeUndefined();
  });
});
