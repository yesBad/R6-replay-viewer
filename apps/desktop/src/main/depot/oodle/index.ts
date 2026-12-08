/**
 * Oodle fetch (phase 5 integration). Siege links Oodle statically, so forge decoding needs an
 * `oo2core_*_win64.dll` from another game. When none is found on this PC, the app downloads that one file
 * from a free-to-play Steam game's depot with the remembered Steam login (DepotDownloader requests the free
 * license itself, which adds the game to the account's library without installing it).
 *
 *   - the DLL goes to `<userData>/tools/oodle/` and is registered through the asset service's
 *     `setOodlePath`, which validates it by loading it in the oodle worker;
 *   - it is never bundled, copied elsewhere or redistributed;
 *   - nothing runs without a remembered login; the QR login itself is always started by the user.
 *
 * Verified 2026-12-08: Destiny 2 (app 1085660, depot 1085661, manifest 2001240594244413421) ships
 * `bin\x64\oo2core_9_win64.dll`, 616,528 bytes, one chunk (292 kB download).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DepotOodleStatus } from '@r6/shared';
import type { DepotLine } from '../contracts';

export interface OodleSource {
  app: number;
  depot: number;
  label: string;
}

/** Free-to-play Steam games whose depot carries an Oodle core DLL, tried in order. */
export const OODLE_SOURCES: readonly OodleSource[] = [{ app: 1085660, depot: 1085661, label: 'Destiny 2' }];

/** DepotDownloader `-filelist`: any `oo2core_<n>_win64.dll`, wherever the game keeps it. */
export const OODLE_FILELIST = 'regex:(^|[\\\\/])oo2core_\\d+_win64\\.dll$\n';

const DLL_RE = /^oo2core_(\d+)_win64\.dll$/i;
const META = 'oodle.json';

export function oodleDir(userData: string): string {
  return path.join(userData, 'tools', 'oodle');
}

/** Prefer v8/v9 (what Siege's forges were verified with), then the newest. */
function rank(file: string): number {
  const v = Number(DLL_RE.exec(path.basename(file))?.[1] ?? 0);
  return v === 8 ? 90 : v === 9 ? 80 : v * 5;
}

function findDlls(dir: string, depth: number): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && DLL_RE.test(e.name)) out.push(p);
    else if (e.isDirectory() && depth > 0 && !e.name.startsWith('.')) out.push(...findDlls(p, depth - 1));
  }
  return out.sort((a, b) => rank(b) - rank(a));
}

/** The DLL fetched earlier, if it is still there. */
export function fetchedOodle(userData: string): { path: string; source?: string } | undefined {
  const dir = oodleDir(userData);
  const dll = findDlls(dir, 0)[0];
  if (!dll) return undefined;
  let source: string | undefined;
  try {
    source = (JSON.parse(fs.readFileSync(path.join(dir, META), 'utf8')) as { source?: string }).source;
  } catch {
    source = undefined;
  }
  return { path: dll, source };
}

export type FetchAppFiles = (o: {
  app: number;
  depot: number;
  filelist: string;
  dir: string;
  signal: AbortSignal;
  onLine?: (line: DepotLine) => void;
}) => Promise<void>;

export interface FetchOodleDeps {
  userData: string;
  fetchAppFiles: FetchAppFiles;
  /** Static PE check (x64, exports OodleLZ_Decompress) before the DLL is kept. */
  inspect(file: string): { ok: boolean; error?: string };
  log(msg: string): void;
  sources?: readonly OodleSource[];
}

/** A login problem: retrying another source would not help. */
function isLoginError(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as { missing?: string }).missing === 'login';
}

