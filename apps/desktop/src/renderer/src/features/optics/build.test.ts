/** Unit 146: an open of another game build frees the previous build's attachment models. */
import type { AttachmentAsset, AttachmentRef, RoundData } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBridge } from '../../bridge';
import { assetBuildKey, setAssetBuild } from '../../data/assetBuild';
import type { LoadedPart } from '../characters/assets';
import { fallbacks } from '../diagnostics/fallbacks';

const holds = new Map<string, number>();
const released: string[] = [];

vi.mock('../characters/assets', async (orig) => {
  const real = await orig<typeof import('../characters/assets')>();
  return {
    ...real,
    loadPart: async (url: string | undefined): Promise<LoadedPart | undefined> =>
      url ? { rigid: [], skinned: [] } : undefined,
    holdGlb: (url: string, base: string) => {
      const k = `${base}|${url}`;
      holds.set(k, (holds.get(k) ?? 0) + 1);
      return k;
    },
    releaseGlbs: (keys: readonly string[]) => {
      for (const k of keys) {
        released.push(k);
        holds.set(k, (holds.get(k) ?? 0) - 1);
      }
    },
  };
});

const { OpticsLibrary } = await import('./index');

const asset = (uid: string): AttachmentAsset => ({
  format: 'r6-attachment',
  version: 1,
  uid,
  role: uid === '100' ? 'weapon' : 'grip',
  kind: 'F547EDC2',
  builtAt: '2026-12-01T00:00:00.000Z',
  model: { url: `${uid}.glb` } as AttachmentAsset['model'],
  ...(uid === '100' ? { weapon: { itemUid: '1' } as AttachmentAsset['weapon'] } : {}),
});

const round = (buildKey: string, grip = '101') =>
  ({
    loadouts: [
      {
        playerIndex: 0,
        items: [{ slot: 2, name: 'R4-C' }],
        attachments: [
          { part: '02302D3D', uid: '100' },
          { part: '486B73A0', uid: grip },
        ].map((a) => ({ slot: 2, ...a })),
      },
    ],
    build: { version: buildKey, buildKey, available: true },
  }) as unknown as RoundData;

function stubAssets() {
  const bridge = getBridge();
  vi.spyOn(bridge, 'invoke').mockImplementation((async (channel: string, ...args: unknown[]) => {
    if (channel !== 'assets:ensureAttachments') return {};
    const build = assetBuildKey() ?? 'live';
    const out: Record<string, AttachmentRef | null> = {};
    for (const u of args[0] as string[])
      out[u] = { uid: u, manifestUrl: `r6asset://builds/${build}/attachments/${u}/manifest.json` };
    return out;
  }) as typeof bridge.invoke);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({ ok: true, json: async () => asset(url.split('/').at(-2) as string) })),
  );
}

async function open(lib: InstanceType<typeof OpticsLibrary>, r: RoundData) {
  setAssetBuild(r);
  lib.setRound(r);
  await vi.waitFor(() => expect(lib.ready).toBe(true));
}

afterEach(() => {
  fallbacks.clear();
  setAssetBuild(null);
  holds.clear();
  released.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('OpticsLibrary across game builds (unit 146)', () => {
  it('holds each loaded part once and releases the previous build after composing the next', async () => {
    stubAssets();
    const lib = new OpticsLibrary();
    await open(lib, round('10030685'));
    expect(lib.stats()).toMatchObject({ composed: 1, held: 2, freed: { glbs: 0 } });
    // another round of the same build: nothing fetched or released again
    await open(lib, round('10030685'));
    expect(released).toEqual([]);
    expect(lib.stats().held).toBe(2);
    // another build: its own parts are held, the old ones released once its weapons are composed
    await open(lib, round('10050079', '102'));
    expect(lib.stats()).toMatchObject({ composed: 1, held: 2, freed: { glbs: 2 } });
    expect(released.sort()).toEqual([
      'r6asset://builds/10030685/attachments/100/manifest.json|100.glb',
      'r6asset://builds/10030685/attachments/101/manifest.json|101.glb',
    ]);
    expect([...holds.values()].filter((n) => n > 0)).toHaveLength(2);
    // back to the first build: the second one's go
    await open(lib, round('10030685'));
    expect(lib.stats().freed?.glbs).toBe(4);
    lib.dispose();
    // nothing held after dispose
    expect([...holds.values()].every((n) => n === 0)).toBe(true);
  });

  it('a build left before its weapons composed still releases its parts', async () => {
    stubAssets();
    const lib = new OpticsLibrary();
    const a = round('10030685');
    setAssetBuild(a);
    lib.setRound(a);
    const b = round('10050079');
    setAssetBuild(b);
    lib.setRound(b);
    await vi.waitFor(() => expect(lib.ready).toBe(true));
    // wait for the abandoned load's fetches to settle
    await new Promise((r) => setTimeout(r, 20));
    await open(lib, round('10050079'));
    lib.dispose();
    expect([...holds.values()].every((n) => n === 0)).toBe(true);
  });
});
