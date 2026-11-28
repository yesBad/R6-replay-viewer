/**
 * The parse worker's progress parse must return exactly what `parseRound` returns (decoder timings
 * aside). Plan maths always; equivalence on real rounds with R6_REAL=1 (counts only, no names printed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DECODER_ORDER, parseRound } from '@r6/rec-parser';
import type { RoundData } from '@r6/shared';
import { corpus, corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { PARSE_COST, type ParseStep, parsePlan, parseRoundWithProgress } from './parseProgress';

/** Drop the decoder/container timings (`ms`), which differ run to run. */
function untimed(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(untimed);
  if (!v || typeof v !== 'object' || ArrayBuffer.isView(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) if (k !== 'ms') out[k] = untimed(x);
  return out;
}

describe('parsePlan', () => {
  it('starts at 0, grows through every decoder in order and leaves room for the assembly', () => {
    const plan = parsePlan();
    const steps = ['read', 'container', ...DECODER_ORDER, 'assemble'];
    expect(Object.keys(plan)).toEqual(steps);
    expect(plan.read).toBe(0);
    for (let i = 1; i < steps.length; i++) expect(plan[steps[i]]).toBeGreaterThan(plan[steps[i - 1]]);
    expect(plan.assemble).toBeLessThan(1);
    // the measured costs: pawns is the biggest step
    const width = (k: string) =>
      (steps.indexOf(k) + 1 < steps.length ? plan[steps[steps.indexOf(k) + 1]] : 1) - plan[k];
    expect(width('pawns')).toBeGreaterThan(width('devices'));
  });

  it('a decoder added later gets the default cost', () => {
    const plan = parsePlan(['possession', 'newDecoder']);
    expect(Object.keys(plan)).toEqual(['read', 'container', 'possession', 'newDecoder', 'assemble']);
    expect(PARSE_COST.newDecoder).toBeUndefined();
    expect(plan.assemble).toBeGreaterThan(plan.newDecoder);
  });
});

describe('parseRoundWithProgress', () => {
  it('a file that is not a replay fails like parseRound', async () => {
    const dir = scratchDir(`32/parse-${process.pid}`);
    const file = path.join(dir, 'garbage.rec');
    fs.writeFileSync(file, Buffer.from('not a replay at all, just some bytes'.repeat(20)));
    const steps: ParseStep[] = [];
    const a = await parseRound(file).then(
      (r) => ({ ok: true as const, r }),
      (e: Error) => ({ ok: false as const, e: e.message }),
    );
    const b = await parseRoundWithProgress(file, (s) => steps.push(s)).then(
      (r) => ({ ok: true as const, r }),
      (e: Error) => ({ ok: false as const, e: e.message }),
    );
    expect(b.ok).toBe(a.ok);
    if (!a.ok && !b.ok) expect(b.e).toBe(a.e);
    if (a.ok && b.ok) expect(untimed(b.r)).toEqual(untimed(a.r));
    expect(steps[0]).toEqual({ phase: 'read', progress: 0 });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

const env = testEnv();

describe.skipIf(!env.real)('parseRoundWithProgress on real rounds (R6_REAL=1)', () => {
  // first and last round of the first two corpus matches
  const files = corpus()
    .slice(0, 2)
    .flatMap((m) => {
      const r = corpusRounds(m);
      return r.length ? [r[0], r[r.length - 1]] : [];
    });

  it.each(files.map((f) => [path.basename(f), f]))(
    '%s: same RoundData as parseRound, monotonic steps',
    async (_n, file) => {
      const steps: ParseStep[] = [];
      const t0 = performance.now();
      const withProgress: RoundData = await parseRoundWithProgress(file, (s) => steps.push({ ...s }));
      const t1 = performance.now();
      const plain = await parseRound(file);
      const t2 = performance.now();
      expect(untimed(withProgress)).toEqual(untimed(plain));
      expect(steps.map((s) => s.step ?? s.phase)).toEqual([
        'read',
        'container',
        ...DECODER_ORDER,
        'assemble',
      ]);
      for (let i = 1; i < steps.length; i++) expect(steps[i].progress).toBeGreaterThan(steps[i - 1].progress);
      console.log(
        `[32] ${path.basename(file)}: ${(fs.statSync(file).size / 1048576).toFixed(1)} MB, progress parse ${Math.round(t1 - t0)} ms, parseRound ${Math.round(t2 - t1)} ms, ${steps.length} steps, ${plain.tracks.length} tracks`,
      );
    },
  );
});
