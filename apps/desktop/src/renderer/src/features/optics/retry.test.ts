import type { AttachmentAsset, AttachmentRef, RoundData } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../bridge';
import { setAssetBuild } from '../../data/assetBuild';
import type { LoadedPart } from '../characters/assets';
import { fallbacks } from '../diagnostics/fallbacks';
import { OpticsLibrary } from './index';
import { brokenAttachment, nothingToDraw, RETRY_MS } from './retry';

const asset = (over: Partial<AttachmentAsset> = {}): AttachmentAsset => ({
  format: 'r6-attachment',
  version: 1,
  uid: '1',
  role: 'sight',
  kind: 'F547EDC2',
  builtAt: '2026-12-01T00:00:00.000Z',
  ...over,
});
const model = { url: 'm.glb' } as AttachmentAsset['model'];
const part: LoadedPart = { rigid: [], skinned: [] };

afterEach(() => {
  fallbacks.clear();
  setAssetBuild(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('brokenAttachment (unit 129)', () => {
  it('is a part without a manifest, with a build error or whose model did not load', () => {
    expect(brokenAttachment(undefined)).toBe(false); // not fetched yet
    expect(brokenAttachment(null)).toBe(true);
    expect(brokenAttachment({ asset: asset({ error: 'record not found' }) })).toBe(true);
    expect(brokenAttachment({ asset: asset({ model }) })).toBe(true);
    expect(brokenAttachment({ asset: asset({ model }), part })).toBe(false);
    // nothing to draw by design: the "no attachment" item and the iron-sight placeholder
    expect(brokenAttachment({ asset: asset({ none: true }) })).toBe(false);
    expect(brokenAttachment({ asset: asset() })).toBe(false);
  });
});

describe('nothingToDraw (unit 129)', () => {
  it('is the no-attachment item and the placeholders, not a real sight without a model', () => {
    const sight = (category: string) => ({ category, magnification: 1 }) as AttachmentAsset['sight'];
    expect(nothingToDraw(asset({ none: true }))).toBe(true);
    expect(nothingToDraw(asset({ role: 'grip', name: 'HORIZONTAL GRIP [PLACEHOLDER]' }))).toBe(true);
    expect(nothingToDraw(asset({ sight: sight('iron') }))).toBe(true);
    expect(nothingToDraw(asset({ sight: sight('nonMagnifying') }))).toBe(false);
    expect(nothingToDraw(asset({ role: 'grip', error: 'record not found' }))).toBe(false);
    expect(nothingToDraw(asset({ role: 'grip', model }))).toBe(false);
  });
});

describe('OpticsLibrary retries (unit 129)', () => {
  const round = (attachments: { part: string; uid: string }[]) =>
    ({
      loadouts: [
        {
          playerIndex: 5,
          items: [{ slot: 2, name: 'R4-C' }],
          attachments: [{ part: '02302D3D', uid: '100' }, ...attachments].map((a) => ({ slot: 2, ...a })),
        },
      ],
      build: { version: 'Y11S3_Alpha04', available: true },
    }) as unknown as RoundData;

  function stubAssets(answer: (uid: string, call: number) => AttachmentAsset | null) {
    const asked: string[][] = [];
    const bridge = getBridge();
    vi.spyOn(bridge, 'invoke').mockImplementation((async (channel: string, ...args: unknown[]) => {
      if (channel !== 'assets:ensureAttachments') return {};
      const uids = args[0] as string[];
      asked.push(uids);
      const out: Record<string, AttachmentRef | null> = {};
      for (const u of uids)
        out[u] = answer(u, asked.length)
          ? { uid: u, manifestUrl: `r6asset://attachments/${u}/manifest.json` }
          : null;
      return out;
    }) as typeof bridge.invoke);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = url.split('/').at(-2) as string;
        return { ok: true, json: async () => answer(u, asked.length) };
      }),
    );
    return asked;
  }

  it('fetches a part without a manifest again once, RETRY_MS after the round composed', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // the sight's extraction failed the first time; on the retry it is built (iron sight: nothing to draw)
    const asked = stubAssets((u, call) => (u === '101' && call === 1 ? null : asset({ uid: u })));
    const lib = new OpticsLibrary();
    lib.setRound(round([{ part: '486B73A0', uid: '101' }]));
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    expect(asked).toEqual([['100', '101']]);
    expect(lib.stats().retrying).toBe(1);
    expect(lib.progress().missing).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await vi.waitFor(() => expect(asked).toEqual([['100', '101'], ['101']]));
    await vi.waitFor(() => expect(lib.stats().retrying).toBe(0));
    expect(lib.progress().missing).toBe(0);
    // one retry per round: nothing more is asked
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
    expect(asked).toHaveLength(2);
    lib.dispose();
  });

  it('does not retry a build error, and counts it as missing', async () => {
    vi.useFakeTimers();
    const asked = stubAssets((u) =>
      u === '101'
        ? asset({ uid: u, error: 'record kind 12345678 is not an attachment item' })
        : asset({ uid: u }),
    );
    const lib = new OpticsLibrary();
    lib.setRound(round([{ part: '486B73A0', uid: '101' }]));
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    expect(lib.stats().retrying).toBe(0);
    expect(lib.progress().missing).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
    expect(asked).toHaveLength(1);
    lib.dispose();
  });

  it('keeps placeholder parts out of the fallback registry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubAssets((u) =>
      u === '100' ? asset({ uid: u, role: 'weapon', error: 'boom' }) : asset({ uid: u, role: 'grip' }),
    );
    const lib = new OpticsLibrary();
    lib.setRound(round([{ part: '486B73A0', uid: '101' }]));
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    expect(fallbacks.list().map((e) => e.item)).toEqual(['R4-C model (100)']);
    lib.dispose();
  });

  it('falls back to the default-skin build when the skinned build has an error', async () => {
    const asked = stubAssets((u) => (u === '101-9' ? asset({ uid: u, error: 'boom' }) : asset({ uid: u })));
    const lib = new OpticsLibrary();
    lib.setRound(
      round([
        { part: '486B73A0', uid: '101' },
        { part: '33E7DDEF', uid: '9' },
      ]),
    );
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    expect(asked).toEqual([['100-9', '101-9'], ['101']]);
    expect(lib.progress().missing).toBe(0);
    lib.dispose();
  });
});
