/**
 * Portable data (unit 125). The portable build keeps everything it writes in one folder next to its exe, so the
 * app can live on a USB stick or in any folder and leave nothing behind in the user's profile:
 *
 * - The single-file portable exe (electron-builder `portable` target) always does: its launcher unpacks the app to
 *   a temp folder and sets `PORTABLE_EXECUTABLE_DIR` to the folder of the exe the user started.
 * - The zip build (an unpacked app folder) does when a `R6ReplayViewer-data` folder exists next to
 *   `R6ReplayViewer.exe` (create the folder to opt in).
 * - The installed build never does.
 *
 * The data folder holds Electron's `userData` (settings, the asset cache, the forge index, downloaded builds, the
 * DepotDownloader and Oodle tools, the archive, logs) and Chromium's session data, crash dumps and caches, and the
 * process temp folder (`TEMP` / `TMP`, which `os.tmpdir()` and child processes read).
 *
 * Not covered: DepotDownloader stores a remembered Steam login in .NET IsolatedStorage under the Windows profile
 * (`%LOCALAPPDATA%\IsolatedStorage`), which the tool itself chooses; and Windows keeps its own records of a
 * started program (prefetch, jump lists). A file association registered by the installer does not exist for the
 * portable build.
 *
 * `R6_USER_DATA_DIR` (tests, development) still wins. When the folder next to the exe cannot be written (a
 * read-only drive, Program Files), the app uses the default profile folder and says so in Settings › Storage.
 */
import fs from 'node:fs';
import path from 'node:path';

export const PORTABLE_DIR_NAME = 'R6ReplayViewer-data';

export type DataRootMode = 'env' | 'portable' | 'default';

export interface DataRoot {
  mode: DataRootMode;
  /** The data folder; undefined = Electron's default `userData`. */
  dir?: string;
  /** Why a portable build fell back to the default folder. */
  fallback?: string;
}

export interface DataRootInput {
  env: Record<string, string | undefined>;
  /** `process.execPath` (the unpacked app's exe; for the single-file portable build, inside its temp folder). */
  execPath: string;
  isPackaged: boolean;
  exists(p: string): boolean;
  /** Whether a folder can be created (if missing) and written. */
  writable(dir: string): boolean;
}

/** Where the app keeps its data (see the file comment). Pure: the caller applies it. */
export function resolveDataRoot(i: DataRootInput): DataRoot {
  const override = i.env.R6_USER_DATA_DIR?.trim();
  if (override) return { mode: 'env', dir: path.resolve(override) };
  if (!i.isPackaged) return { mode: 'default' };
  const portableExeDir = i.env.PORTABLE_EXECUTABLE_DIR?.trim();
  const candidate = portableExeDir
    ? path.join(portableExeDir, PORTABLE_DIR_NAME)
    : path.join(path.dirname(i.execPath), PORTABLE_DIR_NAME);
  // the zip build opts in by the folder's presence; the portable exe always uses it
  if (!portableExeDir && !i.exists(candidate)) return { mode: 'default' };
  if (!i.writable(candidate))
    return { mode: 'default', fallback: `${candidate} cannot be written; using the default app data folder` };
  return { mode: 'portable', dir: candidate };
}

/** Create `dir` if needed and check that a file can be written in it. */
export function canWriteDir(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

interface PathSetter {
  setPath(name: 'userData' | 'sessionData' | 'crashDumps' | 'logs', value: string): void;
}

/**
 * Point Electron's folders (and the process temp folder) into the data folder. Call before `app` is ready and
 * before anything reads a path. Returns the folders set, for tests and Settings › Storage.
 */
export function applyDataRoot(
  app: PathSetter,
  root: DataRoot,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  if (!root.dir) return {};
  const dir = root.dir;
  const set: Record<string, string> = { userData: dir };
  app.setPath('userData', dir);
  if (root.mode !== 'portable') return set;
  const paths = {
    sessionData: dir,
    crashDumps: path.join(dir, 'Crashpad'),
    logs: path.join(dir, 'logs'),
  } as const;
  for (const [name, p] of Object.entries(paths)) {
    app.setPath(name as keyof typeof paths, p);
    set[name] = p;
  }
  const temp = path.join(dir, 'temp');
  try {
    fs.mkdirSync(temp, { recursive: true });
    env.TEMP = temp;
    env.TMP = temp;
    set.temp = temp;
  } catch {
    // keep the system temp folder
  }
  return set;
}
