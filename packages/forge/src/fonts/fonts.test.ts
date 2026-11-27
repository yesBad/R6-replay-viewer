import fs from 'node:fs';
import path from 'node:path';
import { cacheUrl } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { openForge } from '../core/forge';
import { createFakeForge, fontResourcePayload, KIND_FONT, syntheticFont } from '../extract/testing';
import {
  carveFont,
  decodeMacRoman,
  extractFonts,
  extractFontsDetailed,
  findSfnt,
  fontCssWeight,
  fontFamilyOf,
  fontFileName,
  MAC_ROMAN_HIGH,
  parseSfntDirectory,
  readFontMeta,
  verifySfntChecksums,
} from '.';

describe('sfnt parsing (synthetic)', () => {
  const font = syntheticFont({
    family: 'ScoutCond',
    subfamily: 'Bold',
    typographicFamily: 'ScoutCond',
    typographicSubfamily: 'Bold',
    postScriptName: 'ScoutCond-Bold',
    weightClass: 450,
  });

  it('parses the table directory and verifies checksums', () => {
    const info = parseSfntDirectory(font);
    expect(info?.ext).toBe('ttf');
    expect(info?.tables.map((t) => t.tag)).toContain('name');
    expect(info?.byteLength).toBeLessThanOrEqual(font.length);
    const ck = verifySfntChecksums(font);
    expect(ck.tablesBad).toEqual([]);
    expect(ck.wholeOk).toBe(true);
  });

  it('detects corruption via checksums', () => {
    const bad = font.slice();
    bad[bad.length - 5] ^= 0xff;
    expect(verifySfntChecksums(bad).wholeOk).toBe(false);
  });

  it('reads names, weight and style', () => {
    const info = parseSfntDirectory(font);
    const meta = readFontMeta(font, info as NonNullable<typeof info>);
    expect(meta.family).toBe('ScoutCond');
    expect(meta.postScriptName).toBe('ScoutCond-Bold');
    expect(meta.weight).toBe(450);
    expect(meta.italic).toBe(false);
    expect(fontFamilyOf(meta)).toBe('ScoutCond');
    // style says Bold but usWeightClass is 450 (as in the game's Scout fonts) → CSS 700
    expect(fontCssWeight(meta)).toBe(700);
    expect(fontFileName(meta)).toBe('ScoutCond-Bold.ttf');
  });

  it('finds and carves a font embedded in a 0x9770EC87 payload', () => {
    const payload = fontResourcePayload(font);
    expect(findSfnt(payload)?.at).toBe(8);
    const c = carveFont(payload);
    expect(c?.bytes.length).toBe(font.length);
    expect(Buffer.compare(Buffer.from(c?.bytes as Uint8Array), Buffer.from(font))).toBe(0);
  });

  it('carves exactly the declared length when trailing bytes follow', () => {
    const payload = new Uint8Array(fontResourcePayload(font).length + 64);
    payload.set(fontResourcePayload(font));
    expect(carveFont(payload)?.bytes.length).toBe(font.length);
  });

  it('rejects magic bytes without a valid table directory', () => {
    const junk = new Uint8Array(256);
    junk.set([0, 1, 0, 0, 0, 3], 8);
    expect(findSfnt(junk)).toBeUndefined();
    // truncated font: tables run past the end
    expect(carveFont(fontResourcePayload(font).subarray(0, 100))).toBeUndefined();
  });

  it('names families like the game fonts', () => {
    const base = { weight: 400, italic: false, ext: 'ttf' as const, tables: [] };
    // nameID 1 "Scout-Regular", no typographic family → "Scout"
    expect(fontFamilyOf({ ...base, family: 'Scout-Regular', subfamily: 'Regular' })).toBe('Scout');
    // typographic subfamily with a width → keep the nameID 1 family
    expect(
      fontFamilyOf({
        ...base,
        family: 'Noto Sans Cond',
        subfamily: 'Bold',
        typographicFamily: 'Noto Sans',
        typographicSubfamily: 'Condensed Bold',
      }),
    ).toBe('Noto Sans Cond');
    // nameID 17 without 16 still names the style
    const mono = {
      ...base,
      family: 'ScoutMonoNumCond',
      subfamily: 'Regular',
      typographicSubfamily: 'Bold',
      weight: 450,
    };
    expect(fontFileName(mono)).toBe('ScoutMonoNumCond-Bold.ttf');
    expect(fontCssWeight(mono)).toBe(700);
  });

  it('decodes Mac Roman name records (all 128 high bytes)', () => {
    expect(MAC_ROMAN_HIGH.length).toBe(128);
    expect(decodeMacRoman(Uint8Array.of(0x53, 0x80, 0xa5, 0xf0, 0xf5, 0xff))).toBe('SÄ•ıˇ');
  });

  it('reads italic and CFF flavour', () => {
    const f = syntheticFont({ family: 'ScoutCond Italic', subfamily: 'Italic', italic: true, cff: true });
    const c = carveFont(fontResourcePayload(f));
    expect(c?.meta.italic).toBe(true);
    expect(c?.meta.ext).toBe('otf');
    expect(fontFamilyOf(c?.meta as NonNullable<typeof c>['meta'])).toBe('ScoutCond');
  });
});