/** Download an Oodle DLL from the first source that has a usable one. Returns its kept path. */
export async function fetchOodleDll(
  d: FetchOodleDeps,
  signal: AbortSignal,
): Promise<{ path: string; source: string }> {
  const dir = oodleDir(d.userData);
  await fs.promises.mkdir(dir, { recursive: true });
  const errors: string[] = [];
  for (const src of d.sources ?? OODLE_SOURCES) {
    const label = `${src.label} (Steam app ${src.app}, depot ${src.depot})`;
    const staging = await fs.promises.mkdtemp(path.join(dir, '.staging-'));
    try {
      const list = path.join(staging, 'filelist.txt');
      await fs.promises.writeFile(list, OODLE_FILELIST);
      const files = path.join(staging, 'files');
      d.log(`oodle: downloading oo2core from ${label}`);
      await d.fetchAppFiles({ app: src.app, depot: src.depot, filelist: list, dir: files, signal });
      let kept: string | undefined;
      for (const f of findDlls(files, 6)) {
        const insp = d.inspect(f);
        if (!insp.ok) {
          errors.push(`${label}: ${path.basename(f)} is not usable (${insp.error ?? 'unknown'})`);
          continue;
        }
        const dest = path.join(dir, path.basename(f));
        await fs.promises.rm(dest, { force: true });
        await fs.promises.rename(f, dest);
        kept = dest;
        break;
      }
      if (kept) {
        const meta = {
          source: label,
          app: src.app,
          depot: src.depot,
          file: path.basename(kept),
          at: new Date().toISOString(),
        };
        await fs.promises.writeFile(path.join(dir, META), `${JSON.stringify(meta, null, 2)}\n`);
        d.log(`oodle: kept ${kept}`);
        return { path: kept, source: label };
      }
      if (!errors.some((e) => e.startsWith(label))) errors.push(`${label}: no oo2core DLL in the depot`);
    } catch (e) {
      if (signal.aborted || isLoginError(e)) throw e;
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw new Error(`no Oodle DLL could be downloaded: ${errors.join('; ')}`);
}

export interface OodleFetcherDeps {
  userData: string;
  mock: boolean;
  fetchAppFiles: FetchAppFiles;
  hasLogin(): boolean;
  inspect(file: string): { ok: boolean; error?: string };
  /** The asset service's Oodle resolution (undefined before it is registered). */
  assets():
    | { resolveOodle(): Promise<{ ok: boolean; path?: string }>; setOodlePath(p: string): Promise<unknown> }
    | undefined;
  onChange(): void;
  log(msg: string): void;
}

/** One fetch at a time; status for the UI; `auto()` runs only when Oodle is missing and a login exists. */
export class OodleFetcher {
  private st: DepotOodleStatus = { state: 'idle' };
  private running: Promise<DepotOodleStatus> | undefined;
  private abort: AbortController | undefined;

  constructor(private readonly d: OodleFetcherDeps) {
    const prev = fetchedOodle(d.userData);
    if (prev) this.st = { state: 'done', path: prev.path, source: prev.source };
  }

  status(): DepotOodleStatus {
    return { ...this.st };
  }

  private set(s: DepotOodleStatus): DepotOodleStatus {
    this.st = s;
    this.d.onChange();
    return this.status();
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** Fetch when no usable DLL is found (or always with `force`). */
  fetch(opts: { force?: boolean } = {}): Promise<DepotOodleStatus> {
    this.running ??= this.doFetch(!!opts.force).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Background trigger (startup, after a login): never prompts, never throws. */
  async auto(): Promise<void> {
    if (this.d.mock || !this.d.hasLogin()) return;
    try {
      await this.fetch();
    } catch (e) {
      this.d.log(`oodle: auto fetch failed: ${String(e)}`);
    }
  }

  private async doFetch(force: boolean): Promise<DepotOodleStatus> {
    const assets = this.d.assets();
    if (!force && assets) {
      const r = await assets.resolveOodle().catch(() => ({ ok: false }) as { ok: boolean; path?: string });
      if (r.ok) return this.status(); // a DLL is already found: nothing to download
    }
    const prev = fetchedOodle(this.d.userData);
    if (prev && !force && assets) {
      try {
        await assets.setOodlePath(prev.path);
        return this.set({ state: 'done', path: prev.path, source: prev.source });
      } catch (e) {
        this.d.log(`oodle: the earlier download is not usable, fetching again: ${String(e)}`);
      }
    }
    if (!this.d.hasLogin())
      return this.set({
        state: 'error',
        needsLogin: true,
        error:
          'No Oodle DLL on this PC. Sign in to Steam (QR code) so the app can download it from a free game.',
      });
    this.abort = new AbortController();
    this.set({ state: 'downloading' });
    try {
      const got = await fetchOodleDll(
        {
          userData: this.d.userData,
          fetchAppFiles: this.d.fetchAppFiles,
          inspect: this.d.inspect,
          log: this.d.log,
        },
        this.abort.signal,
      );
      if (assets) await assets.setOodlePath(got.path); // validates by loading it in the oodle worker
      return this.set({ state: 'done', path: got.path, source: got.source });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return this.set({ state: 'error', error: msg, needsLogin: isLoginError(e) || undefined });
    } finally {
      this.abort = undefined;
    }
  }
}
