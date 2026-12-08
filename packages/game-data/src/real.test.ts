/** Real-data checks (R6_REAL=1): every operator and map in the local MatchReplay folder resolves. */
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import {
  floorsFor,
  gameModeName,
  mapByWorldId,
  matchTypeName,
  OPERATORS,
  operatorByUid,
  resolveOperator,
} from './index';
import { listRecs, scanHeader } from './learn/scan';

const env = testEnv();

describe.skipIf(!env.real)('real replays (header KV)', () => {
  it('resolves every operator and map of every local round', async () => {
    const files = listRecs(env.replayDir);
    expect(files.length).toBeGreaterThan(0);
    const matches = new Set<string>();
    const ops = new Set<string>();
    const maps = new Set<string>();
    for (const f of files) {
      const r = await scanHeader(f);
      matches.add(r.matchId);
      const map = mapByWorldId(r.worldId);
      expect(map, `worldid ${r.worldId} in ${r.matchId}`).toBeDefined();
      maps.add(map?.key ?? '');
      expect(floorsFor(map?.key).length).toBeGreaterThan(1);
      expect(gameModeName(r.gameModeId)).not.toBe('Unknown mode');
      expect(matchTypeName(Number(r.matchType))).not.toBe('Match');
      const teamSide: Record<number, Set<string>> = { 0: new Set(), 1: new Set() };
      for (const p of r.players) {
        const ref = resolveOperator({
          name: p.role,
          heroName: p.heroName,
          roleImageUid: p.roleImage,
          rolePortraitUid: p.rolePortrait,
        });
        const info = OPERATORS.find((o) => o.key === ref.key);
        expect(info, `rolename ${p.role}`).toBeDefined();
        expect(info?.learned, `rolename ${p.role} only learned at runtime`).toBeFalsy();
        expect(ref.side, p.role).toBeDefined();
        // each header uid alone leads to the same operator
        for (const uid of [p.heroName, p.roleImage, p.rolePortrait])
          expect(operatorByUid(uid)?.key).toBe(ref.key);
        teamSide[p.team].add(ref.side ?? '');
        ops.add(ref.key ?? '');
      }
      // a team is all attackers or all defenders, and the two teams differ
      expect(teamSide[0].size, r.file).toBeLessThanOrEqual(1);
      expect(teamSide[1].size, r.file).toBeLessThanOrEqual(1);
      if (teamSide[0].size && teamSide[1].size) expect([...teamSide[0]][0]).not.toBe([...teamSide[1]][0]);
    }
    expect(matches.size).toBeGreaterThanOrEqual(30); // the corpus grows (35 with MatchReplay/)
    console.log(
      `${files.length} rounds, ${matches.size} matches, ${ops.size} operators, ${maps.size} maps resolved`,
    );
  });
});
