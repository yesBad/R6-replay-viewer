/**
 * Guard for the loading screen (unit 96): every phase the map scene build reports through `progress(…)`
 * is listed in `MAP_SCENE_BUILD_PHASES` (@r6/shared), so the loading screen has a share for it. A phase
 * missing from that list made the build stage bar drop back during the phase (`emissive-bake`). Reads the
 * sources handed the build's hooks (`BuildHooks`) and the job wrapper: the phases are string literals at the
 * `progress(` calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAP_SCENE_BUILD_PHASES } from '@r6/shared';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
/** Terminal phases of a job (not part of the build's progress). */
const TERMINAL = new Set(['cached', 'done']);

/** Phase literals passed to `progress(` / `hooks.progress(` in a source file, in source order. */
function reportedPhases(file: string): string[] {
  const text = fs.readFileSync(path.join(src, file), 'utf8');
  return [...text.matchAll(/\bprogress\(\s*['"`]([\w-]+)['"`]/g)].map((m) => m[1]);
}

/** Every forge source file that is handed the map scene build's hooks (`BuildHooks`). */
function hookFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(src, dir), { withFileTypes: true })) {
      const rel = path.join(dir, e.name);
      if (e.isDirectory()) walk(rel);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) {
        if (/\bBuildHooks\b/.test(fs.readFileSync(path.join(src, rel), 'utf8'))) out.push(rel);
      }
    }
  };
  walk('.');
  return out;
}

describe('map scene build phases', () => {
  const files = hookFiles();
  const builder = reportedPhases(path.join('mapscene', 'builder.ts'));
  const job = reportedPhases(path.join('mapscene', 'index.ts'));
  const all = [...files.flatMap(reportedPhases), ...job];

  it('finds the progress calls', () => {
    expect(files).toEqual(
      expect.arrayContaining([path.join('mapscene', 'builder.ts'), path.join('lighting', 'hook.ts')]),
    );
    expect(builder.length).toBeGreaterThan(5);
    expect(all).toContain('lighting');
    expect(job).toContain('validate');
  });

  it('every reported phase is in MAP_SCENE_BUILD_PHASES', () => {
    const known = new Set<string>(MAP_SCENE_BUILD_PHASES);
    const unknown = all.filter((p) => !known.has(p) && !TERMINAL.has(p));
    expect(unknown).toEqual([]);
  });

  it('every listed phase is reported', () => {
    const reported = new Set(all);
    expect(MAP_SCENE_BUILD_PHASES.filter((p) => !reported.has(p))).toEqual([]);
  });

  it('the builder reports its phases in the listed order', () => {
    const order = [...new Set(builder.filter((p) => !TERMINAL.has(p)))];
    const listed = MAP_SCENE_BUILD_PHASES.filter((p) => order.includes(p));
    expect(order).toEqual(listed);
  });
});
