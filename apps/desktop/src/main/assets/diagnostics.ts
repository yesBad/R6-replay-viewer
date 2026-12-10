/**
 * Diagnostics report (unit 108, `assets:diagnostics`): a plain-text block a user can paste into a support
 * request when a map does not load. It says which game build the replay needs and which one the assets were read
 * from, the install (source, Steam build id, depot manifests, season, code), the Oodle DLL, the forge index (state,
 * age, entries, forges it could not fully read) and whether the map's World is in it.
 *
 * Privacy: the report never contains player, account or Steam names (none of its inputs carry them), every path
 * has the Windows user folder replaced (`C:\Users\<user>\…`, the home folder → `%USERPROFILE%`), and the OS
 * account name is replaced wherever else it appears.
 */
import {
  type AssetDiagnosticsQuery,
  type ClientDiagnostics,
  formatFallback,
  type InstallInfo,
  type ReplayBuildNeed,
  type SelfTestReport,
} from '@r6/shared';
import { type BuildIdentityCheck, formatBuildIdentity } from '../install/identityCheck';
import type { AssetDiagnosis } from './service';
import { mapLabel } from './world';

export interface DiagnosticsInput {
  appVersion: string;
  platform: string;
  query: AssetDiagnosticsQuery;
  install?: InstallInfo;
  /** Install identity as the build resolver sees it (code / season / manifests). */
  installIdentity?: { code?: number; season?: string; codeFrom?: string; manifests?: Record<string, string> };
  /** How the replay's build resolves (`builds.resolve`), when the query names its version. */
  need?: ReplayBuildNeed;
  assets: AssetDiagnosis;
  /** Unit 123: the live animation library: why it is unavailable or incomplete, or its warnings. */
  animLibrary?: string;
  /** Unit 124: Steam's build identity against the catalog and what the app inferred. */
  identity?: BuildIdentityCheck;
  /** Unit 124: the GPU as main sees it (`app.getGPUInfo`): adapter ids and driver. */
  gpuDriver?: string;
  /** Unit 124: the last "Check game files" run this session. */
  selfTest?: SelfTestReport | null;
  /** Unit 124: the last warnings and errors of the log (main, workers, renderer), redacted. */
  recentErrors?: string[];
  /** Unit 124: where the log files are (redacted like every path). */
  logDir?: string;
  now: number;
}

const GB = 1024 ** 3;

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

