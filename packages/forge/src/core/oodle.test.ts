import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findOodleCandidates, MIN_OODLE_VERSION, oodleTooOld } from './oodle';

describe('Oodle version floor (unit 108)', () => {
  it('rejects DLLs older than Leviathan (Oodle 2.6, oo2core_6)', () => {
    expect(MIN_OODLE_VERSION).toBe(6);
    expect(oodleTooOld(5)).toBe(
      'Oodle v5 (oo2core_5) is too old for Siege X: its data needs Oodle 2.6 or newer (oo2core_6 … oo2core_9)',
    );
    expect(oodleTooOld(3)).toMatch(/^Oodle v3 \(oo2core_3\) is too old/);
    for (const v of [6, 7, 8, 9]) expect(oodleTooOld(v)).toBeUndefined();
    // unknown version (a renamed DLL): not judged
    expect(oodleTooOld(0)).toBeUndefined();
    expect(oodleTooOld(undefined)).toBeUndefined();
  });

  const dirs: string[] = [];
  const envBefore = process.env.R6_OODLE_DLL;
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
    if (envBefore === undefined) delete process.env.R6_OODLE_DLL;
    else process.env.R6_OODLE_DLL = envBefore;
  });

  it('ranks a too-old DLL below every usable one, even when it was chosen in Settings or the env', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-108-oodle-'));
    dirs.push(dir);
    const old = path.join(dir, 'oo2core_5_win64.dll');
    const good = path.join(dir, 'oo2core_9_win64.dll');
    fs.writeFileSync(old, 'x');
    fs.writeFileSync(good, 'x');
    process.env.R6_OODLE_DLL = good;
    const ours = findOodleCandidates({ explicit: old, deep: false }).filter((c) => c.path.startsWith(dir));
    expect(ours.map((c) => [path.basename(c.path), c.source])).toEqual([
      ['oo2core_9_win64.dll', 'env'],
      ['oo2core_5_win64.dll', 'settings'],
    ]);
    // a too-old env DLL ranks below a usable one from Settings, and below Steam candidates (last of all)
    process.env.R6_OODLE_DLL = old;
    const all = findOodleCandidates({ explicit: good, deep: false });
    expect(path.basename(all[0].path)).toBe('oo2core_9_win64.dll');
    expect(all[all.length - 1].path).toBe(old);
  });
});
