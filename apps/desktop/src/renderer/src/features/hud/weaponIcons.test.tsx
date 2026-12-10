/**
 * Unit 150: kill-feed weapon icons (the game's silhouettes keyed by the replay's weapon hash) and the HUD's
 * narrow re-renders.
 */
import { createMockRound, defaultSettings, type ImageEntry } from '@r6/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../data';
import { installTestApi } from '../../test/r6test';
import { playback, usePlayback } from '../playback/store';
import { HudLayer, hudRenders } from './HudLayer';
import { killWeaponHashes, requestWeaponIcons, resetWeaponIcons } from './weaponIcons';

const calls: { uids: string[]; opts: unknown }[] = [];
let answer: (uids: string[]) => Record<string, ImageEntry | null> = () => ({});
vi.mock('../../bridge', async (orig) => ({
  ...(await orig<typeof import('../../bridge')>()),
  invoke: async (channel: string, ...args: unknown[]) => {
    if (channel !== 'assets:weaponIcons') throw new Error(`unexpected ${channel}`);
    calls.push({ uids: args[0] as string[], opts: args[1] });
    return answer(args[0] as string[]);
  },
}));

const round = createMockRound(1);
const icon = (u: string): ImageEntry => ({ url: `r6asset://cache/ui/weapons/${u}.png`, w: 136, h: 48 });

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  installTestApi();
  resetWeaponIcons();
  calls.length = 0;
  answer = () => ({});
  useSettingsStore.setState({ settings: defaultSettings(), loaded: true });
  usePlayback.setState({ hudVisible: true, controlsVisible: true });
});
afterEach(() => {
  cleanup();
  act(() => playback.load(null));
});

describe('kill-feed weapon icons (unit 150)', () => {
  it('asks once per round for the kills’ weapon hashes, and retries missing ones only later', async () => {
    const hashes = killWeaponHashes(round);
    expect(hashes.length).toBeGreaterThan(0);
    expect(new Set(hashes).size).toBe(hashes.length);
    answer = (uids) => Object.fromEntries(uids.map((u, i) => [u, i === 0 ? null : icon(u)]));
    await requestWeaponIcons(round, 1000);
    expect(calls).toHaveLength(1);
    expect(calls[0].uids).toEqual(hashes);
    await requestWeaponIcons(round, 2000);
    expect(calls).toHaveLength(1);
    await requestWeaponIcons(round, Date.now() + 61_000);
    expect(calls).toHaveLength(2);
    expect(calls[1].uids).toEqual([hashes[0]]);
  });

  it('shows the icon with the weapon name as alt text, and the name when there is none', async () => {
    const first = round.events.find((e) => e.kind === 'kill' && e.t > 60);
    if (first?.kind !== 'kill' || !first.weaponHash) throw new Error('mock kill');
    act(() => playback.load(round, { time: first.t + 1, followed: 0 }));
    render(<HudLayer />);
    await flush();
    // no icon answered: the name as text
    expect(screen.getByTestId('killfeed-weapon').textContent).toBe(first.weaponName);
    cleanup();
    resetWeaponIcons();
    answer = (uids) => Object.fromEntries(uids.map((u) => [u, icon(u)]));
    act(() => playback.load(createMockRound(1), { time: first.t + 1, followed: 0 }));
    render(<HudLayer />);
    await flush();
    const img = screen.getByTestId('killfeed-weapon-icon') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(icon(first.weaponHash).url);
    expect(img.alt).toBe(first.weaponName);
    expect(img.title).toBe(first.weaponName);
    expect([img.width, img.height]).toEqual([68, 24]);
    expect(screen.queryByTestId('killfeed-weapon')).toBeNull();
    // a broken image falls back to the name
    act(() => {
      img.dispatchEvent(new Event('error'));
    });
    expect(screen.getByTestId('killfeed-weapon').textContent).toBe(first.weaponName);
  });
});

describe('HUD renders (unit 150)', () => {
  it('a publish or seek that changes nothing shown renders no host; a clock second renders the top bar only', async () => {
    act(() => playback.load(round, { time: 50.05, followed: 0 }));
    render(<HudLayer />);
    await flush();
    for (const k of Object.keys(hudRenders)) delete hudRenders[k];
    // 50.05 → 50.10: same clock second, nothing else moves at the mock round's t = 50
    act(() => usePlayback.setState({ time: 50.1 }));
    expect(hudRenders).toEqual({});
    // the next clock second: the top bar host only
    act(() => usePlayback.setState({ time: 51.1 }));
    expect(Object.keys(hudRenders)).toEqual(['topBar']);
    expect(hudRenders.layer).toBeUndefined();
    expect(hudRenders.minimapSlot).toBeUndefined();
  });
});
