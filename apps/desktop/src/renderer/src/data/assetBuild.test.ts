import type { RoundData } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assetBuildKey,
  assetBuildOptions,
  buildTag,
  liveAssetOptions,
  roundBuildKey,
  setAssetBuild,
} from './assetBuild';
import { assetDemandToken, beginAssetDemand, endAssetDemand } from './demand';

const round = (build?: RoundData['build']): RoundData => ({ build }) as unknown as RoundData;

describe('assetBuild', () => {
  afterEach(() => setAssetBuild(null));

  it('routes only available, non-live builds', () => {
    expect(roundBuildKey(null)).toBeUndefined();
    expect(roundBuildKey(round())).toBeUndefined();
    expect(roundBuildKey(round({ version: 'Y11S3', available: true, buildKey: 'live' }))).toBeUndefined();
    expect(
      roundBuildKey(round({ version: 'Y11S4', available: false, buildKey: '10050079' })),
    ).toBeUndefined();
    expect(roundBuildKey(round({ version: 'Y11S4', available: true, buildKey: '10050079' }))).toBe(
      '10050079',
    );
  });

  it('tracks the current round build and builds IPC options', () => {
    expect(assetBuildKey()).toBeUndefined();
    expect(assetBuildOptions()).toBeUndefined();
    expect(buildTag()).toBe('live');
    expect(setAssetBuild(round({ version: 'Y11S4', available: true, buildKey: '10050079' }))).toBe(true);
    expect(setAssetBuild(round({ version: 'Y11S4', available: true, buildKey: '10050079' }))).toBe(false);
    expect(assetBuildKey()).toBe('10050079');
    expect(assetBuildOptions()).toEqual({ buildKey: '10050079' });
    expect(buildTag()).toBe('10050079');
    expect(setAssetBuild(null)).toBe(true);
    expect(assetBuildOptions()).toBeUndefined();
  });

  it('adds the player demand token (unit 97); a closed session keeps it until the next one opens', () => {
    const released: string[] = [];
    const t = beginAssetDemand();
    expect(assetDemandToken()).toBe(t);
    expect(assetBuildOptions()).toEqual({ demand: t });
    setAssetBuild(round({ version: 'Y11S4', available: true, buildKey: '10050079' }));
    expect(assetBuildOptions()).toEqual({ buildKey: '10050079', demand: t });
    // a newer session replaces it; ending the old one leaves the new one current
    const t2 = beginAssetDemand();
    expect(t2).not.toBe(t);
    endAssetDemand(t, (x) => released.push(x));
    expect(assetDemandToken()).toBe(t2);
    endAssetDemand(t2, (x) => released.push(x));
    expect(released).toEqual([t, t2]);
    // late requests of the closed player carry its released token: main starts no work for them
    expect(assetBuildOptions()).toEqual({ buildKey: '10050079', demand: t2 });
    // the live-install fallback carries only the token
    expect(liveAssetOptions()).toEqual({ demand: t2 });
  });
});
