/**
 * Builds local test fixtures into R6_FIXTURES_DIR (default <repo>/.fixtures, gitignored):
 *   forge-index.bin           persistent forge index (incremental; ~95 s cold)
 *   mock-mapscene/            sample MapScene (createMockMapScene)
 *   clouds/<mapKey>.json      per-map pawn position clouds (z histogram + sampled xyz) from the corpus
 * Usage: bun scripts/fixtures-build.ts [--no-index] [--no-clouds]
 * Never writes to the game install.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildIndex, findOodleDll, loadIndex, loadOodle, saveIndex, writeMapSceneFiles } from '@r6/forge';
import { likelyPawns, PacketStream, readRawTransforms } from '@r6/rec-parser';
import { createMockMapScene } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';

const args = new Set(process.argv.slice(2));
const env = testEnv();
mkdirSync(env.fixturesDir, { recursive: true });
console.log(`[fixtures] dir ${env.fixturesDir}`);

// 1. mock mapscene
{
  const { manifest, files } = createMockMapScene();
  const dir = path.join(env.fixturesDir, 'mock-mapscene');
  writeMapSceneFiles(dir, manifest, files);
  console.log(`[fixtures] mock mapscene → ${dir}`);
}

// 2. forge index
if (!args.has('--no-index')) {
  if (!env.hasGame) console.warn('[fixtures] game install not found; skipping forge index');
  else {
    const dll = env.oodleDll ?? findOodleDll();
    if (!dll) console.warn('[fixtures] no Oodle DLL found; skipping forge index');
    else {
      const oodle = await loadOodle(dll);
      const prev = loadIndex(env.forgeIndex);
      const t0 = Date.now();
      const idx = buildIndex(env.gameDir, {
        oodle,
        previous: prev ?? undefined,
        onProgress: (p) => {
          if (p.done % 20 === 0 || p.done === p.total)
            console.log(`[fixtures] index ${p.done}/${p.total} ${p.forge}`);
        },
      });
      saveIndex(idx, env.forgeIndex);
      console.log(`[fixtures] forge index → ${env.forgeIndex} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
  }
}

// 3. position clouds
if (!args.has('--no-clouds')) {
  const outDir = path.join(env.fixturesDir, 'clouds');
  mkdirSync(outDir, { recursive: true });
  for (const m of corpus(true)) {
    const rounds = corpusRounds(m);
    if (!rounds.length) continue;
    const zs: number[] = [];
    const pts: number[] = [];
    for (const file of rounds) {
      const ps = await PacketStream.open(file);
      const pawns = new Set(likelyPawns(ps));
      for (const tr of readRawTransforms(ps, (id) => pawns.has(id)).values()) {
        for (let i = 0; i < tr.pos.length; i += 3) {
          zs.push(tr.pos[i + 2]);
          if ((i / 3) % 10 === 0)
            pts.push(+tr.pos[i].toFixed(2), +tr.pos[i + 1].toFixed(2), +tr.pos[i + 2].toFixed(2));
        }
      }
    }
    const hist: Record<string, number> = {};
    for (const z of zs) {
      const b = (Math.round(z * 2) / 2).toFixed(1);
      hist[b] = (hist[b] ?? 0) + 1;
    }
    const out = path.join(outDir, `${m.map}.json`);
    writeFileSync(
      out,
      JSON.stringify({
        map: m.map,
        worldId: m.worldId,
        rounds: rounds.length,
        samples: zs.length,
        zHist: hist,
        points: pts,
      }),
    );
    console.log(`[fixtures] cloud ${m.map}: ${zs.length} samples → ${out}`);
  }
}
console.log('[fixtures] done');
