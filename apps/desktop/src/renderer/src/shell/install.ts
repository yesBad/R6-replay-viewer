/**
 * Shared `install:detect` state for the shell (hub video), Settings and first-run, so a re-detect after
 * picking a new game folder refreshes every consumer at once.
 */
import type { InstallInfo } from '@r6/shared';
import { useEffect } from 'react';
import { create } from 'zustand';
import { invoke } from '../bridge';

declare module '@r6/shared' {
  interface InstallInfo {
    /**
     * Game-relative paths (forward slashes) of the menu hub clips present in the install (the
     * `videos/ui/*.webm` listing). Optional: when absent the shell probes known clip names.
     */
    hubVideos?: string[];
  }
}

/** Fields unit 18 adds to InstallInfo; read defensively until they are in the contract. */
export interface InstallDetails {
  version?: string;
  buildId?: string | number;
  replayCount?: number;
}

export function installDetails(info: InstallInfo | undefined): InstallDetails {
  const x = (info ?? {}) as Record<string, unknown>;
  return {
    version: typeof x.version === 'string' && x.version ? x.version : undefined,
    buildId: typeof x.buildId === 'string' || typeof x.buildId === 'number' ? x.buildId : undefined,
    replayCount:
      typeof x.replayCount === 'number' && Number.isFinite(x.replayCount) ? x.replayCount : undefined,
  };
}

interface InstallStore {
  info?: InstallInfo;
  detecting: boolean;
  /** Bumped on every completed detection. */
  version: number;
}

export const useInstallStore = create<InstallStore>(() => ({ detecting: false, version: 0 }));

let inflight: Promise<InstallInfo> | undefined;

/** (Re)run install detection; concurrent calls share one request. */
export function detectInstall(): Promise<InstallInfo> {
  if (inflight) return inflight;
  useInstallStore.setState({ detecting: true });
  inflight = invoke('install:detect')
    .catch((): InstallInfo => ({ exists: false }))
    .then((info) => {
      useInstallStore.setState((s) => ({ info, detecting: false, version: s.version + 1 }));
      return info;
    })
    .finally(() => {
      inflight = undefined;
    });
  return inflight;
}

/** Install info; triggers a first detection when nothing is known yet. */
export function useInstall(): InstallStore & { redetect(): Promise<InstallInfo> } {
  const st = useInstallStore();
  const needs = st.version === 0 && !st.detecting;
  useEffect(() => {
    if (needs && !inflight) void detectInstall();
  }, [needs]);
  // Report "detecting" until the first answer so screens never flash "not found".
  return { ...st, detecting: st.detecting || st.version === 0, redetect: detectInstall };
}

/** Test helper. */
export function resetInstallForTest(): void {
  inflight = undefined;
  useInstallStore.setState({ info: undefined, detecting: false, version: 0 });
}
