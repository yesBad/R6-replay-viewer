import fs from 'node:fs';
import path from 'node:path';
import type { AssetManifest, ExtractionProgress } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { openForge } from '../core/forge';
import { decodePng } from '../core/png';
import { verifySfntChecksums } from '../fonts';
import { collectOperatorUids, gameDataOperatorImageUids, OPERATOR_CACHE_VERSION, runUiJob } from '.';
import { contactSheet } from './sheet';
import { scanU64 } from './subfiles';
import {
  bc1TexturePayload,
  corpusOperatorUids,
  createFakeForge,
  descriptorPayload,
  fontResourcePayload,
  heroRecordPayload,
  imageObjectPayload,
  KIND_DESCRIPTOR,
  KIND_FONT,
  KIND_GUI_LOW,
  KIND_GUI_MEDIUM,
  KIND_HERO,
  KIND_IMAGE,
  syntheticFont,
} from './testing';

type Progress = Omit<ExtractionProgress, 'jobId' | 'kind' | 'key' | 'state'>;

function fakeInstall() {
  const icon = (uid: bigint, desc: bigint, low: bigint, med: bigint) => [
    [
      { uid, kind: KIND_IMAGE, payload: imageObjectPayload(desc) },
      {
        uid: desc,
        kind: KIND_DESCRIPTOR,
        payload: descriptorPayload(16, 16, [
          { uid: low, byteSize: 32 },
          { uid: med, byteSize: 128 },
        ]),
      },
    ],
  ];
  return createFakeForge({
    'datapc64.forge': [
      [
        { uid: 0x5000n, kind: KIND_HERO, payload: heroRecordPayload('ASH', [0x1000n, 0x2000n]) },
        { uid: 0x5001n, kind: KIND_HERO, payload: heroRecordPayload('MUTE', [0x1100n]) },
      ],
    ],
    'datapc64_ondemand_playgo.forge': [
      ...icon(0x1000n, 0x1001n, 0x1010n, 0x1011n),
      ...icon(0x1100n, 0x1101n, 0x1110n, 0x1111n),
      ...icon(0x1200n, 0x1201n, 0x1210n, 0x1211n), // only reachable via ctx.key
      [
        { uid: 0x2000n, kind: KIND_IMAGE, payload: imageObjectPayload(0x2001n) },
        {
          uid: 0x2001n,
          kind: KIND_DESCRIPTOR,
          payload: descriptorPayload(8, 16, [{ uid: 0x2010n, byteSize: 64 }]),
        },
      ],
    ],
    'datapc64_merged_playgo_bnk_guitextures0.forge': [
      [0x1010n, 0x1110n, 0x1210n].map((uid) => ({
        uid,
        kind: KIND_GUI_LOW,
        payload: bc1TexturePayload(KIND_GUI_LOW, 8, 8, () => 'green'),
      })),
      [{ uid: 0x2010n, kind: KIND_GUI_LOW, payload: bc1TexturePayload(KIND_GUI_LOW, 8, 16, () => 'blue') }],
    ],
    'datapc64_merged_playgo_bnk_guitextures1.forge': [
      [0x1011n, 0x1111n, 0x1211n].map((uid) => ({
        uid,
        kind: KIND_GUI_MEDIUM,
        payload: bc1TexturePayload(KIND_GUI_MEDIUM, 16, 16, () => 'red'),
      })),
    ],
    'datapc64_ui_playgo.forge': [
      [
        {
          uid: 0x9000n,
          kind: KIND_FONT,
          payload: fontResourcePayload(syntheticFont({ family: 'ScoutCond', subfamily: 'Regular' })),
        },
        {
          uid: 0x9001n,
          kind: KIND_FONT,
          payload: fontResourcePayload(
            syntheticFont({ family: 'ScoutCond', subfamily: 'Bold', weightClass: 450 }),
          ),
        },
      ],
    ],
  });
}

function ctxFor(cacheDir: string, extra: Partial<JobContext> = {}) {
  const progress: Progress[] = [];
  const logs: string[] = [];
  const ctx: JobContext = {
    forge: fakeInstall(),
    cacheDir,
    jobId: 'test',
    kind: 'ui',
    textureTier: 4,
    progress: (p) => progress.push(p),
    log: (m) => logs.push(m),
    ...extra,
  };
  return { ctx, progress, logs };
}

