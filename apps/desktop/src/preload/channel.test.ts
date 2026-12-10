import fs from 'node:fs';
import path from 'node:path';
import { IPC_CHANNEL_PATTERN, type IpcCancelled } from '@r6/shared';
import { describe, expect, it } from 'vitest';

describe('preload channel allow-list', () => {
  it('matches IPC_CHANNEL_PATTERN (a new IPC domain must be added to both)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    const m = /const CHANNEL = (\/.+\/);/.exec(src);
    expect(m?.[1]).toBe(String(IPC_CHANNEL_PATTERN));
  });

  it('unwraps the cancelled answer by the key of IpcCancelled (unit 145)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf8');
    const key: keyof IpcCancelled = 'r6Cancelled';
    expect(/const CANCELLED = '([^']+)';/.exec(src)?.[1]).toBe(key);
  });
});
