/**
 * `cli versions <dir> [--parse] [--json]` (unit 78). OWNER: unit 78.
 *
 * For every match folder under `<dir>` (or `<dir>` itself when it holds `.rec` files): header version,
 * season, build code, version profile, support level, round count and the failures found:
 *   - a file that is not a replay, an unreadable header, an unsupported format;
 *   - a truncated file (container tables or frame stream cut short; `RecContainer.truncated`);
 *   - a frame-stream blob whose chunk headers do not add up to its size (checked without decompressing);
 *   - with `--parse`: every round is parsed (`parseRound`) and failed decoders are listed too.
 * No player names are printed.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ReplayFormatSupport } from '@r6/shared';
import { ByteReader } from '../core/ByteReader';
import { describeDamage, openRecProbe, readContainer } from '../core/container';
import { profileFor } from '../core/profiles';
import { listRoundFiles } from '../core/summary';
import { parseRound } from '../match';
import { fmtMs, table } from './format';

export interface RoundCheck {
  file: string;
  size: number;
  version?: string;
  code?: number;
  season?: string;
  profile?: string;
  support?: ReplayFormatSupport;
  /** Why the format is legacy / unsupported / unverified. */
  reason?: string;
  /** Truncation found (`describeDamage`). */
  truncated?: string;
  failures: string[];
}

const SUPPORT_RANK: Record<ReplayFormatSupport, number> = { full: 0, legacy: 1, unsupported: 2 };

export interface MatchVersions {
  match: string;
  version?: string;
  season?: string;
  /** Build codes of the rounds (normally one). */
  codes: number[];
  profile?: string;
  support?: string;
  reason?: string;
  rounds: number;
  /** 1-based rounds whose file is truncated. */
  truncatedRounds: number[];
  failures: string[];
  ms: number;
}

export interface VersionsReport {
  dir: string;
  parsed: boolean;
  matches: MatchVersions[];
  totals: {
    matches: number;
    rounds: number;
    bySupport: Record<string, number>;
    byCode: Record<string, number>;
    bySeason: Record<string, number>;
    truncatedRounds: number;
    matchesWithFailures: number;
  };
}

/** Walk a blob's chunk headers (no decompression): ok when they end exactly at the blob end. */
export function checkBlobChunks(
  bytes: Uint8Array,
  offset: number,
  size: number,
): { chunks: number; ok: boolean; reason?: string } {
  const end = offset + size;
  if (end > bytes.length)
    return { chunks: 0, ok: false, reason: `blob ends at ${end}, file at ${bytes.length}` };
  const r = new ByteReader(bytes, offset, end);
  if (r.remaining < 4 || r.u32() !== 1) return { chunks: 0, ok: false, reason: `blob @${offset}: no u32 1` };
  let chunks = 0;
  while (r.remaining >= 16) {
    const at = r.pos;
    if (r.str(8) !== '200VRPMC') return { chunks, ok: false, reason: `chunk @${at}: bad magic` };
    r.u32();
    const zLen = r.u32();
    if (zLen > r.remaining)
      return { chunks, ok: false, reason: `chunk @${at}: ${zLen} B > ${r.remaining} B left` };
    r.skip(zLen);
    chunks++;
  }
  return r.remaining
    ? { chunks, ok: false, reason: `${r.remaining} stray bytes at the blob end` }
    : { chunks, ok: true };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function checkRound(file: string, parse: boolean): Promise<RoundCheck> {
  const name = path.basename(file);
  const probe = await openRecProbe(file);
  const out: RoundCheck = { file: name, size: probe.size, failures: [] };
  if (!probe.magic) {
    out.failures.push(`${name}: ${probe.error}`);
    return out;
  }
  const p = profileFor(probe);
  Object.assign(out, {
    version: p.version || undefined,
    code: p.code,
    season: p.season,
    profile: p.id,
    support: p.support,
    reason: p.reason,
  });
  if (p.support === 'unsupported') {
    out.failures.push(`${name}: unsupported: ${p.reason}`);
    return out;
  }
  if (p.support === 'full' && !probe.header) {
    out.failures.push(`${name}: ${probe.error}`);
    return out;
  }
  if (parse) {
    try {
      const r = await parseRound(file);
      const d = r.diagnostics;
      if (d.truncated) out.truncated = describeDamage(d.truncated);
      for (const [n, rep] of Object.entries(d.decoders))
        if (!rep.ok && !(n === 'container' && d.truncated))
          out.failures.push(`${name}: ${n} failed: ${rep.note ?? ''}`);
    } catch (e) {
      out.failures.push(`${name}: ${msg(e)}`);
    }
  } else if (p.support === 'full') {
    try {
      const b = await fs.readFile(file);
      const c = readContainer(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
      if (c.truncated) out.truncated = describeDamage(c.truncated);
      else {
        const chk = checkBlobChunks(c.bytes, c.frameLocator.offset, c.frameLocator.size);
        if (!chk.ok) out.failures.push(`${name}: frame stream: ${chk.reason}`);
      }
    } catch (e) {
      out.failures.push(`${name}: ${msg(e)}`);
    }
  }
  if (out.truncated) out.failures.push(`${name}: ${out.truncated}`);
  return out;
}

/** Match folders under `dir` (or `dir` itself when it holds .rec files), sorted; DissectTmp is skipped. */
export async function matchFolders(dir: string): Promise<string[]> {
  if ((await listRoundFiles(dir)).length) return [dir];
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === 'DissectTmp') continue;
    const sub = path.join(dir, e.name);
    if ((await listRoundFiles(sub)).length) out.push(sub);
  }
  return out.sort();
}

