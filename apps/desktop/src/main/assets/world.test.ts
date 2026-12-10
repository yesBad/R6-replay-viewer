import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorldNotFoundError } from '@r6/forge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { incompleteIndexForges, indexHasUid, readIndexHeader } from './cache';
import { writeUidIndex } from './testing';
import {
  incompleteMessage,
  mapLabel,
  notInBuildMessage,
  oodleVersionOf,
  packageGaps,
  precheckWorld,
  worldFailureMessage,
} from './world';

const CLUBHOUSE = '407193663917';
const PKG = 'datapc64_pvp04_clubhouse_mod.forge';
const LABEL = 'Y11S3 (build 10030685)';

let tmp: string;
let file: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-108-world-'));
  file = path.join(tmp, 'index', 'forge-index.bin');
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('index uid lookup without loading the index (unit 108)', () => {
  it('binary-searches the sorted uid section', () => {
    const uids = [1n, 7n, 2n ** 63n + 5n, BigInt(CLUBHOUSE), 2n ** 64n - 1n, 99n];
    writeUidIndex(file, { uids });
    const h = readIndexHeader(file);
    expect(h?.entries).toBe(6);
    expect(h && h.uidsAt % 8).toBe(0);
    for (const u of uids) expect(indexHasUid(file, u)).toBe(true);
    for (const u of [0n, 2n, 98n, 100n, BigInt(CLUBHOUSE) + 1n, 2n ** 63n])
      expect(indexHasUid(file, u)).toBe(false);
    expect(indexHasUid(path.join(tmp, 'missing.bin'), 1n)).toBeUndefined();
    writeUidIndex(file, { uids: [] });
    expect(indexHasUid(file, 1n)).toBe(false);
  });

  it('reads the gaps a lossy walk left (skipped TOCs, the DLL)', () => {
    writeUidIndex(file, {
      uids: [1n],
      forges: [
        {
          name: 'datapc64.forge',
          skipped: 3,
          skipError: 'Oodle: chunk 0 decompressed 0 of 28 (asset at 4096)',
        },
        { name: PKG, packageWorldId: CLUBHOUSE, skipped: 1 },
        { name: 'datapc64_merged_bnk_mesh.forge' },
      ],
      oodle: 'oo2core_5_win64.dll',
    });
    const h = readIndexHeader(file);
    expect(h?.oodle).toBe('oo2core_5_win64.dll');
    const gaps = incompleteIndexForges(h!);
    expect(gaps.tables).toBe(4);
    expect(gaps.forges.map((f) => f.name)).toEqual(['datapc64.forge', PKG]);
  });
});

describe('precheckWorld (unit 108)', () => {
  const check = () => precheckWorld(file, CLUBHOUSE, { buildLabel: LABEL });
  const state = (p: ReturnType<typeof check>) => ('why' in p ? `${p.state}:${p.why}` : p.state);

  it('builds when the World is indexed, or when it cannot tell', () => {
    expect(state(check())).toBe('proceed:unknown'); // no index yet
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'not an index');
    expect(state(check())).toBe('proceed:unknown');
    writeUidIndex(file, {
      uids: [1n, BigInt(CLUBHOUSE)],
      forges: [{ name: PKG, packageWorldId: CLUBHOUSE }],
    });
    expect(state(check())).toBe('proceed:indexed');
    // an index that names no map package (core files only, a test index) cannot say that a map is missing
    writeUidIndex(file, { uids: [1n] });
    expect(state(check())).toBe('proceed:unknown');
    expect(state(precheckWorld(file, 'not-a-number', { buildLabel: LABEL }))).toBe('proceed:unknown');
  });

  it("lets the worker walk the map's package again when the index left the World out", () => {
    writeUidIndex(file, {
      uids: [1n],
      forges: [{ name: 'datapc64.forge' }, { name: PKG, packageWorldId: CLUBHOUSE }],
    });
    expect(state(check())).toBe('proceed:package');
  });

  it('fails up front, in words, when the build has no package for the map', () => {
    writeUidIndex(file, {
      uids: [1n],
      forges: [{ name: 'datapc64.forge' }, { name: 'datapc64_pvp02_bank.forge', packageWorldId: '1' }],
    });
    const p = check();
    expect(p).toMatchObject({
      state: 'absent',
      message: 'Clubhouse is not in the game files of Y11S3 (build 10030685)',
    });
  });

  it('gaps in other forges do not explain a map the build does not have', () => {
    writeUidIndex(file, {
      uids: [1n],
      forges: [
        { name: 'datapc64_sound.forge', skipped: 12 },
        { name: 'datapc64_pvp02_bank.forge', packageWorldId: '1' },
      ],
      oodle: 'oo2core_9_win64.dll',
    });
    expect(check()).toMatchObject({
      state: 'absent',
      message: 'Clubhouse is not in the game files of Y11S3 (build 10030685)',
    });
  });
});

