/**
 * Real-data checks (R6_REAL=1): the particle sprite library built from the install. Writes the library
 * to %TEMP%/r6-e2e/fx-library (never to the game folder, never to the app's asset cache).
 */
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import {
  FX_ATLAS_GRID,
  FX_ATLAS_MAX_ROWS,
  FX_ATLAS_RESERVED,
  forgeFxSource,
  readEffectInfo,
  readFxLibrary,
  writeFxLibraryDir,
} from './library';
import {
  FX_BLOOD_EFFECTS,
  FX_DECODED_EFFECTS,
  FX_GADGET_EFFECTS,
  FX_IMPACT_EFFECTS,
  FX_SPRITE_TABLE,
} from './sprites';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('fx sprite library (real install)', () => {
  let forge: Forge;
  const out = scratchDir('fx-library');
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('every effect of the table is a particle system that references textures', () => {
    const src = forgeFxSource(forge);
    for (const [name, uid] of [...Object.entries(FX_GADGET_EFFECTS), ...Object.entries(FX_IMPACT_EFFECTS)]) {
      const info = readEffectInfo(src, BigInt(uid));
      expect(info, name).toBeDefined();
      expect(info?.textures.length, name).toBeGreaterThan(0);
    }
  });

  it('resolves and verifies every sprite of the table', async () => {
    const lib = await writeFxLibraryDir(forgeFxSource(forge), out, { textureTier: 2 });
    fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(lib.stats, null, 1));
    expect(lib.stats.missing).toEqual([]);
    // every sprite's sheet is referenced by the effect it is attributed to
    expect(lib.stats.unverified).toEqual([]);
    expect(lib.sprites.map((s) => s.key)).toEqual(FX_SPRITE_TABLE.map((s) => s.key));
    // unit 52: the atlas grows by rows so no emitter's sheet is dropped
    expect(lib.stats.cells).toBeLessThanOrEqual(FX_ATLAS_GRID * FX_ATLAS_MAX_ROWS - FX_ATLAS_RESERVED);
    const rows = lib.atlas.rows ?? FX_ATLAS_GRID;
    expect(lib.atlas.height).toBe(rows * lib.atlas.cell);
    expect(rows * FX_ATLAS_GRID).toBeGreaterThanOrEqual(lib.stats.cells + FX_ATLAS_RESERVED);
    const by = new Map<string, (typeof lib.sprites)[number]>(lib.sprites.map((s) => [s.key, s]));
    // sheet grids measured on Y11S3 (detected, not tabled)
    const grids: Record<string, [number, number]> = {
      smoke: [8, 4],
      cloud: [8, 4],
      flame: [8, 4],
      fireball: [8, 8],
      dust: [4, 4],
      debris: [4, 2],
      'impact.water.dust': [8, 4],
    };
    for (const [k, g] of Object.entries(grids)) expect(by.get(k)?.grid, k).toEqual(g);
    // flipbooks and variant sets are sub-sampled to at most 16 cells (or the entry's own cap)
    const caps = new Map(FX_SPRITE_TABLE.map((s) => [s.key as string, s.max ?? 16]));
    for (const s of lib.sprites) {
      expect(s.count, s.key).toBeGreaterThan(0);
      expect(s.count, s.key).toBeLessThanOrEqual(16);
      if (s.mode === 'variants')
        expect(s.count, s.key).toBe(Math.min(16, caps.get(s.key) ?? 16, s.sheetFrames));
    }
    expect(readFxLibrary(out)?.stats.sprites).toBe(lib.sprites.length);
    // unit 50: every effect the renderer's recipes come from is in the library with its role and emitters
    for (const role of Object.keys(FX_DECODED_EFFECTS)) {
      const e = lib.effects.find((x) => x.role === role);
      expect(e, role).toBeDefined();
      if (role !== 'flashPop') expect(e?.emitters?.length, role).toBeGreaterThan(0);
    }
    // the player-hit effect: mist, spray, burst, a blank and two droplet emitters (docs/research/fx.md)
    const blood = lib.effects.find((x) => x.role === 'blood');
    expect(blood?.uid).toBe(FX_BLOOD_EFFECTS.hit.toString());
    expect(blood?.emitters?.map((m) => m.sprite ?? '-')).toEqual([
      'blood.mist',
      'blood.spray',
      'blood.burst',
      '-',
      'blood.drops',
      'blood.drops',
    ]);
    expect(blood?.emitters?.[4].spawn?.burst).toBe(true);
    expect(blood?.emitters?.[4].speed).toEqual([3, 4]);
    // unit 52: the effect sets' lights (docs/research/fx.md § Effect lights)
    const light = (role: string) => lib.lights?.find((l) => l.role === role);
    expect(light('frag')?.color).toEqual([1, 0.4524, 0.2143]);
    expect(light('frag')?.radius).toBe(5);
    expect(light('frag')?.curve?.t.at(-1)).toBe(1);
    expect(light('stun')?.radius).toBe(8);
    expect(light('muzzle')?.radius).toBeCloseTo(2.4, 1);
    // unit 52: the muzzle flash mesh's material (docs/research/fx.md § Muzzle flash)
    const flash = lib.meshes?.find((m) => m.role === 'muzzle');
    expect(flash?.map).toBe('141709239972');
    expect(flash?.emissiveColor).toEqual([0.9804, 0.8745, 0.4902]);
    expect(flash?.emissiveStrength).toBeCloseTo(0.9229, 3);
    expect(flash?.intensity).toBe(16);
    expect(flash?.opacity).toBeCloseTo(15 / 255, 3);
    // unit 52: surface responses → impact families (the Outback breakables' most common responses)
    expect(lib.surfaces?.['3867602270']).toBe('wood');
    expect(lib.surfaces?.['3275350626']).toBe('dust');
    expect(lib.surfaces?.['3867602264']).toBe('metal');
    expect(lib.surfaces?.['3867602281']).toBe('plaster');
    expect(Object.keys(lib.surfaces ?? {}).length).toBeGreaterThan(50);
  });

  it('reads the metal sparks colour table of the metal impact effect', () => {
    const info = readEffectInfo(forgeFxSource(forge), BigInt(FX_IMPACT_EFFECTS.metal));
    // first entry [A, R, G, B] of the 21-entry table: hot orange
    const sparks = info?.luts.find((l) => l.n === 21);
    expect(sparks?.samples[0]).toEqual([0.933, 1, 0.494, 0.243]);
  });
});

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('fx emitters (real install)', () => {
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

  it('decodes the frag: burst sparks, falling debris and a ring', () => {
    const e = readEffectInfo(forgeFxSource(forge), BigInt(FX_GADGET_EFFECTS.frag))?.emitters ?? [];
    expect(e.length).toBe(15);
    const sparks = e.find((m) => m.spawn?.burst && m.spawn.count[0] === 150);
    expect(sparks?.life).toEqual([0.25, 1]);
    expect(sparks?.cone).toBeCloseTo(Math.PI, 2);
    const debris = e.find((m) => m.spawn?.count[0] === 75);
    expect(debris?.accel?.[0]).toEqual([0, 0, -9.81]);
    expect(debris?.sheet?.grid).toEqual([4, 2]);
  });

  it('decodes the render flags and sub-emitter events (unit 52)', () => {
    const src = forgeFxSource(forge);
    const nitro = readEffectInfo(src, BigInt(FX_GADGET_EFFECTS.nitro))?.emitters ?? [];
    // the fireball is alpha-blended and emissive (not a lit tan puff)
    const ballMap = FX_SPRITE_TABLE.find((s) => s.key === 'fx.ball')?.map.toString();
    const ball = nitro.find((m) => m.map === ballMap);
    expect(ball?.render).toMatchObject({ blend: 4, additive: false, emissive: true });
    // frag: E4 spawns E14 and E10 spawns ten E13 during their life; E11 / E12 are distortion
    const frag = readEffectInfo(src, BigInt(FX_GADGET_EFFECTS.frag))?.emitters ?? [];
    expect(frag[4].events?.map((e) => [e.type, e.child])).toEqual([[2, 14]]);
    expect(frag[10].events?.map((e) => [e.type, e.child, e.count])).toEqual([[2, 13, 10]]);
    expect(frag[11].render?.distortion).toBe(true);
    expect(frag[12].render?.distortion).toBe(true);
    // spawnsChild marks exactly the emitters with an event link
    for (const [i, m] of frag.entries()) expect(!!m.spawnsChild, `E${i}`).toBe(!!m.events?.length);
  });

  it('decodes the smoke grenade: 14 s puffs fading over their last fifth', () => {
    const e = readEffectInfo(forgeFxSource(forge), BigInt(FX_GADGET_EFFECTS.smoke))?.emitters ?? [];
    expect(e.length).toBe(31);
    const lives = e.filter((m) => m.life).map((m) => m.life?.[0]);
    expect(Math.max(...(lives as number[]))).toBeGreaterThanOrEqual(13);
  });
});
