/**
 * Oodle DLL discovery + validation for the asset service.
 *  - `inspectDll`: static PE check (x64 image exporting OodleLZ_Decompress) without loading the DLL
 *  - `findCandidates`: @r6/forge `findOodleCandidates` (sizes/versions) + the static check per candidate
 *  - `probeOodleDll`: validate by loading (koffi `loadOodle`) — runs in the oodle worker in the app, so
 *    koffi and the directory walk stay off the main thread
 * The DLL is the user's own (another installed game); it is never copied or bundled.
 */
import fs from 'node:fs';
import path from 'node:path';
import { findOodleCandidates, loadOodle } from '@r6/forge';
import type { OodleCandidate } from '@r6/shared';
import type { WorkerClient } from '../workers/client';

export const OODLE_EXPORT = 'OodleLZ_Decompress';
const DLL_RE = /^oo2core_(\d+)_win64\.dll$/i;
const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const PE32_PLUS = 0x20b;

export interface DllInspection {
  ok: boolean;
  machine?: number;
  exports?: boolean;
  error?: string;
}

/** Parse the PE headers + export directory and look for OodleLZ_Decompress. */
export function inspectDll(bytes: Uint8Array): DllInspection {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (o: number) => dv.getUint16(o, true);
  const u32 = (o: number) => dv.getUint32(o, true);
  try {
    if (bytes.length < 0x40 || u16(0) !== 0x5a4d) return { ok: false, error: 'not a PE file (no MZ header)' };
    const pe = u32(0x3c);
    if (pe + 24 > bytes.length || u32(pe) !== 0x00004550) return { ok: false, error: 'not a PE file' };
    const machine = u16(pe + 4);
    if (machine !== IMAGE_FILE_MACHINE_AMD64)
      return { ok: false, machine, error: `not a 64-bit DLL (machine 0x${machine.toString(16)})` };
    const nSections = u16(pe + 6);
    const optSize = u16(pe + 20);
    const opt = pe + 24;
    if (u16(opt) !== PE32_PLUS) return { ok: false, machine, error: 'not a PE32+ image' };
    const exportRva = u32(opt + 112);
    if (!exportRva) return { ok: false, machine, exports: false, error: 'DLL has no exports' };
    const sections: { va: number; vsize: number; raw: number; rawSize: number }[] = [];
    for (let i = 0; i < nSections; i++) {
      const s = opt + optSize + i * 40;
      sections.push({ vsize: u32(s + 8), va: u32(s + 12), rawSize: u32(s + 16), raw: u32(s + 20) });
    }
    const off = (rva: number): number => {
      for (const s of sections) {
        if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawSize)) return rva - s.va + s.raw;
      }
      throw new Error(`rva 0x${rva.toString(16)} outside sections`);
    };
    const ed = off(exportRva);
    const nNames = u32(ed + 24);
    const names = off(u32(ed + 32));
    const want = new TextEncoder().encode(OODLE_EXPORT);
    for (let i = 0; i < nNames; i++) {
      const at = off(u32(names + i * 4));
      let match = at + want.length < bytes.length && bytes[at + want.length] === 0;
      for (let k = 0; match && k < want.length; k++) match = bytes[at + k] === want[k];
      if (match) return { ok: true, machine, exports: true };
    }
    return { ok: false, machine, exports: false, error: `${OODLE_EXPORT} not exported` };
  } catch (e) {
    return { ok: false, error: `bad PE: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function inspectDllFile(file: string): DllInspection {
  try {
    return inspectDll(new Uint8Array(fs.readFileSync(file)));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface OodleProbe {
  path: string;
  ok: boolean;
  version?: number;
  size?: number;
  error?: string;
}

export interface FindOptions {
  explicit?: string;
  deep?: boolean;
}

/** Candidates (best first) with sizes/versions and the static PE verdict in `ok`. */
export function findCandidates(opts: FindOptions = {}): OodleCandidate[] {
  return findOodleCandidates({ explicit: opts.explicit || undefined, deep: opts.deep }).map((c) => ({
    ...c,
    ok: inspectDllFile(c.path).ok,
  }));
}

/** Validate by loading: static check, then koffi load + export lookup. */
export async function probeOodleDll(file: string): Promise<OodleProbe> {
  const m = DLL_RE.exec(path.basename(file));
  const version = m ? Number(m[1]) : undefined;
  let size: number | undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { path: file, ok: false, version, error: 'not a file' };
    size = st.size;
  } catch {
    return { path: file, ok: false, version, error: 'file not found' };
  }
  const pe = inspectDllFile(file);
  if (!pe.ok) return { path: file, ok: false, version, size, error: pe.error };
  try {
    await loadOodle(file);
    return { path: file, ok: true, version, size };
  } catch (e) {
    return { path: file, ok: false, version, size, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Where discovery + validation run (a worker in the app, in-process in tests). */
export interface OodleBackend {
  find(opts: FindOptions): Promise<OodleCandidate[]>;
  probe(file: string): Promise<OodleProbe>;
}

export function localOodleBackend(): OodleBackend {
  return {
    find: async (opts) => findCandidates(opts),
    probe: (file) => probeOodleDll(file),
  };
}

/** Backend over the oodle worker; the worker is terminated after `idleMs` without calls. */
export function workerOodleBackend(client: WorkerClient, idleMs = 30_000): OodleBackend {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight = 0;
  const call = async <T>(method: string, args: unknown[]): Promise<T> => {
    if (timer) clearTimeout(timer);
    inflight++;
    try {
      return await client.call<T>(method, args);
    } finally {
      inflight--;
      if (inflight === 0) {
        timer = setTimeout(() => void client.terminate(), idleMs);
        timer.unref?.();
      }
    }
  };
  return {
    find: (opts) => call<OodleCandidate[]>('find', [opts]),
    probe: (file) => call<OodleProbe>('probe', [file]),
  };
}