describe('map failure messages (unit 108)', () => {
  it('never shows a type id; says what to do', () => {
    const wrongKind = new WorldNotFoundError(CLUBHOUSE, 'wrong-kind', { kind: 0xb4f9751b }).message;
    const m = worldFailureMessage(`Error: ${wrongKind}\n    at x`, LABEL);
    expect(m).toBe(
      'Clubhouse is stored in a format this version of the app cannot read: the game files (Y11S3 (build 10030685)) may be newer than the app. Update R6 Replay Viewer',
    );
    expect(m).not.toMatch(/0x/i);
    expect(worldFailureMessage(new WorldNotFoundError(CLUBHOUSE, 'unreadable').message, LABEL)).toBe(
      'Clubhouse could not be read from the game files of Y11S3 (build 10030685). If the game was just updated, open the round again; if not, let Steam or Ubisoft Connect verify the game files',
    );
    expect(worldFailureMessage(new WorldNotFoundError(CLUBHOUSE, 'not-indexed').message, LABEL)).toBe(
      'Clubhouse is not in the game files of Y11S3 (build 10030685)',
    );
    expect(worldFailureMessage('ENOSPC: no space left on device', LABEL)).toBeUndefined();
  });

  it("blames the index, not the build, when the map's package could not be fully read", () => {
    const header = {
      forges: [
        { name: PKG, size: 1, mtimeMs: 1, packageWorldId: CLUBHOUSE, skipped: 2 },
        { name: 'datapc64_sound.forge', size: 1, mtimeMs: 1, skipped: 40 },
      ],
      oodle: 'oo2core_9_win64.dll',
    };
    expect(packageGaps(header.forges, CLUBHOUSE).map((f) => f.name)).toEqual([PKG]);
    const notIndexed = new WorldNotFoundError(CLUBHOUSE, 'not-indexed').message;
    expect(worldFailureMessage(notIndexed, LABEL, header)).toBe(
      'Clubhouse is missing from the game file index: 2 tables in 1 game file could not be read with oo2core_9_win64.dll. Rebuild the game file index in Settings › Assets; if this stays, choose another Oodle DLL there',
    );
    // gaps elsewhere (a sound forge) say nothing about the map
    const elsewhere = { forges: header.forges.slice(1), oodle: header.oodle };
    expect(worldFailureMessage(notIndexed, LABEL, elsewhere)).toBe(
      'Clubhouse is not in the game files of Y11S3 (build 10030685)',
    );
    expect(incompleteMessage(CLUBHOUSE, header.forges.slice(0, 1), 'oo2core_5_win64.dll')).toBe(
      'Clubhouse is missing from the game file index: 2 tables in 1 game file could not be read with oo2core_5_win64.dll. Oodle v5 (oo2core_5) is too old for Siege X: its data needs Oodle 2.6 or newer (oo2core_6 … oo2core_9); choose a newer Oodle DLL in Settings › Assets',
    );
    expect(incompleteMessage('5', header.forges.slice(0, 1))).toMatch(
      /^The map \(world 5\) is missing from the game file index: 2 tables in 1 game file could not be read\. Rebuild the game file index/,
    );
  });

  it('an older world id of a reworked map is that layout, not the whole map, missing', () => {
    expect(notInBuildMessage('837214085', LABEL)).toBe(
      "This replay's older layout of Clubhouse (world 837214085) is not in the game files of Y11S3 (build 10030685)",
    );
    expect(notInBuildMessage(CLUBHOUSE, LABEL)).toBe(
      'Clubhouse is not in the game files of Y11S3 (build 10030685)',
    );
    expect(notInBuildMessage('5', LABEL)).toBe(
      'The map (world 5) is not in the game files of Y11S3 (build 10030685)',
    );
  });

  it('labels', () => {
    expect(mapLabel(CLUBHOUSE)).toBe('Clubhouse');
    expect(mapLabel('5')).toBe('The map (world 5)');
    expect(oodleVersionOf('C:/x/oo2core_9_win64.dll')).toBe(9);
    expect(oodleVersionOf('oo2core_5_win64.DLL')).toBe(5);
    expect(oodleVersionOf('liboo2corelinux64.so')).toBeUndefined();
    expect(oodleVersionOf(undefined)).toBeUndefined();
  });
});
