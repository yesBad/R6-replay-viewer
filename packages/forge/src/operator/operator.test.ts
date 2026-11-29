import fs from 'node:fs';
import path from 'node:path';
import { cacheUrl, operatorImageUrl } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { openForge } from '../core/forge';
import { decodePng } from '../core/png';
import { readExact } from '../extract/subfiles';
import {
  bc1TexturePayload,
  corpusOperatorUids,
  createFakeForge,
  descriptorPayload,
  heroRecordPayload,
  imageObjectPayload,
  KIND_DESCRIPTOR,
  KIND_GUI_LOW,
  KIND_GUI_MEDIUM,
  KIND_HERO,
  KIND_IMAGE,
} from '../extract/testing';
import {
  extractOperatorImage,
  flipRowsInPlace,
  heroImagesFromRecord,
  parseImageDescriptor,
  readPngSize,
  resolveImageChain,
  scanHeroImages,
} from '.';

// icon 0x1000 → desc 0x1001 → tiers 0x1010 (16×16 medium, listed first) + 0x1011 (8×8 low)
// portrait 0x2000 → desc 0x2001 (in another asset) → tier 0x2010 (8×16, red top half / blue bottom half)
// hero record 0x3000 → [icon 0x1000, portrait 0x2000]
const half = (_bx: number, by: number, h: number) => (by < h / 8 ? 'red' : 'blue');
function fakeUi() {
  return createFakeForge({
    'datapc64.forge': [
      [{ uid: 0x3000n, kind: KIND_HERO, payload: heroRecordPayload('THERMITE', [0x1000n, 0x2000n]) }],
      [
        {
          uid: 0x2001n,
          kind: KIND_DESCRIPTOR,
          payload: descriptorPayload(8, 16, [{ uid: 0x2010n, byteSize: 64 }], 2),
        },
      ],
    ],
    'datapc64_ondemand_playgo.forge': [
      [
        { uid: 0x1000n, kind: KIND_IMAGE, payload: imageObjectPayload(0x1001n) },
        {
          uid: 0x1001n,
          kind: KIND_DESCRIPTOR,
          payload: descriptorPayload(16, 16, [
            { uid: 0x1010n, byteSize: 128 },
            { uid: 0x1011n, byteSize: 32 },
          ]),
        },
      ],
      [{ uid: 0x2000n, kind: KIND_IMAGE, payload: imageObjectPayload(0x2001n) }],
    ],
    'datapc64_merged_playgo_bnk_guitextures0.forge': [
      [{ uid: 0x1011n, kind: KIND_GUI_LOW, payload: bc1TexturePayload(KIND_GUI_LOW, 8, 8, () => 'green') }],
      [
        {
          uid: 0x2010n,
          kind: KIND_GUI_LOW,
          payload: bc1TexturePayload(KIND_GUI_LOW, 8, 16, (bx, by) => half(bx, by, 16)),
        },
      ],
    ],
    'datapc64_merged_playgo_bnk_guitextures1.forge': [
      [
        {
          uid: 0x1010n,
          kind: KIND_GUI_MEDIUM,
          payload: bc1TexturePayload(KIND_GUI_MEDIUM, 16, 16, (bx, by) =>
            bx === 0 && by === 0 ? 'blue' : 'red',
          ),
        },
      ],
    ],
  });
}

function pixel(file: string, x: number, y: number): number[] {
  const img = decodePng(new Uint8Array(fs.readFileSync(file)));
  const o = (y * img.width + x) * 4;
  return [...img.rgba.subarray(o, o + 4)];
}

describe('image descriptor', () => {
  it('parses the measured layout', () => {
    const d = parseImageDescriptor(
      descriptorPayload(192, 192, [
        { uid: 0x18423013a5n, byteSize: 0x2400 },
        { uid: 0x18423013a6n, byteSize: 0x9000 },
      ]),
    );
    expect(d).toEqual({
      width: 192,
      height: 192,
      tiers: [
        { uid: 0x18423013a5n, byteSize: 0x2400 },
        { uid: 0x18423013a6n, byteSize: 0x9000 },
      ],
    });
  });

  it('rejects payloads without the marker or with bad counts', () => {
    expect(parseImageDescriptor(new Uint8Array(200))).toBeUndefined();
    const p = descriptorPayload(64, 64, [{ uid: 5n, byteSize: 1 }]);
    new DataView(p.buffer).setUint32(57 + 20, 9, true); // tierCount > cap
    expect(parseImageDescriptor(p)).toBeUndefined();
  });
});

