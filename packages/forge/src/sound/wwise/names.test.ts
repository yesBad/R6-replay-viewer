import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LANGUAGE_SFX, parseBank } from './bank';
import { PLUGIN } from './hirc';
import { bankNames, loadNames, nameOf, wwiseId } from './names';
import { ensureWwnames, loadCachedNames, WWNAMES_CACHE_FILE, wwnamesPath } from './namesCache';
import { BankBuilder, gunfireParams } from './synth';

describe('Wwise names', () => {
  it('hashes names with FNV-1 of the lower-cased string (sound.md values)', () => {
    expect(wwiseId('BNK_S_W_Assault_AK12')).toBe(0x2a74eeda);
    expect(wwiseId('bnk_s_w_assault_ak12')).toBe(0x2a74eeda);
    expect(wwiseId('BNK_F_G_Jordan_Melee')).toBe(0xd540cbd7);
    expect(wwiseId('sfx')).toBe(LANGUAGE_SFX);
  });

  it('parses wwnames-style text: names, comments, unknown-id placeholders, explicit id lines', () => {
    const text = [
      '### BANK NAMES',
      'BNK_S_W_Assault_AK12',
      '  Play_S_Menu_Nav_Move   ',
      '',
      '# 2745938943',
      'Play_S_Damage_NPC # trailing comment',
      '0x00000010: Explicit_Hex',
      '123456 Explicit_Dec',
      'BNK_S_W_Assault_AK12',
    ].join('\r\n');
    const m = loadNames(text);
    expect(m.get(0x2a74eeda)).toBe('BNK_S_W_Assault_AK12');
    expect(m.get(wwiseId('Play_S_Menu_Nav_Move'))).toBe('Play_S_Menu_Nav_Move');
    expect(m.get(wwiseId('Play_S_Damage_NPC'))).toBe('Play_S_Damage_NPC');
    expect(m.get(0x10)).toBe('Explicit_Hex');
    expect(m.get(123456)).toBe('Explicit_Dec');
    expect(m.has(2745938943)).toBe(false);
    expect(m.size).toBe(5);
  });

  it('adds bank-embedded names: STID and gunfire wav names (FxCustom, media, sounds)', () => {
    const bank = parseBank(
      new BankBuilder(0x2a74eeda)
        .bankName(0xd540cbd7, 'BNK_F_G_Jordan_Melee')
        .sound(10, { source: { pluginId: PLUGIN.UbiGunfire, sourceId: 20 } })
        .fx(20, {
          pluginId: PLUGIN.UbiGunfire,
          params: gunfireParams('S_W_NPC_Shot_X.L.wav'),
          media: [{ index: 0, mediaId: 30 }],
        })
        .build(),
    );
    if (!bank) throw new Error('no bank');
    const n = bankNames([bank]);
    expect(n.get(0xd540cbd7)).toBe('BNK_F_G_Jordan_Melee');
    expect(n.get(20)).toBe('S_W_NPC_Shot_X.L.wav');
    expect(n.get(30)).toBe('S_W_NPC_Shot_X.L.wav');
    expect(n.get(10)).toBe('S_W_NPC_Shot_X.L.wav');
    const merged = loadNames('Play_Something', new Map([[bank.id, bank]]));
    expect(merged.get(30)).toBe('S_W_NPC_Shot_X.L.wav');
    expect(merged.get(wwiseId('Play_Something'))).toBe('Play_Something');
    expect(nameOf(merged, 0xabc)).toBe('0x00000ABC');
  });
});

describe('wwnames cache', () => {
  const tmpCache = () => fs.mkdtempSync(path.join(os.tmpdir(), 'r6-wwnames-'));
  const ok = (text: string) => async () => ({ ok: true, status: 200, text: async () => text });

  it('downloads once to <cacheDir>/sound/wwnames.txt and loads it with bank names', async () => {
    const dir = tmpCache();
    try {
      expect(wwnamesPath(dir)).toBe(path.join(dir, 'sound', 'wwnames.txt'));
      expect(loadCachedNames(dir).size).toBe(0); // absent → hash-only
      let calls = 0;
      const fetch = async () => {
        calls++;
        return ok('BNK_S_W_Assault_AK12\n')();
      };
      expect(await ensureWwnames(dir, { fetch })).toMatchObject({ downloaded: true });
      expect(await ensureWwnames(dir, { fetch })).toMatchObject({ downloaded: false });
      expect(calls).toBe(1);
      expect(fs.readFileSync(path.join(dir, ...WWNAMES_CACHE_FILE.split('/')), 'utf8')).toContain('AK12');
      expect(loadCachedNames(dir).get(0x2a74eeda)).toBe('BNK_S_W_Assault_AK12');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never throws on download failure and keeps an existing list', async () => {
    const dir = tmpCache();
    try {
      const fail = async () => ({ ok: false, status: 503, text: async () => '' });
      expect(await ensureWwnames(dir, { fetch: fail })).toEqual({
        file: undefined,
        downloaded: false,
        error: 'HTTP 503',
      });
      await ensureWwnames(dir, { fetch: ok('Old_Name') });
      const r = await ensureWwnames(dir, {
        force: true,
        fetch: async () => {
          throw new Error('offline');
        },
      });
      expect(r).toMatchObject({ file: wwnamesPath(dir), downloaded: false, error: 'offline' });
      expect(loadCachedNames(dir).get(wwiseId('Old_Name'))).toBe('Old_Name');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
