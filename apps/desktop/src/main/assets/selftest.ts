/**
 * Unit 124: "Check game files" (Settings › Diagnostics). Reads a few representative resources of a build with
 * timings: the forge index state, one block of each main forge (Oodle), a map's World, an operator's body and
 * weapon models, an optic, one sound bank, and the sections of the animation library. The forge reads run in
 * their own worker (`selftest.worker.ts`, the index opened read-only), one call per check, so the UI never
 * waits and a cancel ends the worker mid-read. One run at a time; the last result goes into the report.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MAPS, OPERATORS } from '@r6/game-data';
import {
  type AnimLibrary,
  reasonText,
  type SelfTestCheck,
  type SelfTestProgress,
  type SelfTestReport,
} from '@r6/shared';
import type { JobEnv } from './executors';
import type { IndexInfo } from './service';

/** One check: `run` resolves with its state and detail (a throw is a failure with the error). */
export interface SelfTestStep {
  id: string;
  label: string;
  run(): Promise<Pick<SelfTestCheck, 'state' | 'detail'>> | Pick<SelfTestCheck, 'state' | 'detail'>;
}

export interface RunOptions {
  signal?: AbortSignal;
  onProgress?(p: SelfTestProgress): void;
  now?(): number;
}

/** Run steps in order with timings; stops between steps once `signal` aborts. Never throws. */
export async function runSelfTest(
  steps: readonly SelfTestStep[],
  o: RunOptions = {},
): Promise<SelfTestReport> {
  const now = o.now ?? Date.now;
  const at = now();
  const checks: SelfTestCheck[] = [];
  let cancelled = false;
  for (const s of steps) {
    if (o.signal?.aborted) {
      cancelled = true;
      break;
    }
    const t0 = now();
    let r: Pick<SelfTestCheck, 'state' | 'detail'>;
    try {
      r = await s.run();
    } catch (e) {
      r = { state: 'fail', detail: reasonText(e) ?? 'error' };
    }
    if (o.signal?.aborted && r.state === 'fail') {
      cancelled = true;
      break; // the worker was ended under it: not a finding
    }
    const c: SelfTestCheck = { id: s.id, label: s.label, state: r.state, ms: Math.round(now() - t0) };
    if (r.detail) c.detail = r.detail;
    checks.push(c);
    o.onProgress?.({ done: checks.length, total: steps.length, check: c });
  }
  const report: SelfTestReport = { at, ms: Math.round(now() - at), checks };
  if (cancelled) report.cancelled = true;
  return report;
}

/** The animation library's sections (melee, locomotion, actions, deaths, first person, rappel) as checks. */
export function animSectionChecks(lib: AnimLibrary | undefined, why: string | undefined): SelfTestStep[] {
  const warn = (prefix: string) =>
    lib?.warnings?.filter((w) => w.toLowerCase().startsWith(prefix)).join('; ') || undefined;
  const section = (
    id: string,
    label: string,
    count: (l: AnimLibrary) => number,
    unit: string,
    prefix: string,
  ): SelfTestStep => ({
    id: `anim:${id}`,
    label: `Animation ${label}`,
    run: () => {
      if (!lib) return { state: 'fail', detail: why ? `no library: ${why}` : 'no library built yet' };
      const n = count(lib);
      const w = warn(prefix);
      return n > 0
        ? { state: 'pass', detail: `${n} ${unit}${w ? ` (${w})` : ''}` }
        : { state: 'fail', detail: w ?? `no ${unit}` };
    },
  });
  return [
    section('melee', 'melee', (l) => l.melee.length, 'melee clips', 'melee'),
    section('locomotion', 'locomotion', (l) => l.locomotion?.length ?? 0, 'locomotion cycles', 'locomotion'),
    section('actions', 'actions (DBNO, revive)', (l) => l.actions?.length ?? 0, 'action clips', 'actions'),
    section('deaths', 'deaths', (l) => l.deaths?.length ?? 0, 'death clips', 'deaths'),
    section(
      'fp',
      'first person',
      (l) => (l.fp ? Object.keys(l.fp.clips).length + l.fp.melee.length : 0),
      'first-person clips',
      'fp',
    ),
    {
      id: 'anim:rappel',
      label: 'Animation rappel',
      run: () => {
        if (!lib) return { state: 'skip', detail: 'no library' };
        const n = lib.clips.filter((c) => /rappel/i.test(c.name)).length;
        return n
          ? { state: 'pass', detail: `${n} rappel clips` }
          : { state: 'info', detail: 'not a library section: rappelling is posed procedurally' };
      },
    },
  ];
}

