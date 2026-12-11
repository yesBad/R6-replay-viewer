import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentAsset } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildRigidGlb, type LodGeometry } from '../character/glb';
import type { JobContext } from '../contracts';
import type { Forge } from '../core/forge';
import { buildAttachment, KIND_RETICLE_MASK, msdfMask, reticleMask } from './build';
import {
  type CoverageWeapon,
  checkGlb,
  coverageKeys,
  coverageRows,
  judgePart,
  type PartCheck,
  rowName,
  selectCoverageWeapons,
} from './coverage';
import { resolveAttachment } from './resolve';

function triangle(): LodGeometry {
  return {
    vertexCount: 3,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    source: new Uint32Array([0, 1, 2]),
    groups: [{ slot: 0, indices: new Uint32Array([0, 1, 2]) }],
    triangles: 1,
    bounds: { min: [0, 0, 0], max: [1, 1, 0] },
  };
}

async function glb(): Promise<Uint8Array> {
  const r = await buildRigidGlb([
    { name: 'm', geo: triangle(), materials: [{ name: 'a', color: [1, 1, 1, 1] }] },
  ]);
  return r.glb;
}

describe('checkGlb', () => {
  it('accepts a GLB the builder wrote and rejects broken ones', async () => {
    const g = await glb();
    expect(checkGlb(g)).toMatchObject({ ok: true, meshes: 1, primitives: 1, images: 0 });
    expect(checkGlb(g.subarray(0, 10)).error).toMatch(/too short/);
    const bad = g.slice();
    bad[0] = 0;
    expect(checkGlb(bad).error).toMatch(/magic/);
    // cut the file: the declared length no longer matches
    expect(checkGlb(g.slice(0, g.length - 4)).error).toMatch(/length/);
  });
});

const weaponAsset = (o: Partial<AttachmentAsset> = {}): AttachmentAsset => ({
  format: 'r6-attachment',
  version: 1,
  uid: '1',
  role: 'weapon',
  kind: '7FF0E4DF',
  builtAt: '',
  model: { url: 'x', triangles: 1, primitives: 1, bounds: { min: [0, 0, 0], max: [1, 1, 1] } },
  weapon: { itemUid: '2', sockets: { B6C65665: { p: [0, 0, 0], q: [0, 0, 0, 1] } } },
  ...o,
});