export async function checkMatch(folder: string, parse: boolean): Promise<MatchVersions> {
  const t0 = performance.now();
  const files = await listRoundFiles(folder);
  const rounds: RoundCheck[] = [];
  for (const f of files) rounds.push(await checkRound(f, parse));
  const first = rounds.find((r) => r.support) ?? rounds[0];
  const rank = (r: RoundCheck) => (r.support ? SUPPORT_RANK[r.support] : -1);
  const worst = rounds.reduce<RoundCheck | undefined>((a, r) => (!a || rank(r) > rank(a) ? r : a), undefined);
  return {
    match: path.basename(folder),
    version: first?.version,
    season: first?.season,
    codes: [...new Set(rounds.map((r) => r.code).filter((c): c is number => c !== undefined))],
    profile: worst?.profile,
    support: worst?.support,
    reason: worst?.reason,
    rounds: files.length,
    truncatedRounds: rounds.flatMap((r, i) => (r.truncated ? [i + 1] : [])),
    failures: rounds.flatMap((r) => r.failures),
    ms: Math.round(performance.now() - t0),
  };
}

export async function versionsReport(
  dir: string,
  parse: boolean,
  onMatch?: (m: MatchVersions, i: number, n: number) => void,
): Promise<VersionsReport> {
  const folders = await matchFolders(dir);
  const matches: MatchVersions[] = [];
  for (let i = 0; i < folders.length; i++) {
    const m = await checkMatch(folders[i], parse);
    matches.push(m);
    onMatch?.(m, i, folders.length);
  }
  const count = (key: (m: MatchVersions) => string[]) => {
    const o: Record<string, number> = {};
    for (const m of matches) for (const k of key(m)) o[k] = (o[k] ?? 0) + 1;
    return o;
  };
  return {
    dir,
    parsed: parse,
    matches,
    totals: {
      matches: matches.length,
      rounds: matches.reduce((s, m) => s + m.rounds, 0),
      bySupport: count((m) => [m.support ?? 'unreadable']),
      byCode: count((m) => (m.codes.length ? m.codes.map(String) : ['?'])),
      bySeason: count((m) => [m.season ?? '?']),
      truncatedRounds: matches.reduce((s, m) => s + m.truncatedRounds.length, 0),
      matchesWithFailures: matches.filter((m) => m.failures.length).length,
    },
  };
}

export function formatVersionsReport(rep: VersionsReport): string {
  const out: string[] = [];
  out.push(
    table(
      [
        'Match',
        'Version',
        'Season',
        'Build',
        'Profile',
        'Support',
        '>Rnds',
        'Truncated',
        '>Time',
        'Failures',
      ],
      rep.matches.map((m) => [
        m.match,
        m.version ?? '-',
        m.season ?? '-',
        m.codes.join(',') || '-',
        m.profile ?? '-',
        m.support ?? '-',
        m.rounds,
        m.truncatedRounds.length
          ? m.truncatedRounds.map((r) => `R${String(r).padStart(2, '0')}`).join(',')
          : '-',
        fmtMs(m.ms),
        m.failures.length ? String(m.failures.length) : '-',
      ]),
    ),
    '',
  );
  const t = rep.totals;
  const kv = (o: Record<string, number>) =>
    Object.entries(o)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ');
  out.push(
    `  ${t.matches} matches, ${t.rounds} rounds${rep.parsed ? ' (parsed)' : ' (headers + container tables)'}`,
    `  support: ${kv(t.bySupport)} · season: ${kv(t.bySeason)} · build: ${kv(t.byCode)}`,
    `  truncated rounds: ${t.truncatedRounds} · matches with failures: ${t.matchesWithFailures}`,
  );
  const reasons = [...new Set(rep.matches.map((m) => m.reason).filter(Boolean))];
  for (const r of reasons) out.push(`  note: ${r}`);
  for (const m of rep.matches) {
    if (!m.failures.length) continue;
    out.push(`  ${m.match}:`);
    for (const f of m.failures) out.push(`    ${f}`);
  }
  return out.join('\n');
}

export async function versionsCli(args: string[]): Promise<number> {
  args = [...args];
  const take = (f: string) => {
    const i = args.indexOf(f);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  const json = take('--json');
  const parse = take('--parse');
  const dir = args[0];
  if (!dir) {
    console.error('usage: cli versions <MatchReplay dir | match folder> [--parse] [--json]');
    return 2;
  }
  const quiet = json || !process.stderr.isTTY;
  const rep = await versionsReport(
    path.resolve(dir),
    parse,
    quiet ? undefined : (m, i, n) => process.stderr.write(`\r  ${i + 1}/${n} ${m.match}   `),
  );
  if (!quiet) process.stderr.write('\r\x1b[K');
  console.log(json ? JSON.stringify(rep, null, 2) : formatVersionsReport(rep));
  return 0;
}