const yes = (v: boolean | undefined) => (v === undefined ? 'unknown' : v ? 'yes' : 'no');
const join = (parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(' · ');

/** The report, unredacted (`redactUserPaths` runs on the result). */
export function formatDiagnostics(d: DiagnosticsInput): string {
  const q = d.query;
  const a = d.assets;
  const lines: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value) lines.push(`${label}: ${value}`);
  };
  lines.push(`R6 Replay Viewer diagnostics (${new Date(d.now).toISOString()})`);
  add('App', `${d.appVersion} · ${d.platform}`);
  if (q.version || q.code || q.worldId)
    add(
      'Replay',
      join([
        q.version,
        q.code ? `code ${q.code}` : '',
        q.worldId ? `${mapLabel(q.worldId)} (world ${q.worldId})` : '',
      ]),
    );
  if (d.need)
    add(
      'Replay build',
      join([
        d.need.available
          ? `available as ${d.need.buildKey ?? 'live'}`
          : `not on this PC (missing: ${d.need.missing ?? '?'})`,
        d.need.reason,
      ]),
    );
  add(
    'Assets read from',
    join([a.buildKey, a.label, a.error ? `error: ${a.error}` : '', a.mock ? 'mock mode' : '']),
  );
  if (d.install) {
    const i = d.install;
    const id = d.installIdentity;
    const manifests = Object.entries(id?.manifests ?? {})
      .map(([depot, m]) => `${depot}:${m}`)
      .join(', ');
    add(
      'Game install',
      i.exists
        ? join([
            i.source ?? 'unknown source',
            i.buildId ? `Steam build id ${i.buildId}` : 'no Steam build id',
            manifests ? `depots ${manifests}` : 'no depot manifests',
            id?.season ? `season ${id.season}` : '',
            id?.code ? `code ${id.code}${id.codeFrom ? ` (from ${id.codeFrom})` : ''}` : 'code unknown',
            i.version ? `newest replay ${i.version}` : '',
          ])
        : 'not found',
    );
    add('Game folder', i.gameDir);
  }
  if (a.gameDir && a.gameDir !== d.install?.gameDir) add('Build folder', a.gameDir);
  if (a.forges) add('Forge files', `${a.forges.count} (${(a.forges.bytes / GB).toFixed(1)} GB)`);
  if (a.scopes?.length) add('Build scopes', a.scopes.join(', '));
  const others = a.builds.filter((b) => b.key !== a.buildKey);
  add(
    'Other builds',
    others.length
      ? others
          .map(
            (b) =>
              `${b.key} (${join([b.label, b.scopes?.join('+'), b.complete === false ? 'partial' : ''])})`,
          )
          .join('; ')
      : 'none',
  );
  if (a.oodle)
    add(
      'Oodle',
      a.oodle.ok
        ? join([a.oodle.file, a.oodle.version ? `v${a.oodle.version}` : '', a.oodle.source, 'ok'])
        : `not usable: ${a.oodle.error ?? 'none found'}${a.oodle.file ? ` (${a.oodle.file})` : ''}`,
    );
  if (a.index) {
    const x = a.index;
    add(
      'Forge index',
      join([
        x.state,
        x.builtAt ? `built ${x.builtAt} (${ago(d.now - Date.parse(x.builtAt))})` : 'never built',
        x.entries !== undefined ? `${x.entries.toLocaleString('en-US')} entries` : '',
        x.forges !== undefined ? `${x.forges} forges` : '',
        x.staleForges ? `${x.staleForges} forges changed since` : '',
      ]),
    );
    if (x.incomplete)
      add(
        'Forge index gaps',
        join([
          `${x.incomplete.tables} tables in ${x.incomplete.forges} forges could not be read`,
          x.incomplete.oodle ? `with ${x.incomplete.oodle}` : '',
          x.incomplete.error,
        ]),
      );
  }
  // unit 123: asset reads that failed and were skipped, and the animation library's state
  if (a.readFailures)
    add(
      'Forge read errors',
      `${a.readFailures.job}, ${ago(d.now - a.readFailures.at)}: ${a.readFailures.message}`,
    );
  add('Animation library', d.animLibrary);
  if (a.world) {
    const w = a.world;
    add(
      'World in index',
      join([
        yes(w.inIndex),
        w.packageForges.length
          ? `package ${w.packageForges.join(', ')}`
          : 'no package forge for this map in the index',
      ]),
    );
    add('Pre-check', w.precheck);
    add(
      'Map scene',
      join([
        w.cache ? `cache ${w.cache}` : '',
        w.job ? `last job ${w.job.state}${w.job.error ? `: ${w.job.error}` : ''}` : 'no job this session',
      ]),
    );
  }
  lines.push(...formatUnit124(d));
  return lines.join('\n');
}

/** Most fallback lines and recent errors a report lists. */
export const REPORT_MAX_FALLBACKS = 60;
export const REPORT_MAX_ERRORS = 20;

/**
 * Unit 124: build identity, GPU, quality and switches, the fallback registry, the last "Check game files" run and
 * the last errors. Empty sections are left out, so a report without renderer data reads as before.
 */
