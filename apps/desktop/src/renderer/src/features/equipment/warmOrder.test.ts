import { describe, expect, it } from 'vitest';
import { enqueueRanked, WARM_RANK, type WarmRank } from './warmOrder';

describe('equipment warm-up order (unit 145)', () => {
  it('compiles what is drawn first first, keeping the planning order within a rank', () => {
    const q: { key: string; rank: WarmRank }[] = [];
    const add = (key: string, rank: WarmRank) => enqueueRanked(q, { key, rank });
    // the planning order of characters/equipment.ts: templates, barricades, reinforcements, weapons, held items
    add('accent', WARM_RANK.first);
    add('tpl:1', WARM_RANK.first);
    add('holes:2', WARM_RANK.soon);
    add('planks:2', WARM_RANK.late);
    add('rholes:3', WARM_RANK.late);
    add('tp:gun', WARM_RANK.first);
    add('fp:gun', WARM_RANK.first);
    add('tp:item', WARM_RANK.soon);
    // a weapon that loaded later still goes before what is drawn later
    add('tp:gun2', WARM_RANK.first);
    expect(q.map((j) => j.key)).toEqual([
      'accent',
      'tpl:1',
      'tp:gun',
      'fp:gun',
      'tp:gun2',
      'holes:2',
      'tp:item',
      'planks:2',
      'rholes:3',
    ]);
  });
});
