/**
 * Node-only test/CLI environment resolution. Every `R6_*` variable has a default for this machine so
 * tests and CLIs work without configuration; set the variable to override.
 *
 *   R6_GAME_DIR      game install (read-only!)            default: Steam path below
 *   R6_REPLAY_DIR    MatchReplay folder                   default: <gameDir>/MatchReplay, else the nearest
 *                    `MatchReplay` folder walking up from cwd (the repo root's test replays, gitignored)
 *   R6_OODLE_DLL     Oodle core DLL (never bundled)       default: first existing of KNOWN_OODLE
 *   R6_FIXTURES_DIR  generated fixtures (gitignored)      default: nearest `.fixtures` walking up from cwd
 *   R6_FORGE_INDEX   persistent forge index               default: <fixturesDir>/forge-index.bin
 *   R6_REAL=1        enable real-data tests (slow; `real` needs the game install, `realReplays` only replays)
 *   R6_WORKER=1      running inside a batch worker (fewer test workers)
 *
 * Worktrees live under `<repo>/.claude/worktrees/<name>/`, so walking up from a worktree finds the main
 * checkout's `.fixtures` too.
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_GAME_DIR =
  "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Tom Clancy's Rainbow Six Siege";
export const KNOWN_OODLE = [
  'D:\\SteamLibrary\\steamapps\\common\\Battlefield 2042\\oo2core_8_win64.dll',
  'D:\\SteamLibrary\\steamapps\\common\\Destiny 2\\bin\\x64\\oo2core_9_win64.dll',
  'D:\\SteamLibrary\\steamapps\\common\\Need for Speed Heat\\oo2core_6_win64.dll',
];

export interface CorpusMatch {
  folder: string;
  map: string;
  worldId: string;
  rounds: number;
  primaryRound?: string;
  notes?: string;
}

/** A per-season reference match (`seasons` in test-corpus.json, unit 144). */
export interface SeasonCorpusMatch extends CorpusMatch {
  /** Season of the header `version` (`Y11S3`). */
  season: string;
  /** Header build `code`. */
  code: number;
  /** Parser support when the entry was written (`full` / `legacy`); tests read the round's own format. */
  format: 'full' | 'legacy';
  /** Round file the cross-season e2e spec opens (absent: the match is only parsed). */
  e2eRound?: string;
  /** The map's world id is in the installed game, so the map must load. */
  mapInInstall: boolean;
}

export interface TestEnv {
  gameDir: string;
  replayDir: string;
  oodleDll?: string;
  fixturesDir: string;
  forgeIndex: string;
  repoRoot?: string;
  /** R6_REAL=1 and the game + replays exist. */
  real: boolean;
  /** R6_REAL=1 and the replays exist (parser tests that need no game files). */
  realReplays: boolean;
  worker: boolean;
  hasGame: boolean;
  hasReplays: boolean;
  hasOodle: boolean;
  hasForgeIndex: boolean;
}

function exists(p: string | undefined): p is string {
  if (!p) return false;
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Walk up from `start` looking for `rel`; returns the absolute match or undefined. */
export function findUp(rel: string, start = process.cwd()): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    const cand = path.join(dir, rel);
    if (exists(cand)) return cand;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Repository root of the current checkout (nearest dir with docs/research/test-corpus.json). */
export function findRepoRoot(start = process.cwd()): string | undefined {
  const f = findUp(path.join('docs', 'research', 'test-corpus.json'), start);
  return f ? path.resolve(f, '..', '..', '..') : undefined;
}

let cached: TestEnv | undefined;

export function testEnv(refresh = false): TestEnv {
  if (cached && !refresh) return cached;
  const e = process.env;
  const gameDir = e.R6_GAME_DIR || DEFAULT_GAME_DIR;
  const gameReplays = path.join(gameDir, 'MatchReplay');
  const replayDir =
    e.R6_REPLAY_DIR || (exists(gameReplays) ? gameReplays : (findUp('MatchReplay') ?? gameReplays));
  const oodleDll = e.R6_OODLE_DLL || KNOWN_OODLE.find((p) => exists(p));
  const repoRoot = findRepoRoot();
  const fixturesDir =
    e.R6_FIXTURES_DIR || findUp('.fixtures') || path.join(repoRoot ?? process.cwd(), '.fixtures');
  const forgeIndex = e.R6_FORGE_INDEX || path.join(fixturesDir, 'forge-index.bin');
  const hasGame = exists(path.join(gameDir, 'datapc64.forge')) || exists(gameDir);
  const hasReplays = exists(replayDir);
  cached = {
    gameDir,
    replayDir,
    oodleDll,
    fixturesDir,
    forgeIndex,
    repoRoot,
    real: e.R6_REAL === '1' && hasGame && hasReplays,
    realReplays: e.R6_REAL === '1' && hasReplays,
    worker: e.R6_WORKER === '1',
    hasGame,
    hasReplays,
    hasOodle: exists(oodleDll),
    hasForgeIndex: exists(forgeIndex),
  };
  return cached;
}

/** Corpus matches from docs/research/test-corpus.json (`edge` = include edge cases). */
export function corpus(edge = false): CorpusMatch[] {
  const root = findRepoRoot();
  if (!root) return [];
  const j = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'research', 'test-corpus.json'), 'utf8')) as {
    matches: CorpusMatch[];
    edgeCases?: CorpusMatch[];
  };
  return edge ? [...j.matches, ...(j.edgeCases ?? [])] : j.matches;
}

/** Per-season reference matches from docs/research/test-corpus.json (`seasons`, unit 144). */
export function seasonCorpus(): SeasonCorpusMatch[] {
  const root = findRepoRoot();
  if (!root) return [];
  const j = JSON.parse(fs.readFileSync(path.join(root, 'docs', 'research', 'test-corpus.json'), 'utf8')) as {
    seasons?: SeasonCorpusMatch[];
  };
  return j.seasons ?? [];
}

/** Absolute .rec paths of a corpus match folder (sorted R01…). Empty when unavailable. */
export function corpusRounds(match: CorpusMatch | string): string[] {
  const env = testEnv();
  const folder = typeof match === 'string' ? match : match.folder;
  const dir = path.join(env.replayDir, folder);
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.rec'))
    .sort()
    .map((f) => path.join(dir, f));
}

/** The primary test round (Villa R01 by default) or undefined when the replays are missing. */
export function primaryRound(): string | undefined {
  const m = corpus()[0];
  if (!m) return undefined;
  const rounds = corpusRounds(m);
  return (m.primaryRound && rounds.find((r) => r.endsWith(m.primaryRound as string))) || rounds[0];
}

/** A per-test scratch dir under the OS temp dir (`%TEMP%/r6-e2e/<name>`), created fresh. */
export function scratchDir(name: string): string {
  const base = path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'r6-e2e', name);
  fs.mkdirSync(base, { recursive: true });
  return base;
}
