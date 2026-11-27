import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { testEnv } from '@r6/shared/node';
import { afterAll, describe, expect, it } from 'vitest';
import { findCandidates, inspectDll, inspectDllFile, OODLE_EXPORT, probeOodleDll } from './oodle';
import { makePe } from './testing';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-19-oodle-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('static PE check', () => {
  it('accepts an x64 DLL exporting OodleLZ_Decompress', () => {
    expect(inspectDll(makePe(['OodleLZ_Compress', OODLE_EXPORT]))).toMatchObject({ ok: true, exports: true });
  });

  it('rejects missing exports, 32-bit images and non-PE files', () => {
    expect(inspectDll(makePe(['OodleLZ_Compress', 'OodleLZ_Decompressor']))).toMatchObject({
      ok: false,
      exports: false,
    });
    expect(inspectDll(makePe([OODLE_EXPORT], 0x14c)).error).toMatch(/64-bit/);
    expect(inspectDll(new Uint8Array(16)).ok).toBe(false);
    expect(inspectDll(new TextEncoder().encode('MZ'.padEnd(200, 'x'))).ok).toBe(false);
  });

  it('probe reports missing files and bad DLLs without loading them', async () => {
    const missing = await probeOodleDll(path.join(tmp, 'oo2core_8_win64.dll'));
    expect(missing).toMatchObject({ ok: false, version: 8, error: 'file not found' });
    const fake = path.join(tmp, 'oo2core_9_win64.dll');
    fs.writeFileSync(fake, makePe(['SomethingElse']));
    const bad = await probeOodleDll(fake);
    expect(bad).toMatchObject({ ok: false, version: 9 });
    expect(bad.error).toMatch(/not exported/);
    expect(inspectDllFile(fake).ok).toBe(false);
  });
});

const env = testEnv();
describe.runIf(env.real && env.hasOodle)('real Oodle DLL (R6_REAL=1)', () => {
  it('validates the machine DLL by loading it', async () => {
    const dll = env.oodleDll as string;
    expect(inspectDllFile(dll).ok).toBe(true);
    const p = await probeOodleDll(dll);
    expect(p.ok).toBe(true);
    expect(p.size).toBeGreaterThan(100_000);
  });

  it('finds candidates with sizes and versions', () => {
    const c = findCandidates({ deep: false });
    expect(c.length).toBeGreaterThan(0);
    expect(c[0].size).toBeGreaterThan(0);
    expect(c.some((x) => x.ok)).toBe(true);
    console.log(
      `[19] oodle candidates: ${c.map((x) => `v${x.version}/${x.source}/${x.ok ? 'ok' : 'bad'}`).join(', ')}`,
    );
  });
});
