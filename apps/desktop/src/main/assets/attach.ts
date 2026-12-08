/**
 * Weapon attachment models (unit 55): the `attachments` job kind of the asset service. Key = comma-separated
 * loadout attachment uids (`Loadout.attachments[].uid`, decimal); one cache dir per uid
 * (`attachments/<uid>/manifest.json`), built by @r6/forge `buildAttachments` in the extract worker.
 * Mirrors the gadgets kind (unit 36): ensure = wait for active jobs covering the uids, else one job for the rest.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type AttachmentAsset,
  type AttachmentRef,
  attachmentUrl,
  isAttachmentKey,
  type JobRequest,
  type JobState,
} from '@r6/shared';
import { assetMainFile, assetState, type Freshness, listKeys, MOCK_JOB_ID, writeStamp } from './cache';
import { JobCancelledError, type JobRecord } from './jobRunner';

/** What ensureAttachmentsWith needs from the asset service. */
export interface AttachHost {
  mock: boolean;
  cacheDir(): string;
  /** Manifest URL of a uid (unit 77: a non-live build's lives under `builds/<key>/`); default `attachmentUrl`. */
  url?(uid: string): string;
  freshness(): Promise<Freshness>;
  active(): JobRecord[];
  /** Join an active job (raises its priority); resolves when it ends. */
  rejoin(req: JobRequest): Promise<unknown>;
  inCooldown(uid: string): boolean;
  canSubmit(): Promise<boolean>;
  submit(key: string): Promise<unknown>;
  /** Mark a uid failed (cooldown). */
  fail(uid: string): void;
  /** Cache size changed. */
  dirty(): void;
}

/** Canonical form of one attachment key (decimal without leading zeros), or undefined. */
export function attachmentKeyOf(u: unknown): string | undefined {
  if (!isAttachmentKey(u)) return undefined;
  // unit 85: `<uid>-<skin>` keys carry the replay's equipped skin
  const [uid, skin] = u.split('-');
  return skin !== undefined && /[1-9]/.test(skin) ? `${BigInt(uid)}-${BigInt(skin)}` : BigInt(uid).toString();
}

/** Attachment uids (or `<uid>-<skin>` keys) as cache keys: canonical decimal, never '0'. */
export function attachmentKeys(list: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const u of list) {
    const k = attachmentKeyOf(u);
    if (k) out.add(k);
  }
  return [...out];
}

const exists = (f: string) => fs.existsSync(f);

/** Mock mode: a manifest without a model (the renderer keeps the proxy optic). */
export function writeMockAttachmentManifest(cacheDir: string, uid: string): void {
  const dir = path.join(cacheDir, 'attachments', uid);
  fs.mkdirSync(dir, { recursive: true });
  const asset: AttachmentAsset = {
    format: 'r6-attachment',
    version: 1,
    uid,
    role: 'unknown',
    kind: '',
    error: 'mock mode',
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(asset));
  writeStamp(dir, { v: 1, kind: 'attachments', key: uid, jobId: MOCK_JOB_ID, builtAt: asset.builtAt });
}

export async function ensureAttachmentsWith(
  host: AttachHost,
  uidList: unknown,
): Promise<Record<string, AttachmentRef | null>> {
  const out: Record<string, AttachmentRef | null> = {};
  const list: unknown[] = Array.isArray(uidList) ? uidList : [];
  const uids = attachmentKeys(list);
  for (const u of list) if (typeof u === 'string' && !attachmentKeyOf(u)) out[u] = null;
  const cacheDir = host.cacheDir();
  const ref = (u: string): AttachmentRef => ({
    uid: u,
    manifestUrl: host.url ? host.url(u) : attachmentUrl(u),
  });
  if (host.mock) {
    for (const u of uids) {
      writeMockAttachmentManifest(cacheDir, u);
      out[u] = ref(u);
    }
    host.dirty();
    return out;
  }
  const want = await host.freshness();
  const missing = uids.filter((u) => assetState(cacheDir, 'attachments', u, want) !== 'fresh');
  if (missing.length) {
    const waits: Promise<unknown>[] = [];
    const covered = new Set<string>();
    for (const j of host.active()) {
      if (j.kind !== 'attachments') continue;
      const inJob = (j.key ?? '').split(',');
      if (!missing.some((u) => inJob.includes(u))) continue;
      for (const u of inJob) covered.add(u);
      waits.push(host.rejoin(j.req));
    }
    const todo = missing.filter((u) => !covered.has(u) && !host.inCooldown(u));
    if (todo.length && (await host.canSubmit())) {
      waits.push(
        host.submit(todo.sort().join(',')).catch((e) => {
          if (e instanceof JobCancelledError) return;
          for (const u of todo) if (!exists(assetMainFile(cacheDir, 'attachments', u))) host.fail(u);
          throw e;
        }),
      );
    }
    await Promise.allSettled(waits);
  }
  for (const u of uids) out[u] = exists(assetMainFile(cacheDir, 'attachments', u)) ? ref(u) : null;
  return out;
}

/** Status per uid: one job covers several uids, the latest job containing the uid wins. */
export function attachmentStates(
  cacheDir: string,
  jobs: readonly JobRecord[],
  want: Freshness,
  combine: (disk: 'fresh' | 'stale' | 'missing', latest: JobRecord | undefined) => JobState,
): Record<string, JobState> {
  const byUid = new Map<string, JobRecord>();
  for (const j of jobs) {
    if (j.kind !== 'attachments') continue;
    for (const u of (j.key ?? '').split(',')) {
      const prev = byUid.get(u);
      if (!prev || j.createdAt >= prev.createdAt) byUid.set(u, j);
    }
  }
  const out: Record<string, JobState> = {};
  for (const u of new Set([...listKeys(cacheDir, 'attachments'), ...byUid.keys()])) {
    if (!isAttachmentKey(u)) continue;
    out[u] = combine(assetState(cacheDir, 'attachments', u, want), byUid.get(u));
  }
  return out;
}