describe('runUiJob (fake install)', () => {
  it('builds and writes the manifest: fonts, operators from hero records + ctx.key', async () => {
    const dir = scratchDir('07-job-fake');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const { ctx, progress } = ctxFor(dir, { key: String(0x1200n) });
    const m = await runUiJob(ctx);
    const onDisk = JSON.parse(
      fs.readFileSync(path.join(dir, 'ui', 'manifest.json'), 'utf8'),
    ) as AssetManifest;
    expect(onDisk).toEqual(m);
    expect(m.version).toBe(1);
    expect(m.fonts.map((f) => `${f.family} ${f.weight} ${f.style}`)).toEqual([
      'ScoutCond 400 normal',
      'ScoutCond 700 normal',
    ]);
    for (const f of m.fonts)
      expect(verifySfntChecksums(new Uint8Array(fs.readFileSync(path.join(dir, f.file)))).wholeOk).toBe(true);
    expect(Object.keys(m.operators).sort()).toEqual([0x1000n, 0x1100n, 0x1200n, 0x2000n].map(String).sort());
    expect(m.operators[String(0x1000n)].tiers.map((t) => [t.w, t.h])).toEqual([
      [8, 8],
      [16, 16],
    ]);
    expect(m.operators[String(0x2000n)].tiers.map((t) => [t.w, t.h])).toEqual([[8, 16]]);
    for (const { tiers } of Object.values(m.operators))
      for (const t of tiers) {
        const rel = decodeURIComponent(t.url.replace('r6asset://cache/', ''));
        const img = decodePng(new Uint8Array(fs.readFileSync(path.join(dir, rel))));
        expect([img.width, img.height]).toEqual([t.w, t.h]);
      }
    expect(m.icons).toEqual({});
    expect(m.mapArt).toEqual({});
    const phases = [...new Set(progress.map((p) => p.phase))];
    expect(phases).toEqual(['fonts', 'scan', 'operators', 'icons', 'done']);
    expect(progress[progress.length - 1]).toMatchObject({ phase: 'done', done: 1, total: 1 });
    expect(fs.readFileSync(path.join(dir, 'ui', 'operators', '.version'), 'utf8')).toBe(
      String(OPERATOR_CACHE_VERSION),
    );
  });

  it('honours part switches and onlyUids', async () => {
    const dir = scratchDir('07-job-only');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const { ctx } = ctxFor(dir);
    const m = await runUiJob(ctx, { fonts: false, icons: false, onlyUids: [String(0x1100n), '0x1200'] });
    expect(m.fonts).toEqual([]);
    expect(Object.keys(m.operators).sort()).toEqual([String(0x1100n), String(0x1200n)]);
  });

  it('partial runs merge into the manifest on disk and do not mark the cache current', async () => {
    const dir = scratchDir('07-job-merge');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    const full = await runUiJob(ctxFor(dir).ctx);
    const versionFile = path.join(dir, 'ui', 'operators', '.version');
    fs.writeFileSync(versionFile, '1'); // pretend the cache predates the current layout
    const sub = await runUiJob(ctxFor(dir, { key: String(0x1200n) }).ctx, {
      fonts: false,
      icons: false,
      onlyUids: [String(0x1200n), 'abc', '0x'],
    });
    expect(sub.fonts).toEqual(full.fonts);
    expect(Object.keys(sub.operators).sort()).toEqual(
      [...Object.keys(full.operators), String(0x1200n)].sort(),
    );
    expect(fs.readFileSync(versionFile, 'utf8')).toBe('1');
    const fontsOnly = await runUiJob(ctxFor(dir).ctx, { operators: false, icons: false });
    expect(Object.keys(fontsOnly.operators).sort()).toEqual(Object.keys(sub.operators).sort());
    // a full run rebuilds from scratch and marks the cache current
    const again = await runUiJob(ctxFor(dir).ctx);
    expect(Object.keys(again.operators).sort()).toEqual(Object.keys(full.operators).sort());
    expect(fs.readFileSync(versionFile, 'utf8')).toBe(String(OPERATOR_CACHE_VERSION));
  });

  it('caches the hero scan next to the operator PNGs', async () => {
    const dir = scratchDir('07-job-heroes');
    fs.rmSync(path.join(dir, 'ui'), { recursive: true, force: true });
    await runUiJob(ctxFor(dir).ctx, { fonts: false, icons: false });
    const cache = JSON.parse(fs.readFileSync(path.join(dir, 'ui', 'operators', 'heroes.json'), 'utf8'));
    expect(cache.heroes.map((h: { label?: string }) => h.label).sort()).toEqual(['ASH', 'MUTE']);
  });

  it('collects operator uids from hero records, game-data and ctx.key without duplicates', () => {
    const { ctx } = ctxFor(scratchDir('07-job-collect'), { key: `${0x1000n}, 0x1200, junk` });
    const uids = collectOperatorUids(ctx);
    expect(new Set(uids).size).toBe(uids.length);
    expect(uids).toEqual(expect.arrayContaining([0x1000n, 0x1100n, 0x1200n, 0x2000n].map(String)));
    expect(gameDataOperatorImageUids().every((u) => /^\d+$/.test(u))).toBe(true);
  });

  it('stops on abort', async () => {
    const ac = new AbortController();
    ac.abort();
    const { ctx } = ctxFor(scratchDir('07-job-abort'), { signal: ac.signal });
    await expect(runUiJob(ctx)).rejects.toThrow();
  });
});

