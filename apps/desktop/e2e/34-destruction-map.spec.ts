/**
 * Unit 34 (destruction-map) replay join, R6_REAL=1, Node side only (no app window): builds the MapScene
 * of the corpus Clubhouse, Villa and Outback matches (no textures, own cache under %TEMP%\r6-e2e\34\join)
 * and joins every misc `impact` / `decal` / `blood` target entity of every round of that match against
 * `manifest.breakables[].entityUid`. Targets are sorted into breakable / map (any placed map entity) /
 * replay (an entity the replay itself tracks: devices, weapons, health, loadouts, other misc) / other.
 * Writes %TEMP%\r6-e2e\34\replay-join.json (counts only; no player names).
 *
 *   R6_REAL=1 bun run --cwd apps/desktop e2e 34-destruction-map.spec.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { mapByKey } from '@r6/game-data';
import { parseRound } from '@r6/rec-parser';
import type { MapBreakable } from '@r6/shared';
import { corpus, corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
// The '@r6/forge' entry re-exports catalog/, whose known-icons.json import needs an import attribute under
// Playwright's Node loader; these forge modules import no JSON.
import { openForge } from '../../../packages/forge/src/core/forge';
import { buildMapSceneDetailed, forgeSource } from '../../../packages/forge/src/mapscene';
import { readMapPlacements } from '../../../packages/forge/src/world';

const MAPS = ['clubhouse', 'villa', 'outback'] as const;
const TARGETS = ['impact', 'decal', 'blood'] as const;
/** Local match folders for maps the corpus list does not cover (Outback); skipped when absent. */
const EXTRA: Partial<Record<(typeof MAPS)[number], string>> = { outback: 'Match-2026-11-26_20-04-49-3440' };

interface Join {
  match: string;
  worldId: string;
  rounds: number;
  breakables: number;
  /** `<misc kind>:<breakable | map | replay | other | none>` counts. */
  targets: Record<string, number>;
  /** `<misc kind>:<breakable kind>` counts. */
  kinds: Record<string, number>;
  /** Distinct breakables hit by any target event. */
  distinct: number;
  /** Share of impacts with a target that land on a breakable / on any map entity. */
  impactBreakableRate: number;
  impactMapRate: number;
}

const bump = (r: Record<string, number>, k: string) => {
  r[k] = (r[k] ?? 0) + 1;
};

test.describe('34 destruction-map: replay join', () => {
  const env = testEnv();
  test.skip(
    !env.real || !env.hasOodle || !env.hasForgeIndex,
    'set R6_REAL=1 (needs game install + forge index)',
  );

  test('impact / decal / blood targets join MapBreakable.entityUid', async () => {
    test.setTimeout(1_800_000);
    const out = scratchDir('34');
    const cacheDir = path.join(out, 'join');
    const forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
      cacheBytes: 256 << 20,
    });
    const result: Record<string, Join> = {};
    try {
      for (const key of MAPS) {
        const match = corpus().find((m) => m.map === key) ?? {
          folder: EXTRA[key] ?? '',
          worldId: mapByKey(key)?.worldIds[0] ?? '',
        };
        const files = match.folder ? corpusRounds(match.folder) : [];
        if (!files.length || !match.worldId) {
          console.log(`[34] ${key}: no local rounds, skipped`);
          continue;
        }
        const worldId = match.worldId;
        const source = { ...forgeSource(forge), texture: async () => undefined };
        const built = await buildMapSceneDetailed(
          {
            forge,
            cacheDir,
            jobId: `34-join-${key}`,
            kind: 'mapScene',
            key: worldId,
            textureTier: 0,
            progress: () => {},
            log: () => {},
          },
          worldId,
          { source },
        );
        const list: MapBreakable[] = built.manifest.breakables ?? [];
        const byUid = new Map(list.map((b) => [b.entityUid, b]));
        const placed = new Set(
          (await readMapPlacements(forge, worldId)).instances.map((i) => i.entityUid.toString()),
        );
        const j: Join = {
          match: match.folder,
          worldId,
          rounds: 0,
          breakables: list.length,
          targets: {},
          kinds: {},
          distinct: 0,
          impactBreakableRate: 0,
          impactMapRate: 0,
        };
        const hit = new Set<string>();
        for (const file of files) {
          const rd = await parseRound(file);
          j.rounds++;
          const replayIds = new Set<string>();
          for (const tr of [rd.devices, rd.weapons, rd.health, rd.loadouts])
            for (const x of tr) if (x.entityId) replayIds.add(String(x.entityId));
          for (const m of rd.misc)
            if (m.entityId && !(TARGETS as readonly string[]).includes(m.kind))
              replayIds.add(String(m.entityId));
          for (const m of rd.misc) {
            if (!(TARGETS as readonly string[]).includes(m.kind)) continue;
            const id = String(m.entityId ?? '0');
            const b = byUid.get(id);
            const cls =
              id === '0'
                ? 'none'
                : b
                  ? 'breakable'
                  : placed.has(id)
                    ? 'map'
                    : replayIds.has(id)
                      ? 'replay'
                      : 'other';
            bump(j.targets, `${m.kind}:${cls}`);
            if (b) {
              bump(j.kinds, `${m.kind}:${b.kind}`);
              hit.add(id);
            }
          }
        }
        j.distinct = hit.size;
        const n = (c: string) => j.targets[`impact:${c}`] ?? 0;
        const withTarget = n('breakable') + n('map') + n('replay') + n('other');
        j.impactBreakableRate = withTarget ? +(n('breakable') / withTarget).toFixed(4) : 0;
        j.impactMapRate = withTarget ? +((n('breakable') + n('map')) / withTarget).toFixed(4) : 0;
        result[key] = j;
        console.log(`[34] ${key}: ${JSON.stringify(j)}`);
      }
    } finally {
      forge.close();
      fs.writeFileSync(path.join(out, 'replay-join.json'), JSON.stringify(result, null, 2));
    }
    expect(Object.keys(result).length).toBeGreaterThan(0);
    for (const j of Object.values(result)) {
      // bullets land on breakables, and soft walls are among them
      expect(j.targets['impact:breakable'] ?? 0).toBeGreaterThan(0);
      expect(j.kinds['impact:wall'] ?? 0).toBeGreaterThan(0);
    }
  });
});