function formatUnit124(d: DiagnosticsInput): string[] {
  const out: string[] = [];
  const add = (label: string, value: string | undefined) => {
    if (value) out.push(`${label}: ${value}`);
  };
  if (d.identity) out.push(...formatBuildIdentity(d.identity));
  const c: ClientDiagnostics = d.query.client ?? {};
  const g = c.gpu;
  if (g || d.gpuDriver)
    add(
      'GPU',
      join([
        g?.renderer ?? 'renderer unknown',
        g?.version,
        g?.contextLost ? `${g.contextLost} context losses` : '',
        d.gpuDriver,
      ]),
    );
  if (g?.limits && Object.keys(g.limits).length)
    add(
      'GPU limits',
      Object.entries(g.limits)
        .map(([k, v]) => `${k} ${v}`)
        .join(' · '),
    );
  if (g?.extensions) {
    const missing = Object.entries(g.extensions)
      .filter(([, on]) => !on)
      .map(([k]) => k);
    add('GPU extensions missing', missing.length ? missing.join(', ') : 'none');
  }
  add('Quality', c.quality);
  if (c.switches) add('Changed switches', c.switches.length ? c.switches.join('; ') : 'none (all defaults)');
  if (c.fallbacks) {
    const f = c.fallbacks;
    const total = f.reduce((a, e) => a + e.count, 0);
    out.push(`Fallbacks: ${f.length ? `${f.length} (${total} times)` : 'none'}`);
    for (const e of f.slice(0, REPORT_MAX_FALLBACKS)) out.push(`  - ${formatFallback(e)}`);
    if (f.length > REPORT_MAX_FALLBACKS) out.push(`  - … ${f.length - REPORT_MAX_FALLBACKS} more`);
  }
  const t = d.selfTest;
  if (t) {
    const n = (s: string) => t.checks.filter((x) => x.state === s).length;
    out.push(
      `Check game files: ${join([
        `${n('pass')} pass`,
        n('fail') ? `${n('fail')} FAIL` : '',
        n('skip') ? `${n('skip')} skipped` : '',
        t.cancelled ? 'cancelled' : '',
        `${(t.ms / 1000).toFixed(1)} s`,
        ago(d.now - t.at),
      ])}`,
    );
    for (const x of t.checks)
      out.push(
        `  - ${x.state.toUpperCase()} ${x.label}${x.ms !== undefined ? ` (${x.ms} ms)` : ''}${x.detail ? `: ${x.detail}` : ''}`,
      );
  }
  add('Logs', d.logDir);
  const errors = [...(d.recentErrors ?? []), ...(c.errors ?? [])].slice(-REPORT_MAX_ERRORS);
  if (d.recentErrors || c.errors) {
    out.push(`Recent warnings and errors: ${errors.length ? errors.length : 'none'}`);
    for (const e of errors) out.push(`  ${e.split('\n')[0]}`);
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace the user's home folder with `%USERPROFILE%` and any other `<drive>:\Users\<name>` (or `/Users/<name>`,
 * `/home/<name>`) with `<user>`, in either slash style. Public folders (`C:\Users\Public`, `Default`, `Shared`)
 * stay. `userName` (the OS account name) is replaced wherever else it appears as a word, e.g. in a game folder
 * like `D:\Games-<name>\Siege` or a OneDrive path.
 */
export function redactUserPaths(text: string, home?: string, userName?: string): string {
  let out = text;
  if (home && home.length > 3) {
    const variants = new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')]);
    for (const v of variants) out = out.replace(new RegExp(escapeRe(v), 'gi'), '%USERPROFILE%');
  }
  out = out.replace(/([A-Za-z]:[\\/]+Users[\\/]+)(?!Public\b|Default\b|<user>)[^\\/\r\n]+/gi, '$1<user>');
  out = out.replace(/(\/(?:Users|home)\/)(?!Public\b|Default\b|Shared\b|<user>)[^/\r\n]+/gi, '$1<user>');
  if (userName && userName.trim().length >= 3)
    out = out.replace(
      new RegExp(`(?<![A-Za-z0-9])${escapeRe(userName.trim())}(?![A-Za-z0-9])`, 'gi'),
      '<user>',
    );
  return out;
}