describe('operator images (fake forge)', () => {
  it('resolves the chain object → descriptor → tiers (descriptor may live in another forge)', () => {
    const f = fakeUi();
    expect(resolveImageChain(f, 0x1000n)).toMatchObject({
      descriptorUid: 0x1001n,
      width: 16,
      height: 16,
      tierUids: [0x1010n, 0x1011n],
    });
    expect(resolveImageChain(f, '8192')?.tierUids).toEqual([0x2010n]); // 0x2000, decimal string
    expect(resolveImageChain(f, 0x1001n)?.tierUids).toEqual([0x1010n, 0x1011n]); // descriptor itself
    expect(resolveImageChain(f, 0x1011n)?.tierUids).toEqual([0x1011n]); // a texture itself
    expect(resolveImageChain(f, 0x9999n)).toBeUndefined();
  });

  it('writes PNG tiers smallest → largest with cache URLs; square icons are flipped too', async () => {
    const dir = scratchDir('07-op-icon');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const r = await extractOperatorImage(fakeUi(), String(0x1000n), dir);
    expect(r.uid).toBe('4096');
    expect(r.tiers.map((t) => [t.w, t.h])).toEqual([
      [8, 8],
      [16, 16],
    ]);
    expect(r.tiers.map((t) => t.file)).toEqual(['ui/operators/4096_0.png', 'ui/operators/4096_1.png']);
    expect(r.tiers[1].url).toBe(operatorImageUrl('4096', 1));
    expect(r.tiers[0].url).toBe(cacheUrl('ui/operators/4096_0.png'));
    expect(pixel(path.join(dir, r.tiers[0].file), 3, 3)).toEqual([0, 255, 0, 255]);
    const big = path.join(dir, r.tiers[1].file);
    expect(pixel(big, 1, 14)).toEqual([0, 0, 255, 255]); // stored bottom-up: the first block ends bottom-left
    expect(pixel(big, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(pixel(big, 10, 10)).toEqual([255, 0, 0, 255]);
  });

  it('flips non-square (photographic) images vertically; flipY: false keeps the stored rows', async () => {
    const dir = scratchDir('07-op-portrait');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const f = fakeUi();
    const r = await extractOperatorImage(f, '8192', dir);
    expect(r.tiers.map((t) => [t.w, t.h])).toEqual([[8, 16]]);
    const file = path.join(dir, r.tiers[0].file);
    expect(pixel(file, 2, 1).slice(0, 3)).toEqual([0, 0, 255]); // stored bottom-up: blue ends on top
    expect(pixel(file, 2, 14).slice(0, 3)).toEqual([255, 0, 0]);
    const noFlip = await extractOperatorImage(f, '8192', dir, { force: true, flipY: false });
    expect(pixel(path.join(dir, noFlip.tiers[0].file), 2, 1).slice(0, 3)).toEqual([255, 0, 0]);
  });

  it('reuses cached PNGs of the right size, re-decodes when forced', async () => {
    const dir = scratchDir('07-op-cache');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const f = fakeUi();
    const r = await extractOperatorImage(f, '4096', dir);
    const file = path.join(dir, r.tiers[1].file);
    const t = new Date(2000, 0, 1);
    fs.utimesSync(file, t, t);
    await extractOperatorImage(f, '4096', dir);
    expect(fs.statSync(file).mtimeMs).toBe(t.getTime());
    await extractOperatorImage(f, '4096', dir, { force: true });
    expect(fs.statSync(file).mtimeMs).not.toBe(t.getTime());
    expect(readPngSize(file)).toEqual({ w: 16, h: 16 });
  });

  it('numbers tiers contiguously when a tier texture is missing, empty result for unknown uids', async () => {
    const dir = scratchDir('07-op-missing');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const f = createFakeForge({
      a: [
        [
          { uid: 0x10n, kind: KIND_IMAGE, payload: imageObjectPayload(0x11n) },
          {
            uid: 0x11n,
            kind: KIND_DESCRIPTOR,
            payload: descriptorPayload(16, 16, [
              { uid: 0x20n, byteSize: 32 },
              { uid: 0x21n, byteSize: 128 },
            ]),
          },
        ],
      ],
      b: [
        [
          {
            uid: 0x21n,
            kind: KIND_GUI_MEDIUM,
            payload: bc1TexturePayload(KIND_GUI_MEDIUM, 16, 16, () => 'red'),
          },
        ],
      ],
    });
    const logs: string[] = [];
    const r = await extractOperatorImage(f, '16', dir, { log: (m) => logs.push(m) });
    expect(r.tiers.map((t) => [t.file, t.w])).toEqual([['ui/operators/16_0.png', 16]]);
    expect(logs.join('\n')).toMatch(/missing/);
    expect((await extractOperatorImage(f, '999', dir)).tiers).toEqual([]);
  });

  it('flipRowsInPlace swaps rows', () => {
    const px = Uint8Array.from([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    flipRowsInPlace(px, 1, 3);
    expect([...px]).toEqual([3, 3, 3, 3, 2, 2, 2, 2, 1, 1, 1, 1]);
  });
});

describe('hero records (fake forge)', () => {
  it('classifies icon and portrait from the record image list', () => {
    const f = fakeUi();
    const rec = f.read(0x3000n);
    const h = heroImagesFromRecord(f, 0x3000n, rec?.payload as Uint8Array);
    expect(h).toMatchObject({ heroUid: '12288', label: 'THERMITE', roleImage: '4096', rolePortrait: '8192' });
    expect(h.images).toEqual([
      { uid: '4096', w: 16, h: 16 },
      { uid: '8192', w: 8, h: 16 },
    ]);
  });

  it('scans the hero forge and extra hero uids', () => {
    const f = fakeUi();
    expect(scanHeroImages(f).map((h) => h.heroUid)).toEqual(['12288']);
    expect(scanHeroImages(f, { forges: [] }).length).toBe(0);
    expect(
      scanHeroImages(f, { forges: [], heroUids: ['12288', 'junk', '1'] }).map((h) => h.roleImage),
    ).toEqual(['4096']);
  });

  it('readExact survives a wrapped (u16) sub-file number in the index', () => {
    const f = fakeUi();
    // simulate the >65 535-sub-file wrap: point the descriptor's entry at sub 0 of its asset
    const e = f.index.find(0x1001n);
    f.index.d.entrySub[e] = 0;
    expect(f.read(0x1001n)?.uid).toBe(0x1000n); // the plain read returns the wrong sub-file
    expect(readExact(f, 0x1001n)?.uid).toBe(0x1001n);
    expect(resolveImageChain(f, 0x1000n)?.tierUids).toEqual([0x1010n, 0x1011n]);
  });
});

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('operator images (real install)', () => {
  it('extracts the verified roleimage / roleportrait chains (forge-format.md §5)', async () => {
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    try {
      const dir = scratchDir('07-op-real');
      const icon = await extractOperatorImage(forge, '104189662110', dir, { force: true });
      expect(icon.tiers.map((t) => [t.w, t.h])).toEqual([
        [96, 96],
        [192, 192],
      ]);
      const portrait = await extractOperatorImage(forge, '104189662136', dir, { force: true });
      expect(portrait.tiers.map((t) => [t.w, t.h])).toEqual([[436, 736]]);
      for (const t of [...icon.tiers, ...portrait.tiers]) {
        const img = decodePng(new Uint8Array(fs.readFileSync(path.join(dir, t.file))));
        let opaque = 0;
        for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i] > 200) opaque++;
        expect(opaque / (img.width * img.height)).toBeGreaterThan(0.2);
      }
    } finally {
      forge.close();
    }
  }, 120_000);

  it('hero records cover every roleimage / roleportrait in the corpus', async () => {
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    try {
      const heroes = scanHeroImages(forge);
      const icons = new Set(heroes.map((h) => h.roleImage));
      const portraits = new Set(heroes.map((h) => h.rolePortrait));
      const c = corpusOperatorUids();
      console.log(
        `hero records ${heroes.length}; corpus ${c.rounds} rounds, ${c.roleImages.size} icons, ${c.rolePortraits.size} portraits`,
      );
      expect(heroes.length).toBeGreaterThan(250);
      expect(c.roleImages.size).toBeGreaterThan(10);
      expect([...c.roleImages].filter((u) => !icons.has(u))).toEqual([]);
      expect([...c.rolePortraits].filter((u) => !portraits.has(u))).toEqual([]);
    } finally {
      forge.close();
    }
  }, 120_000);
});