describe('judgePart', () => {
  it('weapons need a valid GLB and sockets', async () => {
    const g = await glb();
    const files = (m: Record<string, Uint8Array>) => (f: string) => m[f];
    expect(judgePart(weaponAsset(), 'weapon', files({ 'model.glb': g }))).toMatchObject({
      verdict: 'ok',
      notes: ['no textures'],
    });
    expect(judgePart(weaponAsset(), 'weapon', files({})).error).toBe('model.glb missing');
    expect(judgePart(weaponAsset({ model: undefined }), 'weapon', files({})).error).toBe(
      'weapon without a model',
    );
    expect(
      judgePart(weaponAsset({ weapon: { itemUid: '2', sockets: {} } }), 'weapon', files({ 'model.glb': g }))
        .error,
    ).toBe('weapon without sockets');
    expect(judgePart(weaponAsset({ error: 'record not found' }), 'weapon', files({})).error).toBe(
      'record not found',
    );
    expect(judgePart(weaponAsset(), 'sight', files({ 'model.glb': g })).error).toMatch(/role weapon/);
  });

  it('sights need an aim, a reticle mask and (scopes) an eyepiece; iron sights and REMOVE items are empty', async () => {
    const g = await glb();
    const sight = (
      s: NonNullable<AttachmentAsset['sight']>,
      o: Partial<AttachmentAsset> = {},
    ): AttachmentAsset =>
      weaponAsset({ role: 'sight', weapon: undefined, mount: '7C0ED6ED', sight: s, ...o });
    const reticle = {
      color: [1, 0, 0] as [number, number, number],
      alphaCutoff: 0,
      textureUrl: 'r6asset://x/attachments/1/reticle_5.png',
      center: [0, 0, 0] as [number, number, number],
      size: [0.01, 0.01] as [number, number],
      uv: {
        origin: [0, 0] as [number, number],
        du: [0, 0] as [number, number],
        dv: [0, 0] as [number, number],
      },
    };
    const lens = (side: 'front' | 'rear') => ({
      side,
      center: [0, 0, 0] as [number, number, number],
      size: [0.01, 0.01] as [number, number],
      color: [0, 0, 0] as [number, number, number],
    });
    const all = { 'model.glb': g, 'reticle_5.png': new Uint8Array(1) };
    const read = (f: string) => (all as Record<string, Uint8Array>)[f];
    const holo = sight({
      category: 'nonMagnifying',
      aim: [0, 0, 0.04],
      reticles: [reticle],
      lenses: [lens('rear')],
    });
    expect(judgePart(holo, 'sight', read).verdict).toBe('ok');
    expect(judgePart(holo, 'sight', (f) => (f === 'model.glb' ? g : undefined)).error).toBe(
      'reticle texture missing',
    );
    expect(judgePart(sight({ ...holo.sight!, aim: undefined }), 'sight', read).error).toBe(
      'sight without an aim node',
    );
    const scope = sight({
      category: 'magnifying',
      aim: [0, 0, 0.04],
      reticles: [reticle],
      lenses: [lens('front')],
    });
    expect(judgePart(scope, 'sight', read).error).toBe('scope without an eyepiece lens');
    expect(judgePart(sight(scope.sight!, { model: undefined }), 'sight', read).error).toBe(
      'magnifying sight without a model',
    );
    const iron = sight({ category: 'iron', reticles: [], lenses: [] }, { model: undefined });
    expect(judgePart(iron, 'sight', read).verdict).toBe('empty');
    const none = weaponAsset({ role: 'underBarrel', weapon: undefined, none: true, model: undefined });
    expect(judgePart(none, 'underBarrel', read).verdict).toBe('empty');
    const skinned = weaponAsset({ equippedSkin: { record: '9', missing: 'part' } });
    expect(judgePart(skinned, 'weapon', read).notes).toContain('equipped skin: part not installed');
  });
});

describe('coverage rows', () => {
  const w = (o: Partial<CoverageWeapon>): CoverageWeapon => ({
    code: 1,
    slot: 2,
    parts: { weapon: '10', sight: '20', barrel: '30' },
    rounds: 1,
    ...o,
  });
  const part = (key: string, o: Partial<PartCheck>): [string, PartCheck] => [
    key,
    { key, role: 'weapon', expected: 'weapon', verdict: 'ok', notes: [], ms: 0, ...o },
  ];

  it('asks for the plain and the skinned key of every part', () => {
    expect(coverageKeys(w({ skin: '9' }), true).map((k) => k.key)).toEqual([
      '10',
      '10-9',
      '20',
      '20-9',
      '30',
      '30-9',
    ]);
    expect(coverageKeys(w({ skin: '9' }), false).map((k) => k.key)).toEqual(['10', '20', '30']);
  });

  it('folds parts into weapon and optic rows, failures first', () => {
    const parts = new Map([
      part('10', { name: 'REMINGTON R4' }),
      part('11', { verdict: 'fail', error: 'weapon has no model' }),
      part('20', { role: 'sight', expected: 'sight', name: 'EosHolo' }),
      part('30', { role: 'barrel', expected: 'barrel', verdict: 'empty' }),
    ]);
    const rows = coverageRows(
      [
        w({ weapon: 'R4-C' }),
        w({ weapon: 'R4-C', parts: { weapon: '10', sight: '20' } }),
        w({ parts: { weapon: '11' }, operator: 'ASH', weaponHash: '5' }),
      ],
      parts,
      false,
    );
    expect(rows.map((r) => [r.what, r.kind, r.loadouts, r.ok, r.empty, r.fail])).toEqual([
      ['primary of ASH (hash 5)', 'weapon', 1, 0, 0, 1],
      ['R4-C', 'weapon', 2, 1, 1, 0],
      ['EosHolo', 'optic', 2, 1, 0, 0],
    ]);
    expect(rows[0].errors).toEqual(['weapon 11: weapon has no model']);
    expect(rowName({ slot: 3 }, '!!AA12')).toBe('"AA12"');
  });
});

