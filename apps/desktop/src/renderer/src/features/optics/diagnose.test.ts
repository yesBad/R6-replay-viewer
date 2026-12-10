import type { AttachmentAsset, RoundData } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../bridge';
import { setAssetBuild } from '../../data/assetBuild';
import { fallbacks } from '../diagnostics/fallbacks';
import { setWarmupLoading } from '../engine/warmups';
import {
  assetsSourceText,
  extractFailure,
  failureReason,
  glbFailure,
  manifestFailure,
  partEntry,
} from './diagnose';
import { OpticsLibrary } from './index';

const asset = (over: Partial<AttachmentAsset> = {}): AttachmentAsset => ({
  format: 'r6-attachment',
  version: 1,
  uid: '1',
  role: 'weapon',
  kind: '1C5C0E2D',
  builtAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

afterEach(() => {
  fallbacks.clear();
  setAssetBuild(null);
  setWarmupLoading(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('weapon part diagnosis (unit 124)', () => {
  it('classifies a manifest without a model by its build error', () => {
    expect(manifestFailure(asset({ model: { url: 'm.glb' } as AttachmentAsset['model'] }))).toBeUndefined();
    expect(manifestFailure(asset({ none: true }))).toBeUndefined();
    expect(manifestFailure(asset({ error: 'model not installed' }))?.step).toBe('extract');
    expect(manifestFailure(asset({ error: 'meshes could not be decoded' }))).toEqual({
      step: 'extract',
      detail: 'its meshes could not be decoded (forge read or decode error)',
    });
    expect(manifestFailure(asset({ error: 'record 0x12 not in the index' }))).toEqual({
      step: 'resolve',
      detail: 'record 0x12 not in the index',
    });
    expect(manifestFailure(asset())?.detail).toBe('the game data names no model for it');
  });

  it('reads the main process answer and renderer errors', () => {
    expect(extractFailure('pending: the extraction job is still running')).toEqual({
      step: 'pending',
      detail: 'the extraction job is still running',
    });
    expect(extractFailure('cannot extract: no Oodle DLL')).toEqual({
      step: 'extract',
      detail: 'cannot extract: no Oodle DLL',
    });
    expect(glbFailure(new Error('Unexpected token\n at x'), 'model')).toEqual({
      step: 'glb',
      detail: 'model: Unexpected token',
    });
  });

  it('names the asset source: installed game, downloaded build, or a missing replay build', () => {
    expect(assetsSourceText(null)).toBe('assets of the installed game');
    const old = {
      build: { version: 'Y10S2_x', code: 9000000, available: false, missing: 'build' },
    } as unknown as RoundData;
    expect(assetsSourceText(old)).toBe(
      "assets of the installed game; the replay's own build (Y10S2_x, code 9000000) is not on this PC (build missing)",
    );
    const dl = { build: { version: 'Y11S2_x', available: true, buildKey: 'y11s2-10011111' } } as RoundData;
    expect(assetsSourceText(dl)).toBe('assets of the downloaded build y11s2-10011111');
  });

  it('builds the entry text with game names', () => {
    expect(partEntry('R4-C', 'weapon', '445716566863')).toEqual({
      area: 'weapons',
      item: 'R4-C model (445716566863)',
      fallback: 'operator export gun (no attachments)',
    });
    expect(partEntry('R4-C', 'sight', '238373620560', 'EosHolo')).toEqual({
      area: 'optics',
      item: 'R4-C sight EosHolo (238373620560)',
      fallback: 'no sight model',
    });
    expect(
      failureReason(
        { step: 'part', detail: 'no socket 1A2B on the weapon model' },
        'assets of the installed game',
      ),
    ).toBe(
      'part: the part was not found on the weapon model: no socket 1A2B on the weapon model · assets of the installed game',
    );
  });
});

describe('OpticsLibrary fallbacks (unit 124)', () => {
  const round = {
    loadouts: [
      {
        playerIndex: 5,
        items: [{ slot: 2, name: 'R4-C' }],
        attachments: [
          { slot: 2, part: '02302D3D', uid: '100' }, // weapon: no manifest (extraction failed)
          { slot: 2, part: '486B73A0', uid: '101' }, // sight of a weapon that failed: not reported
        ],
      },
      {
        playerIndex: 6,
        items: [{ slot: 2, name: 'MP7' }],
        attachments: [{ slot: 2, part: '02302D3D', uid: '200' }], // weapon: meshes not decodable
      },
    ],
    build: { version: 'Y11S3_Alpha04', available: true },
  } as unknown as RoundData;

  it('records each weapon with the failed step, its name and the asset source', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bridge = getBridge();
    const calls: string[] = [];
    vi.spyOn(bridge, 'invoke').mockImplementation((async (channel: string, ...args: unknown[]) => {
      calls.push(channel);
      if (channel === 'assets:ensureAttachments') {
        const uids = args[0] as string[];
        return Object.fromEntries(
          uids.map((u) => [
            u,
            u === '200' ? { uid: u, manifestUrl: `r6asset://attachments/${u}.json` } : null,
          ]),
        );
      }
      if (channel === 'assets:attachmentFailures')
        return { '100': 'Oodle: chunk 0 failed', '101': 'no model' };
      return undefined;
    }) as typeof bridge.invoke);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => asset({ uid: '200', name: 'MP7', error: 'meshes could not be decoded' }),
      })),
    );
    const lib = new OpticsLibrary();
    lib.setRound(round);
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    expect(calls).toContain('assets:attachmentFailures');
    const list = fallbacks.list().map((e) => `${e.area}|${e.item}|${e.fallback}|${e.reason}`);
    expect(list).toEqual([
      'weapons|R4-C model (100)|operator export gun (no attachments)|extract: the extraction job failed: Oodle: chunk 0 failed · assets of the installed game (replay Y11S3_Alpha04)',
      'weapons|MP7 model (200)|operator export gun (no attachments)|extract: the extraction job failed: its meshes could not be decoded (forge read or decode error) · assets of the installed game (replay Y11S3_Alpha04)',
    ]);
    lib.dispose();
  });

  it('notes weapons still loading when the loading screen goes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bridge = getBridge();
    vi.spyOn(bridge, 'invoke').mockImplementation(
      (() => new Promise(() => undefined)) as typeof bridge.invoke,
    );
    const lib = new OpticsLibrary();
    setWarmupLoading(true);
    lib.setRound(round);
    setWarmupLoading(false);
    const items = fallbacks.list().map((e) => `${e.item}|${e.fallback}|${e.reason?.split(' · ')[0]}`);
    expect(items).toEqual([
      'R4-C model (100)|operator export gun until it loaded|pending: still loading when the round started: the replay weapons were still loading',
      'MP7 model (200)|operator export gun until it loaded|pending: still loading when the round started: the replay weapons were still loading',
    ]);
    lib.dispose();
  });
});
