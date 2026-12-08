import { describe, expect, it } from 'vitest';
import { GRADING_COMPONENT, POST_SETTINGS_KIND, TONE_COMPONENT } from '../lighting/environment';
import { COMPONENT, KIND } from '../world/kinds';
import {
  CLASS_ID_DIALECTS,
  canonicalizeBytes,
  canonicalizeSubFiles,
  classIdDialect,
  dialectOfKind,
  Y11S4_DIALECT,
} from './classIds';
import { collectClassIdPairs, resolveClassIdMap } from './classIdsDerive';
import {
  findPackageDescriptor,
  PACKAGE_DESCRIPTOR,
  PACKAGE_DESCRIPTOR_Y11S4,
  type SubFile,
  splitSubFiles,
} from './container';

/** Asset data with sub-files `[kind, uid, payload]` laid out like splitSubFiles expects (name length 0). */
function asset(subs: [number, bigint, number[]][]): { data: Uint8Array; subs: SubFile[] } {
  const parts = subs.map(([kind, uid, payload]) => {
    const b = new Uint8Array(8 + 12 + payload.length * 4);
    const dv = new DataView(b.buffer);
    dv.setUint32(8, kind, true);
    dv.setBigUint64(12, uid, true);
    for (const [i, v] of payload.entries()) dv.setUint32(20 + i * 4, v >>> 0, true);
    return b;
  });
  const data = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    data.set(p, o);
    o += p.length;
  }
  return {
    data,
    subs: splitSubFiles(
      data,
      parts.map((p, i) => ({ uid: subs[i][1], size: p.length })),
    ),
  };
}

const u32s = (b: Uint8Array) => Array.from(new Uint32Array(b.slice().buffer, 0, b.length >> 2));

const TEST = classIdDialect('test', [0xaaaa0001, 0x11110001, 0xaaaa0002, 0x11110002]);