/** A forge stand-in over sub-files (uid → kind + payload); `unreadable` assets throw like a failed read. */
function fakeForge(
  subs: { uid: bigint; kind: number; payload?: Uint8Array }[],
  unreadable: bigint[] = [],
): Forge {
  const at = new Map(subs.map((s, i) => [s.uid, i]));
  const readErrors = { count: 0, first: undefined as string | undefined };
  return {
    index: {
      forges: [{ name: 'datapc64.forge', size: 1, mtimeMs: 1 }],
      has: (u: bigint) => at.has(u),
      locations: (u: bigint) =>
        at.has(u) ? [{ forgeName: 'datapc64.forge', asset: at.get(u) as number, sub: 0, offset: 0 }] : [],
    },
    reader: {
      readErrors,
      readAsset(a: number) {
        const s = subs[a];
        if (unreadable.includes(s.uid)) {
          readErrors.count++;
          readErrors.first ??= `datapc64.forge asset ${a}: oodle`;
          throw new Error('oodle');
        }
        return { subs: [{ uid: s.uid, kind: s.kind, payload: s.payload ?? new Uint8Array(8) }] };
      },
    },
  } as unknown as Forge;
}

describe('attachment failures (unit 129)', () => {
  const ctx = (forge: Forge, dir: string): JobContext => ({
    forge,
    cacheDir: dir,
    jobId: 't',
    kind: 'attachments',
    force: true,
    textureTier: 0,
    progress: () => undefined,
    log: () => undefined,
  });

  it('names an unknown record kind and an unreadable record', () => {
    const f = fakeForge(
      [
        { uid: 5n, kind: 0x12345678 },
        { uid: 6n, kind: 0x7ff0e4df },
      ],
      [6n],
    );
    expect(resolveAttachment(f, 5n).error).toBe('record kind 12345678 is not an attachment item');
    expect(resolveAttachment(f, 6n).error).toBe('record could not be read');
    expect(resolveAttachment(f, 7n).error).toBe('record not found');
  });

  it('caches data answers, but builds cut by failed reads write no manifest', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'u129-'));
    try {
      const f = fakeForge(
        [
          { uid: 5n, kind: 0x12345678 },
          { uid: 6n, kind: 0x7ff0e4df },
        ],
        [6n],
      );
      const a = await buildAttachment(ctx(f, dir), '5');
      expect(a.error).toBe('record kind 12345678 is not an attachment item');
      const info = JSON.parse(fs.readFileSync(path.join(dir, 'attachments', '5', 'build.json'), 'utf8'));
      expect(info).toMatchObject({ version: 2, complete: true });
      expect((await buildAttachment(ctx(f, dir), '7')).error).toBe('record not found');
      await expect(buildAttachment(ctx(f, dir), '6')).rejects.toThrow(
        /record could not be read: 1 forge read failed \(first since the index opened: datapc64.forge asset 1: oodle\)/,
      );
      expect(fs.existsSync(path.join(dir, 'attachments', '6', 'manifest.json'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('class-26 reticles (unit 129)', () => {
  const u64 = (kind: number, ref: bigint, tail = 0) => {
    const b = new Uint8Array(12 + tail);
    const d = new DataView(b.buffer);
    d.setUint32(0, kind, true);
    d.setBigUint64(4, ref, true);
    return b;
  };

  it('finds the mask behind the material component: material → 610370C5 → texture spec → map', async () => {
    // Glaz's Y11S4 EosHolo reticle material and its chain
    const [MAT, COMP, SPEC, MAP, OTHER] = [
      0x5f8eeeebc8n,
      0x5f8eeed3a0n,
      0x5f8eeed395n,
      0x5f8eeed396n,
      0x4282f62686n,
    ];
    const f = fakeForge([
      { uid: MAT, kind: 0x505a2021, payload: u64(0x505a2021, COMP, 8) },
      { uid: COMP, kind: KIND_RETICLE_MASK, payload: u64(KIND_RETICLE_MASK, SPEC, 1) },
      { uid: SPEC, kind: 0x87ce3d94 },
      { uid: OTHER, kind: 0x505a2021 },
    ]);
    const resolveSpec = async (_f: Forge, spec: bigint) => (spec === SPEC ? MAP : undefined);
    expect(await reticleMask(f, MAT, { resolveSpec })).toBe(MAP);
    expect(await reticleMask(f, OTHER, { resolveSpec })).toBeUndefined();
  });

  it('turns a distance field into an alpha mask (median of the channels, upscaled)', () => {
    // 8×8 field of a disc of radius 2 texels around (4, 4): 0.5 at the edge, 1 texel = 0.125
    const n = 8;
    const rgba = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const d = 2 - Math.hypot(x + 0.5 - 4, y + 0.5 - 4);
        const v = Math.round(Math.min(1, Math.max(0, 0.5 + d * 0.125)) * 255);
        const i = (y * n + x) * 4;
        // MSDF corner noise: one channel off; the median ignores it
        rgba.set([v, x === 0 ? 255 : v, v, 255], i);
      }
    const m = msdfMask(rgba, n, n, 4);
    expect([m.width, m.height]).toEqual([32, 32]);
    const alpha = (x: number, y: number) => m.rgba[(y * 32 + x) * 4 + 3];
    expect(alpha(16, 16)).toBe(255); // centre
    expect(alpha(1, 16)).toBe(0); // outside, where the noisy channel is 1
    expect(alpha(31, 31)).toBe(0);
    expect(m.rgba[0]).toBe(255); // white
  });
});

describe('selectCoverageWeapons (R6_COVERAGE_CODES, unit 141)', () => {
  const w = (code: number, weapon: string): CoverageWeapon => ({
    code,
    slot: 2,
    weapon,
    parts: {},
    rounds: 1,
  });
  const all = [w(10030685, 'a'), w(10048442, 'b'), w(9429324, 'c'), w(9636829, 'd'), w(10050079, 'e')];
  const names = (r: { weapons: CoverageWeapon[] }) => r.weapons.map((x) => x.weapon).join('');

  it('defaults to the Y11S3 codes; old codes, spaces and duplicates work', () => {
    expect(selectCoverageWeapons(all, undefined)).toMatchObject({ codes: [10030685, 10048442] });
    expect(names(selectCoverageWeapons(all, undefined))).toBe('ab');
    expect(names(selectCoverageWeapons(all, '  '))).toBe('ab');
    expect(selectCoverageWeapons(all, '9429324, 9636829 9429324')).toMatchObject({
      codes: [9429324, 9636829],
    });
    expect(names(selectCoverageWeapons(all, '9429324,9636829'))).toBe('cd');
    expect(names(selectCoverageWeapons(all, ' 9636829 '))).toBe('d');
    expect(selectCoverageWeapons(all, 'ALL')).toMatchObject({ codes: 'all' });
    expect(names(selectCoverageWeapons(all, 'all'))).toBe('abcde');
  });

  it('fails loudly on bad entries and on codes the file does not have', () => {
    expect(() => selectCoverageWeapons(all, '9429324,abc')).toThrow(/not build codes: abc/);
    expect(() => selectCoverageWeapons(all, '1.5')).toThrow(/not build codes: 1.5/);
    expect(() => selectCoverageWeapons(all, '0')).toThrow(/not build codes: 0/);
    expect(() => selectCoverageWeapons(all, '8605680')).toThrow(
      'R6_COVERAGE_CODES 8605680: no weapon of build 8605680 in the parts file (it has 9429324, 9636829, 10030685, 10048442, 10050079)',
    );
    // a mix fails too: nothing is skipped silently
    expect(() => selectCoverageWeapons(all, '9429324,8605680,8583286')).toThrow(
      /no weapon of build 8605680, 8583286 in the parts file/,
    );
    expect(() => selectCoverageWeapons([], 'all')).toThrow(/no weapons/);
    expect(() => selectCoverageWeapons([], undefined)).toThrow(/it has none/);
  });
});