describe('extractFonts (fake forge)', () => {
  const regular = syntheticFont({ family: 'ScoutCond', subfamily: 'Regular' });
  const bold = syntheticFont({ family: 'ScoutCond', subfamily: 'Bold', weightClass: 700 });
  const boldAlt = syntheticFont({
    family: 'ScoutCond',
    subfamily: 'Bold',
    weightClass: 700,
    postScriptName: 'Alt',
  });
  const forge = createFakeForge({
    'datapc64_ui_playgo.forge': [
      [
        { uid: 0x100n, kind: KIND_FONT, payload: fontResourcePayload(regular) },
        { uid: 0x101n, kind: 0x12345678, payload: new Uint8Array(64) },
      ],
      [
        { uid: 0x102n, kind: KIND_FONT, payload: fontResourcePayload(bold) },
        { uid: 0x103n, kind: KIND_FONT, payload: fontResourcePayload(regular) }, // duplicate content
        { uid: 0x104n, kind: KIND_FONT, payload: fontResourcePayload(boldAlt) }, // same name, other bytes
      ],
    ],
    'datapc64.forge': [[{ uid: 0x200n, kind: KIND_FONT, payload: fontResourcePayload(bold) }]],
  });

  it('writes deduplicated fonts under ui/fonts with cache URLs', async () => {
    const dir = scratchDir('07-fonts-fake');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const fonts = await extractFonts(forge, dir);
    expect(fonts.map((f) => [f.family, f.weight, f.style])).toEqual([
      ['ScoutCond', 400, 'normal'],
      ['ScoutCond', 700, 'normal'],
      ['ScoutCond', 700, 'normal'],
    ]);
    expect(fonts.map((f) => f.file).sort()).toEqual([
      'ui/fonts/ScoutCond-Bold-104.ttf',
      'ui/fonts/ScoutCond-Bold.ttf',
      'ui/fonts/ScoutCond-Regular.ttf',
    ]);
    for (const f of fonts) {
      expect(f.url).toBe(cacheUrl(f.file));
      const bytes = new Uint8Array(fs.readFileSync(path.join(dir, f.file)));
      expect(verifySfntChecksums(bytes).wholeOk).toBe(true);
    }
    // only UI forges are scanned by default (0x200 lives in datapc64.forge)
    const detailed = await extractFontsDetailed(forge, dir);
    expect(detailed.map((f) => f.uid)).not.toContain(String(0x200n));
  });

  it('keeps cached files (no rewrite) unless forced', async () => {
    const dir = scratchDir('07-fonts-cache');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    await extractFonts(forge, dir);
    const file = path.join(dir, 'ui', 'fonts', 'ScoutCond-Regular.ttf');
    const t = new Date(2000, 0, 1);
    fs.utimesSync(file, t, t);
    await extractFonts(forge, dir);
    expect(fs.statSync(file).mtimeMs).toBe(t.getTime());
    await extractFonts(forge, dir, { force: true });
    expect(fs.statSync(file).mtimeMs).not.toBe(t.getTime());
    // same size, different bytes (e.g. a patched font) → rewritten
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 1] ^= 0xff;
    fs.writeFileSync(file, bytes);
    await extractFonts(forge, dir);
    expect(verifySfntChecksums(new Uint8Array(fs.readFileSync(file))).wholeOk).toBe(true);
  });
});

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('extractFonts (real install)', () => {
  it('carves the Scout family and the Noto fallbacks with valid sfnt structure', async () => {
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    try {
      const dir = scratchDir('07-fonts-real');
      const fonts = await extractFontsDetailed(forge, dir);
      console.log(`fonts: ${fonts.length} → ${dir}`);
      expect(fonts.length).toBeGreaterThanOrEqual(20);
      const fam = new Set(fonts.map((f) => f.family));
      for (const f of ['ScoutCond', 'Scout', 'ScoutMonoNum', 'ScoutCondMonoNum', 'Noto Sans'])
        expect(fam).toContain(f);
      const sc = fonts.filter((f) => f.family === 'ScoutCond');
      expect(sc.map((f) => `${f.weight}/${f.style}`).sort()).toEqual([
        '400/italic',
        '400/normal',
        '700/normal',
      ]);
      for (const f of fonts) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(dir, f.file)));
        const info = parseSfntDirectory(bytes);
        expect(info, f.file).toBeDefined();
        const ck = verifySfntChecksums(bytes);
        expect(ck.tablesBad, f.file).toEqual([]);
        expect(ck.wholeOk, f.file).toBe(true);
        // family read from the name table
        const meta = readFontMeta(bytes, info as NonNullable<typeof info>);
        expect(meta.family ?? meta.typographicFamily).toBeTruthy();
        expect(fontFamilyOf(meta)).toBe(f.family);
      }
    } finally {
      forge.close();
    }
  }, 180_000);
});
