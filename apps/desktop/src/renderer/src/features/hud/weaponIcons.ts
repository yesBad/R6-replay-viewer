/**
 * Kill-feed weapon icons (unit 150): the game's white weapon silhouettes, keyed by the replay's weapon hash (which is
 * the icon's GUI image uid). `requestWeaponIcons(round)` asks the main process once per round for the icons of
 * its kills (`assets:weaponIcons`, decoded from the round's game build); `useWeaponIcon` reads one, re-rendering
 * only its row when it arrives. Rows show the weapon name until then, and when there is no icon (legacy replays
 * have no weapon hash; an older build may lack the image).
 */
import type { ImageEntry, RoundData } from '@r6/shared';
import { useSyncExternalStore } from 'react';
import { invoke } from '../../bridge';
import { assetBuildOptions, roundBuildKey } from '../../data/assetBuild';

/** A missing icon is asked for again after this long (the first run may still be building the forge index). */
export const ICON_RETRY_MS = 60_000;

const icons = new Map<string, ImageEntry>();
const missingAt = new Map<string, number>();
const pending = new Set<string>();
const listeners = new Set<() => void>();

const keyOf = (build: string | undefined, uid: string) => `${build ?? ''}|${uid}`;

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

function notify(): void {
  for (const l of listeners) l();
}

/** The icon of a weapon hash in a build (undefined: none, or not loaded yet). */
export function weaponIconOf(build: string | undefined, uid: string | undefined): ImageEntry | undefined {
  return uid ? icons.get(keyOf(build, uid)) : undefined;
}

/** One weapon icon; the row re-renders when it arrives. */
export function useWeaponIcon(build: string | undefined, uid: string | undefined): ImageEntry | undefined {
  return useSyncExternalStore(subscribe, () => weaponIconOf(build, uid));
}

/** The weapon hashes of a round's kills (unique, in order). */
export function killWeaponHashes(round: RoundData): string[] {
  const out: string[] = [];
  for (const e of round.events)
    if (e.kind === 'kill' && e.weaponHash && /[1-9]/.test(e.weaponHash) && !out.includes(e.weaponHash))
      out.push(e.weaponHash);
  return out;
}

/** Ask for the icons of a round's kill weapons that are not loaded, pending or recently missing. */
export async function requestWeaponIcons(round: RoundData, now = Date.now()): Promise<void> {
  const build = roundBuildKey(round);
  const want = killWeaponHashes(round).filter((u) => {
    const k = keyOf(build, u);
    if (icons.has(k) || pending.has(k)) return false;
    const t = missingAt.get(k);
    return t === undefined || now - t >= ICON_RETRY_MS;
  });
  if (!want.length) return;
  for (const u of want) pending.add(keyOf(build, u));
  let got: Record<string, ImageEntry | null> | undefined;
  try {
    got = await invoke('assets:weaponIcons', want, assetBuildOptions(build));
  } catch (e) {
    console.warn('[hud] weapon icons unavailable', e instanceof Error ? e.message : e);
  }
  let added = false;
  for (const u of want) {
    const k = keyOf(build, u);
    pending.delete(k);
    const entry = got?.[u];
    if (entry?.url) {
      icons.set(k, entry);
      missingAt.delete(k);
      added = true;
    } else missingAt.set(k, now);
  }
  if (added) notify();
}

/** Tests: forget every icon. */
export function resetWeaponIcons(): void {
  icons.clear();
  missingAt.clear();
  pending.clear();
  notify();
}
