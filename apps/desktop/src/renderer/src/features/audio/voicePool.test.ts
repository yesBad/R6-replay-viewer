import { describe, expect, it } from 'vitest';
import { groupFor, type PoolVoice, type VoiceCaps, VoicePool } from './voicePool';

let seq = 0;
const voice = (o: Partial<PoolVoice> & { priority: number }): PoolVoice => ({
  bus: 'weapons',
  group: 'gunshot',
  seq: ++seq,
  ...o,
});

const caps = (o: Partial<VoiceCaps>): VoiceCaps => ({ global: 64, bus: {}, group: {}, perSource: {}, ...o });

describe('VoicePool', () => {
  it('admits freely under the caps', () => {
    const pool = new VoicePool(caps({ global: 2 }));
    const r = pool.admit({ bus: 'weapons', group: 'gunshot', priority: 10 });
    expect(r).toEqual({ ok: true, steal: [] });
  });

  it('steals the lowest priority (oldest on ties) when full and rejects weaker candidates', () => {
    const pool = new VoicePool(caps({ global: 3 }));
    const a = voice({ priority: 50 });
    const b = voice({ priority: 10 });
    const c = voice({ priority: 10 });
    for (const v of [a, b, c]) pool.add(v);
    const r = pool.admit({ bus: 'weapons', group: 'gunshot', priority: 30 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.steal).toEqual([b]); // b is older than c
    const weak = pool.admit({ bus: 'weapons', group: 'gunshot', priority: 5 });
    expect(weak.ok).toBe(false);
    if (!weak.ok) {
      expect(weak.cap).toBe('global');
      expect(weak.blocker).toBe(b);
    }
  });

  it('newest wins priority ties', () => {
    const pool = new VoicePool(caps({ global: 1 }));
    const old = voice({ priority: 40 });
    pool.add(old);
    const r = pool.admit({ bus: 'weapons', group: 'gunshot', priority: 40 });
    expect(r.ok && r.steal).toEqual([old]);
  });

  it('applies per-source, group and bus caps narrowest first', () => {
    const pool = new VoicePool(
      caps({ global: 10, bus: { foley: 3 }, group: { gunshot: 4 }, perSource: { gunshot: 2 } }),
    );
    const s1 = voice({ priority: 70, source: '1' });
    const s2 = voice({ priority: 60, source: '1' });
    const o1 = voice({ priority: 20, source: '2' });
    for (const v of [s1, s2, o1]) pool.add(v);
    // shooter 1 is at its per-source cap: its own weakest shot is stolen, not shooter 2's
    const r = pool.admit({ bus: 'weapons', group: 'gunshot', source: '1', priority: 65 });
    expect(r.ok && r.steal).toEqual([s2]);
    // (admit is pure: s2 is still in the pool) — fill the gunshot group to its cap of 4
    pool.add(voice({ priority: 75, source: '3' }));
    const g = pool.admit({ bus: 'weapons', group: 'gunshot', source: '4', priority: 30 });
    expect(g.ok && g.steal).toEqual([o1]); // group cap 4 reached → weakest gunshot overall
    // bus cap
    const f = new VoicePool(caps({ bus: { foley: 1 } }));
    f.add(voice({ bus: 'foley', group: 'footstep', priority: 30 }));
    expect(f.admit({ bus: 'foley', group: 'footstep', priority: 10 }).ok).toBe(false);
    expect(f.admit({ bus: 'weapons', group: 'gunshot', priority: 10 }).ok).toBe(true);
  });

  it('a steal frees room in every cap at once', () => {
    const pool = new VoicePool(caps({ global: 2, group: { gunshot: 2 } }));
    const a = voice({ priority: 1 });
    const b = voice({ priority: 2 });
    pool.add(a);
    pool.add(b);
    const r = pool.admit({ bus: 'weapons', group: 'gunshot', priority: 3 });
    expect(r.ok && r.steal).toEqual([a]); // not [a, b]
  });

  it('zero caps reject and peak / counts are tracked', () => {
    const pool = new VoicePool(caps({ group: { loop: 0 } }));
    expect(pool.admit({ bus: 'gadgets', group: 'loop', priority: 99 }).ok).toBe(false);
    pool.add(voice({ priority: 1, bus: 'ui', group: 'ui' }));
    pool.add(voice({ priority: 1 }));
    expect(pool.peak).toBe(2);
    expect(pool.countBy((v) => v.bus)).toEqual({ ui: 1, weapons: 1 });
  });

  it('groups cue kinds', () => {
    expect(groupFor('shot', 'weapons')).toBe('gunshot');
    expect(groupFor('impact', 'weapons')).toBe('impact');
    expect(groupFor('melee', 'foley')).toBe('destruction');
    expect(groupFor('destruction', 'gadgets')).toBe('destruction');
    expect(groupFor('burstEnd', 'weapons')).toBe('gunshot');
    expect(groupFor('footstep', 'foley')).toBe('footstep');
    expect(groupFor('explosion', 'gadgets')).toBe('explosion');
    expect(groupFor('loopStart', 'gadgets')).toBe('loop');
    expect(groupFor('kill', 'ui')).toBe('ui');
    expect(groupFor('dbno', 'voice')).toBe('voice');
    expect(groupFor('gadget', 'gadgets')).toBe('other');
  });
});
