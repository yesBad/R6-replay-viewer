/**
 * Executors behind the asset job runner:
 *  - `workerExecutor`: `runJob` in the extract worker (main/workers/extract.worker.ts → @r6/forge runJob).
 *    The worker has no cooperative cancel, so cancelling terminates it (WorkerClient restarts it lazily;
 *    the next job re-opens the Forge).
 *  - `mockExecutor`: R6_MOCK — simulated phases with progress, writes the mock MapScene / characters.
 */
import { MOCK_WORLD_ID } from '@r6/shared';
import type { WorkerClient } from '../workers/client';
import type { ExtractWorkerOptions } from '../workers/extract.worker';
import { JobCancelledError, type RunnableJob, type WorkerProgress } from './jobRunner';
import { writeMockAttachment, writeMockCharacter, writeMockGadget, writeMockMapScene } from './mock';

/** Everything the extract worker needs besides the request (resolved when the job starts). */
export interface JobEnv {
  gameDir: string;
  indexPath: string;
  oodlePath?: string;
  cacheDir: string;
  textureTier: number;
}

export interface ExtractExecutor {
  run(job: RunnableJob, env: JobEnv, onProgress: (p: WorkerProgress) => void): Promise<unknown>;
  /** Abort the running job. */
  cancel(job: RunnableJob): Promise<void>;
  /** Drop worker-side state (the cached Forge), e.g. before a forced index rebuild. */
  reset(): Promise<void>;
}

export function workerExecutor(client: WorkerClient): ExtractExecutor {
  return {
    run: (job, env, onProgress) => {
      const opts: ExtractWorkerOptions = { ...env, jobId: job.jobId };
      return client.call('runJob', [job.req, opts], (p) => onProgress((p ?? {}) as WorkerProgress));
    },
    cancel: () => client.terminate(),
    reset: () => client.terminate(),
  };
}

const MOCK_PHASES: Record<string, string[]> = {
  index: ['forges'],
  ui: ['fonts', 'operators', 'icons', 'mapart'],
  mapScene: ['placements', 'meshes', 'materials', 'textures', 'write'],
  sound: ['media', 'soundmap'],
};

export function mockExecutor(
  opts: {
    stepMs?: number;
    stepsPerPhase?: number;
    /** Whole-job duration per kind (ms), overriding `stepMs` (e2e: R6_MOCK_CHARACTERS_MS, unit 92). */
    jobMs?: Partial<Record<string, number>>;
  } = {},
): ExtractExecutor {
  const perPhase = opts.stepsPerPhase ?? 2;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    run: async (job, env, onProgress) => {
      const { kind, key, force } = job.req;
      const heroes =
        kind === 'characters' || kind === 'gadgets' || kind === 'attachments'
          ? (key ?? '').split(',').filter(Boolean)
          : [];
      const phases = heroes.length ? heroes.map(() => kind) : (MOCK_PHASES[kind] ?? [kind]);
      const total = Math.max(1, phases.length * perPhase);
      const jobMs = opts.jobMs?.[kind];
      const stepMs = jobMs ? jobMs / total : (opts.stepMs ?? 60);
      for (let i = 0; i < total; i++) {
        if (job.signal.aborted) throw new JobCancelledError(job.jobId);
        const phase = phases[Math.floor(i / perPhase)] ?? kind;
        const hero = heroes.length ? heroes[Math.floor(i / perPhase)] : undefined;
        onProgress({ phase, done: i, total, message: hero ?? `mock ${phase}` });
        await sleep(stepMs);
      }
      if (job.signal.aborted) throw new JobCancelledError(job.jobId);
      if (kind === 'mapScene') writeMockMapScene(env.cacheDir, !!force);
      for (const h of heroes)
        if (kind === 'gadgets') writeMockGadget(env.cacheDir, h);
        else if (kind === 'attachments') writeMockAttachment(env.cacheDir, h);
        else writeMockCharacter(env.cacheDir, h);
      onProgress({ phase: 'done', done: total, total });
      if (kind === 'index') return { entries: 0 };
      if (kind === 'mapScene') return { worldId: MOCK_WORLD_ID };
      return { mock: true };
    },
    cancel: async () => undefined, // run() polls job.signal
    reset: async () => undefined,
  };
}