describe('class-id dialects', () => {
  it('translates a dialect sub-file (header kind and payload ids) and leaves the others untouched', () => {
    const a = asset([
      [0xaaaa0001, 1n, [0xaaaa0001, 7, 0xaaaa0002, 0xaaaa0003]],
      [0x11110001, 2n, [0x11110001, 0xaaaa0002]], // canonical kind: payload not rewritten
      [0xdeadbeef, 3n, [0xaaaa0001]], // unknown kind: untouched
    ]);
    const before = a.data.slice();
    expect(canonicalizeSubFiles(a.data, a.subs, [TEST])).toBe(1);
    expect(a.subs.map((s) => s.kind >>> 0)).toEqual([0x11110001, 0x11110001, 0xdeadbeef]);
    expect(u32s(a.subs[0].payload)).toEqual([0x11110001, 7, 0x11110002, 0xaaaa0003]);
    // the header kind in the asset data follows the sub-file
    expect(new DataView(a.data.buffer).getUint32(a.subs[0].at, true)).toBe(0x11110001);
    expect(a.data.subarray(a.subs[1].offset)).toEqual(before.subarray(a.subs[1].offset));
  });

  it('matches ids at any byte offset, without overlapping', () => {
    const b = new Uint8Array(11);
    new DataView(b.buffer).setUint32(3, 0xaaaa0002, true);
    new DataView(b.buffer).setUint32(7, 0xaaaa0001, true);
    expect(canonicalizeBytes(b, TEST)).toBe(2);
    expect(new DataView(b.buffer).getUint32(3, true)).toBe(0x11110002);
    expect(new DataView(b.buffer).getUint32(7, true)).toBe(0x11110001);
    expect(Array.from(b.subarray(0, 3))).toEqual([0, 0, 0]);
  });

  it('Y11S4 maps the map pipeline ids to the canonical ones', () => {
    const c = Y11S4_DIALECT.toCanonical;
    expect(c.get(0x65c5b9b0)).toBe(KIND.WORLD);
    expect(c.get(0xa63ab50e)).toBe(KIND.LAYER);
    expect(c.get(0xe195240f)).toBe(KIND.ENTITY);
    expect(c.get(0xbf72b398)).toBe(KIND.GROUP_ENTITY);
    expect(c.get(0x9f29b3c5)).toBe(KIND.WRAPPER);
    expect(c.get(0x90f838fb)).toBe(KIND.VISUAL_LIST);
    expect(c.get(0xa1fade37)).toBe(KIND.BREAKABLE);
    expect(c.get(0xaae211b3)).toBe(KIND.MATERIAL);
    expect(c.get(0x96048fdc)).toBe(COMPONENT.AABB);
    expect(c.get(0xda61fca4)).toBe(COMPONENT.MATERIAL_SWAP);
    expect(c.get(0x69731f70)).toBe(TONE_COMPONENT);
    expect(c.get(0x6f6d0a35)).toBe(GRADING_COMPONENT);
    expect(c.get(0xfc8fa1a7)).toBe(POST_SETTINGS_KIND);
    expect(dialectOfKind(0x65c5b9b0)).toBe(Y11S4_DIALECT);
    expect(dialectOfKind(KIND.WORLD)).toBeUndefined();
  });

  it('every dialect is collision free: no dialect id is a canonical id', () => {
    for (const d of CLASS_ID_DIALECTS) {
      const canon = new Set(d.toCanonical.values());
      expect(canon.size).toBe(d.toCanonical.size);
      for (const k of d.toCanonical.keys()) expect(canon.has(k)).toBe(false);
      // unchanged bank kinds (meshes, textures, GI blobs) are never translated
      for (const k of [KIND.MESH, 0xd7b5c478, 0xda9d16ff]) expect(d.toCanonical.has(k)).toBe(false);
    }
  });

  it('derives a dialect from two builds (header kinds + payload positions)', () => {
    const res = (subs: SubFile[]) =>
      new Map(subs.map((s) => [s.uid, { ...s, location: {}, assetData: new Uint8Array(), siblings: subs }]));
    const oldA = asset([
      [0x11110001, 1n, [0x11110001, 0x11110003, 5]],
      [0x11110001, 2n, [0x11110001, 0x11110003, 6]],
      [0x11110002, 3n, [0x11110002, 9]],
      [0x11110002, 4n, [0x11110002, 9]],
    ]);
    const newA = asset([
      [0xaaaa0001, 1n, [0xaaaa0001, 0xaaaa0003, 5]],
      [0xaaaa0001, 2n, [0xaaaa0001, 0xaaaa0003, 6]],
      [0xaaaa0002, 3n, [0xaaaa0002, 9]],
      [0xaaaa0002, 4n, [0xaaaa0002, 9]],
    ]);
    const oldRes = res(oldA.subs);
    // minimal Forge stand-ins: one asset in one forge
    const newForge = {
      index: {
        d: { assetForge: Uint16Array.of(0) },
        forgeIndexOf: (n: string) => (n === 'f.forge' ? 0 : -1),
      },
      reader: { readAsset: () => ({ data: newA.data, subs: newA.subs }) },
    } as unknown as Parameters<typeof collectClassIdPairs>[1];
    const oldForge = { read: (uid: bigint) => oldRes.get(uid) } as unknown as Parameters<
      typeof collectClassIdPairs
    >[0];
    const stats = collectClassIdPairs(oldForge, newForge, { forges: ['f.forge'], candidates: [0x11110003] });
    expect(stats.pairs).toBe(4);
    const m = resolveClassIdMap(stats);
    expect([...m].sort()).toEqual([
      [0xaaaa0001, 0x11110001],
      [0xaaaa0002, 0x11110002],
      [0xaaaa0003, 0x11110003],
    ]);
  });
});

describe('package descriptor', () => {
  function trailer(head: Uint8Array, name: string, worldId: bigint, at = 100): Uint8Array {
    const t = new Uint8Array(at + 0x5c + 64);
    t.set(head, at);
    t.set(new TextEncoder().encode(name), at + head.length);
    new DataView(t.buffer).setBigUint64(at + 0x5c, worldId, true);
    return t;
  }

  it('finds the Y11S3 and Y11S4 descriptor heads', () => {
    expect(findPackageDescriptor(trailer(PACKAGE_DESCRIPTOR, 'PVP10_Chalet_V2_MOD', 407558616688n))).toBe(
      100,
    );
    expect(
      findPackageDescriptor(trailer(PACKAGE_DESCRIPTOR_Y11S4, 'PVP10_Chalet_V2_MOD', 407558616688n, 7)),
    ).toBe(7);
  });

  it('finds a descriptor with unknown type hashes by its layout', () => {
    const head = PACKAGE_DESCRIPTOR.slice();
    head.set([1, 2, 3, 4, 5, 6, 7, 8], 4);
    head.set([9, 10, 11, 12, 13, 14, 15, 16], 16);
    expect(findPackageDescriptor(trailer(head, 'PVP99_Future_MOD', 1n, 40))).toBe(40);
    // no name: not a descriptor by layout alone
    expect(findPackageDescriptor(trailer(head, '', 1n, 40))).toBe(-1);
    expect(findPackageDescriptor(new Uint8Array(4096))).toBe(-1);
  });
});
