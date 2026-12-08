/**
 * Real Oodle fetch: the real DepotDownloader, the remembered Steam login, Destiny 2's depot, then the DLL is
 * validated by loading it (koffi). Opt-in, because it logs in to Steam (paced: Steam rate-limits logins):
 *
 *   R6_REAL_OODLE_FETCH=1 R6_DEPOT_TOOL=<DepotDownloader.exe with a remembered login> R6_DEPOT_USERNAME=<user> \
 *     bunx vitest run apps/desktop/src/main/depot/oodle/oodle.real.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectDllFile, probeOodleDll } from '../../assets/oodle';
import { runDepot } from '../tool';
import { type FetchAppFiles, fetchOodleDll } from '.';

const tool = process.env.R6_DEPOT_TOOL;
const username = process.env.R6_DEPOT_USERNAME;
const enabled = process.env.R6_REAL_OODLE_FETCH === '1' && !!tool && !!username;

describe.skipIf(!enabled)('Oodle fetch (real Steam)', () => {
  it('downloads oo2core from Destiny 2 and the DLL loads', async () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-oodle-real-'));
    try {
      const fetchAppFiles: FetchAppFiles = async (o) => {
        const args = [
          '-app',
          String(o.app),
          '-depot',
          String(o.depot),
          '-dir',
          o.dir,
          '-filelist',
          o.filelist,
        ];
        args.push('-username', String(username), '-remember-password', '-loginid', '7313');
        const r = await runDepot(String(tool), args, { signal: o.signal });
        if (r.error) throw new Error(r.error.message);
      };
      const got = await fetchOodleDll(
        { userData, fetchAppFiles, inspect: inspectDllFile, log: () => {} },
        new AbortController().signal,
      );
      expect(path.basename(got.path)).toMatch(/^oo2core_\d+_win64\.dll$/);
      const probe = await probeOodleDll(got.path);
      expect(probe).toMatchObject({ ok: true });
      expect(probe.size).toBeGreaterThan(100_000);
    } finally {
      // Windows keeps a DLL loaded by this process locked: leave the temp folder then
      try {
        fs.rmSync(userData, { recursive: true, force: true });
      } catch {
        /* loaded DLL */
      }
    }
  }, 300_000);
});