/** Maps whose World the check tries, most played first (every known world id of each). */
export function worldCandidates(): { label: string; worldId: string }[] {
  const ranked = MAPS.filter((m) => m.ranked);
  const rest = MAPS.filter((m) => !m.ranked && m.key !== 'mock');
  return [...ranked, ...rest].flatMap((m) => m.worldIds.map((worldId) => ({ label: m.name, worldId })));
}

/** An operator with known heroname uids (Ash first: in every build since launch). */
export function operatorCandidate(): { label: string; heroName: string } | undefined {
  const op =
    OPERATORS.find((o) => o.key === 'ash' && o.heroNames?.length) ??
    OPERATORS.find((o) => o.heroNames?.length);
  const heroName = op?.heroNames?.[0];
  return op && heroName ? { label: op.name, heroName } : undefined;
}

/** Loadout optics of the reference rounds (unit 55): the first one the index holds is read. */
export const OPTIC_CANDIDATES: readonly { label: string; uid: string }[] = [
  { label: 'Holo sight', uid: '238373620560' },
  { label: 'Red dot', uid: '238373621101' },
  { label: 'Scope 2.5x', uid: '403332439097' },
];

/** The first bank of the sound job's media index (`<cache>/sound/media-index.json`), when it exists. */
export function firstSoundBank(cacheDir: string): { uid: string; name?: string } | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(cacheDir, 'sound', 'media-index.json'), 'utf8')) as {
      banks?: { uid: string; name?: string; size: number }[];
    };
    const banks = (j.banks ?? []).filter((b) => typeof b.uid === 'string');
    // a mid-sized bank: big enough to hold objects, not the multi-MB init bank
    const pick = [...banks].sort((a, b) => a.size - b.size)[Math.floor(banks.length / 2)];
    return pick ? { uid: pick.uid, ...(pick.name ? { name: pick.name } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** The worker side (`selftest.worker.ts`), or a fake in tests. */
export interface SelfTestWorker {
  call<T>(method: string, args?: unknown[]): Promise<T>;
  terminate(): Promise<void>;
}

export interface SelfTestDeps {
  mock: boolean;
  canExtract(buildKey?: string): Promise<{ ok: true; env: JobEnv } | { ok: false; reason: string }>;
  indexInfo(buildKey?: string): Promise<IndexInfo>;
  /** The build's cached animation library and why there is none. */
  animLibrary(buildKey?: string): { lib?: AnimLibrary; reason?: string };
  worker: SelfTestWorker;
  log(msg: string): void;
}

/** What the worker answers to `open`. */
export interface SelfTestOpen {
  entries: number;
  forges: string[];
}

export class SelfTestService {
  private running: { abort: AbortController; done: Promise<SelfTestReport> } | undefined;
  last: SelfTestReport | null = null;

  constructor(private readonly d: SelfTestDeps) {}

  get busy(): boolean {
    return !!this.running;
  }

  /** Start a run (or join the one in flight). */
  run(req: { buildKey?: string } = {}, onProgress?: (p: SelfTestProgress) => void): Promise<SelfTestReport> {
    if (this.running) return this.running.done;
    const abort = new AbortController();
    const done = this.execute(req.buildKey, abort.signal, onProgress).finally(() => {
      this.running = undefined;
    });
    this.running = { abort, done };
    return done;
  }

  async cancel(): Promise<void> {
    const r = this.running;
    if (!r) return;
    r.abort.abort();
    await this.d.worker.terminate().catch(() => undefined);
    await r.done.catch(() => undefined);
  }

  private async execute(
    buildKey: string | undefined,
    signal: AbortSignal,
    onProgress?: (p: SelfTestProgress) => void,
  ): Promise<SelfTestReport> {
    const steps = await this.steps(buildKey);
    const report = await runSelfTest(steps, { signal, onProgress });
    if (buildKey) report.buildKey = buildKey;
    await this.d.worker.call('close').catch(() => undefined);
    const fails = report.checks.filter((c) => c.state === 'fail');
    this.d.log(
      `check game files: ${report.checks.length - fails.length} ok, ${fails.length} failed in ${report.ms} ms${report.cancelled ? ' (cancelled)' : ''}${fails.length ? `: ${fails.map((c) => `${c.label}: ${c.detail ?? ''}`).join('; ')}` : ''}`,
    );
    this.last = report;
    return report;
  }

  private async steps(buildKey: string | undefined): Promise<SelfTestStep[]> {
    if (this.d.mock) {
      const skip = (id: string, label: string): SelfTestStep => ({
        id,
        label,
        run: () => ({ state: 'skip', detail: 'mock mode: no game files' }),
      });
      // the mock has no game library: its sections are not failures
      const lib = this.d.animLibrary(buildKey).lib;
      return [
        skip('index', 'Forge index'),
        ...(lib ? animSectionChecks(lib, 'mock mode') : [skip('anim', 'Animation library')]),
      ];
    }
    const steps: SelfTestStep[] = [];
    let info: IndexInfo | undefined;
    steps.push({
      id: 'index',
      label: 'Forge index',
      run: async () => {
        info = await this.d.indexInfo(buildKey);
        const gaps = info.incomplete
          ? `; ${info.incomplete.tables} tables in ${info.incomplete.forges} forges could not be read${info.incomplete.error ? ` (${info.incomplete.error})` : ''}`
          : '';
        const base = `${info.state}${info.entries !== undefined ? `, ${info.entries.toLocaleString('en-US')} entries` : ''}${info.builtAt ? `, built ${info.builtAt}` : ''}${info.staleForges ? `, ${info.staleForges} forges changed since` : ''}`;
        return { state: info.state === 'fresh' && !gaps ? 'pass' : 'fail', detail: base + gaps };
      },
    });
    let opened: SelfTestOpen | undefined;
    let openError: string | undefined;
    steps.push({
      id: 'open',
      label: 'Open the index (Oodle DLL)',
      run: async () => {
        if (info?.state === 'missing') {
          openError = 'no forge index yet';
          return { state: 'skip', detail: openError };
        }
        const can = await this.d.canExtract(buildKey);
        if (!can.ok) {
          openError = can.reason;
          return { state: 'fail', detail: can.reason };
        }
        try {
          opened = await this.d.worker.call<SelfTestOpen>('open', [can.env]);
        } catch (e) {
          openError = reasonText(e) ?? 'error';
          throw e;
        }
        const dll = can.env.oodlePath ? path.basename(can.env.oodlePath) : 'no DLL';
        return { state: 'pass', detail: `${opened.entries.toLocaleString('en-US')} entries, ${dll}` };
      },
    });
    const viaWorker = (
      id: string,
      label: string,
      kind: string,
      arg: () => unknown,
      none = 'nothing to read',
    ): SelfTestStep => ({
      id,
      label,
      run: async () => {
        if (!opened) return { state: 'skip', detail: `index not open${openError ? ` (${openError})` : ''}` };
        const a = await arg();
        if (a === undefined) return { state: 'skip', detail: none };
        return this.d.worker.call<Pick<SelfTestCheck, 'state' | 'detail'>>('check', [kind, a]);
      },
    });
    // one block per main forge; the list comes from the opened index, so these steps are added lazily
    const forgeSteps: SelfTestStep = {
      id: 'oodle',
      label: 'Oodle: one block of each main forge',
      run: async () => {
        if (!opened) return { state: 'skip', detail: `index not open${openError ? ` (${openError})` : ''}` };
        const parts: string[] = [];
        let failed = false;
        for (const name of opened.forges) {
          const t0 = Date.now();
          const r = await this.d.worker.call<Pick<SelfTestCheck, 'state' | 'detail'>>('check', [
            'block',
            name,
          ]);
          if (r.state === 'fail') failed = true;
          parts.push(
            `${name} ${r.state === 'pass' ? 'ok' : 'FAILED'} ${Date.now() - t0} ms${r.state === 'pass' ? '' : `: ${r.detail ?? ''}`}`,
          );
        }
        if (!opened.forges.length) return { state: 'fail', detail: 'no main forge in the index' };
        return { state: failed ? 'fail' : 'pass', detail: parts.join('; ') };
      },
    };
    steps.push(forgeSteps);
    steps.push(viaWorker('world', 'Map World', 'world', () => worldCandidates()));
    const op = operatorCandidate();
    steps.push(viaWorker('body', 'Operator body model', 'body', () => op));
    steps.push(viaWorker('weapon', 'Operator weapon model', 'weapon', () => op));
    steps.push(viaWorker('optic', 'Weapon optic', 'optic', () => OPTIC_CANDIDATES));
    steps.push(
      viaWorker(
        'sound',
        'Sound bank',
        'bank',
        async () => {
          const can = await this.d.canExtract(buildKey);
          return can.ok ? firstSoundBank(can.env.cacheDir) : undefined;
        },
        'the sound index is not built yet',
      ),
    );
    const anim = this.d.animLibrary(buildKey);
    steps.push(...animSectionChecks(anim.lib, anim.reason));
    return steps;
  }
}
