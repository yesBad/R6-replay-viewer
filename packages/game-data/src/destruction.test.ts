import { describe, expect, it } from 'vitest';
import { causeOfCategory, damageByUid, damageTypes, MELEE_CATEGORY } from './destruction';

describe('damage resources', () => {
  it('looks up by decimal string, bigint or number', () => {
    const uid = 0x9eabf0048n;
    const d = damageByUid(uid.toString());
    expect(d).toMatchObject({ category: MELEE_CATEGORY, radius: 0.433, cause: 'melee' });
    expect(damageByUid(uid)).toBe(d);
    expect(damageByUid(Number(uid))).toBe(d);
    expect(damageByUid('1')).toBeUndefined();
  });

  it('maps every listed category to a cause and unknown categories to unknown', () => {
    for (const t of damageTypes()) expect(t.cause).toBe(causeOfCategory(t.category));
    expect(causeOfCategory(0)).toBe('bullet');
    expect(causeOfCategory(2)).toBe('shotgun');
    expect(causeOfCategory(999)).toBe('unknown');
    expect(causeOfCategory(undefined)).toBe('unknown');
    expect(new Set(damageTypes().map((t) => t.uid)).size).toBe(damageTypes().length);
  });
});
