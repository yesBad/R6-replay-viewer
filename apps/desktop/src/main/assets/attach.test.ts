import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AttachHost, attachmentKeys, attachmentStates, ensureAttachmentsWith } from './attach';
import type { JobRecord } from './jobRunner';

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-attach-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function host(cacheDir: string, over: Partial<AttachHost> = {}): AttachHost {
  return {
    mock: false,
    cacheDir: () => cacheDir,
    freshness: async () => ({}),
    active: () => [],
    rejoin: async () => undefined,
    inCooldown: () => false,
    canSubmit: async () => true,
    submit: async () => undefined,
    fail: () => undefined,
    dirty: () => undefined,
    ...over,
  };
}

describe('attachments asset kind', () => {
  it('canonicalises keys and rejects junk', () => {
    expect(attachmentKeys(['0042', '42', '0', 'x', 7, '238373621454'])).toEqual(['42', '238373621454']);
  });

  it('unit 85: accepts `<uid>-<skin>` keys (canonical, zero skin → plain uid)', () => {
    expect(attachmentKeys(['42-0099', '42-0', '0-5', '42-', '-5', '42-5-6', '42-5'])).toEqual([
      '42-99',
      '42',
      '42-5',
    ]);
  });

  it('unit 85: builds and reports skinned keys', async () => {
    const dir = tmp();
    const submit = vi.fn(async (key: string) => {
      for (const k of key.split(',')) {
        const d = path.join(dir, 'attachments', k);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'manifest.json'), '{}');
      }
    });
    const out = await ensureAttachmentsWith(host(dir, { submit }), ['10-7', '10']);
    expect(submit).toHaveBeenCalledWith('10,10-7');
    expect(out['10-7']?.manifestUrl).toContain('attachments/10-7/manifest.json');
    expect(out['10']).not.toBeNull();
    const states = attachmentStates(
      dir,
      [],
      {},
      (disk) => ({ status: disk === 'missing' ? 'idle' : 'done' }) as never,
    );
    expect(Object.keys(states).sort()).toEqual(['10', '10-7']);
  });

  it('mock mode writes manifests without a model', async () => {
    const dir = tmp();
    const out = await ensureAttachmentsWith(host(dir, { mock: true }), ['5', 'bad']);
    expect(out.bad).toBeNull();
    expect(out['5']?.manifestUrl).toContain('attachments/5/manifest.json');
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'attachments', '5', 'manifest.json'), 'utf8'));
    expect(m.format).toBe('r6-attachment');
    expect(m.model).toBeUndefined();
  });

  it('submits one job for the missing uids and reports failures', async () => {
    const dir = tmp();
    const submit = vi.fn(async (key: string) => {
      // the job builds the first uid only
      const d = path.join(dir, 'attachments', key.split(',')[0]);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'manifest.json'), '{}');
    });
    const out = await ensureAttachmentsWith(host(dir, { submit }), ['20', '10']);
    expect(submit).toHaveBeenCalledWith('10,20');
    expect(out['10']).not.toBeNull();
    expect(out['20']).toBeNull();
  });

  it('joins an active job covering the uids instead of submitting', async () => {
    const dir = tmp();
    const submit = vi.fn(async () => undefined);
    const rejoin = vi.fn(async () => undefined);
    const job = {
      kind: 'attachments',
      key: '10,11',
      req: { kind: 'attachments', key: '10,11' },
    } as JobRecord;
    await ensureAttachmentsWith(host(dir, { submit, rejoin, active: () => [job] }), ['10']);
    expect(rejoin).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('reports the latest job state per uid', () => {
    const dir = tmp();
    const jobs = [
      { kind: 'attachments', key: '1,2', createdAt: 1, jobId: 'a' },
      { kind: 'attachments', key: '2', createdAt: 2, jobId: 'b' },
      { kind: 'gadgets', key: '1', createdAt: 3, jobId: 'c' },
    ] as JobRecord[];
    const s = attachmentStates(
      dir,
      jobs,
      {},
      (_disk, j) => ({ state: 'running', progress: 0, jobId: j?.jobId }) as never,
    );
    expect((s['1'] as unknown as { jobId: string }).jobId).toBe('a');
    expect((s['2'] as unknown as { jobId: string }).jobId).toBe('b');
  });
});