describe('helpers', () => {
  it('scanU64 finds small (< 2^32) uids at any offset', () => {
    const b = new Uint8Array(32);
    new DataView(b.buffer).setBigUint64(3, 1326495672n, true);
    new DataView(b.buffer).setBigUint64(17, 0x18423013a6n, true);
    const found = scanU64(b, (v) => v === 1326495672n || v === 0x18423013a6n);
    expect(found).toEqual([
      { uid: 1326495672n, at: 3 },
      { uid: 0x18423013a6n, at: 17 },
    ]);
  });

  it('contactSheet lays images out in a grid', () => {
    const red = { rgba: new Uint8Array(4 * 4 * 4).fill(255), width: 4, height: 4 };
    for (let i = 0; i < 16; i++) {
      red.rgba[i * 4 + 1] = 0;
      red.rgba[i * 4 + 2] = 0;
    }
    const s = contactSheet([red, red, red], { cell: 8, cols: 2, gap: 2 });
    expect([s.width, s.height]).toEqual([2 * 8 + 3 * 2, 2 * 8 + 3 * 2]);
    const at = (x: number, y: number) => [
      ...s.rgba.subarray((y * s.width + x) * 4, (y * s.width + x) * 4 + 3),
    ];
    expect(at(2 + 4, 2 + 4)).toEqual([255, 0, 0]);
    expect(at(0, 0)).toEqual([12, 15, 22]);
  });
});

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('runUiJob (real install)', () => {
  it('writes the manifest with fonts and PNGs for every operator seen in the corpus', async () => {
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    try {
      const dir = scratchDir('07-job-real');
      const logs: string[] = [];
      const t0 = Date.now();
      const m = await runUiJob({
        forge,
        cacheDir: dir,
        jobId: 'real',
        kind: 'ui',
        textureTier: 4,
        progress: () => {},
        log: (s) => logs.push(s),
      });
      const ops = Object.keys(m.operators);
      console.log(
        `ui job: ${m.fonts.length} fonts, ${ops.length} operator images in ${Date.now() - t0} ms → ${dir}`,
      );
      expect(fs.existsSync(path.join(dir, 'ui', 'manifest.json'))).toBe(true);
      expect(m.fonts.length).toBeGreaterThanOrEqual(20);
      expect(m.fonts.some((f) => f.family === 'ScoutCond' && f.weight === 700)).toBe(true);
      expect(ops.length).toBeGreaterThan(300);
      const c = corpusOperatorUids();
      const missing = [...c.roleImages, ...c.rolePortraits].filter((u) => !m.operators[u]?.tiers.length);
      expect(missing).toEqual([]);
      for (const u of c.roleImages) {
        const tiers = m.operators[u].tiers;
        expect(tiers[tiers.length - 1].w).toBe(192);
        for (let i = 1; i < tiers.length; i++)
          expect(tiers[i].w * tiers[i].h).toBeGreaterThan(tiers[i - 1].w * tiers[i - 1].h);
      }
      for (const u of c.rolePortraits)
        expect(m.operators[u].tiers[0].h).toBeGreaterThan(m.operators[u].tiers[0].w);
      for (const { tiers } of Object.values(m.operators))
        for (const t of tiers) {
          const rel = decodeURIComponent(t.url.replace('r6asset://cache/', ''));
          expect(fs.statSync(path.join(dir, rel)).size).toBeGreaterThan(100);
        }
    } finally {
      forge.close();
    }
  }, 300_000);
});
