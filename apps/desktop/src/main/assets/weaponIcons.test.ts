import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodePng, encodePng } from '@r6/forge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { JobEnv } from './executors';
import {
  mockWeaponIcon,
  pngSize,
  WEAPON_ICONS_DIR,
  type WeaponIconDeps,
  WeaponIconService,
} from './weaponIcons';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-150-main-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const env = (): JobEnv => ({ gameDir: 'g', indexPath: 'i', cacheDir: dir, textureTier: 2 });

function service(over: Partial<WeaponIconDeps> = {}) {
  const calls: string[][] = [];
  let t = 1000;
  const d: WeaponIconDeps = {
    mock: false,
    cacheDir: () => dir,
    canExtract: async () => ({ ok: true, env: env() }),
    indexFresh: async () => true,
    // the fake worker knows uids 11 and 12
    extract: async (e, uids) => {
      calls.push(uids);
      const out: Record<string, { w: number; h: number } | null> = {};
      for (const u of uids) {
        if (u !== '11' && u !== '12') {
          out[u] = null;
          continue;
        }
        fs.mkdirSync(path.join(e.cacheDir, WEAPON_ICONS_DIR), { recursive: true });
        fs.writeFileSync(
          path.join(e.cacheDir, WEAPON_ICONS_DIR, `${u}.png`),
          encodePng(new Uint8Array(8 * 4 * 4), 8, 4),
        );
        out[u] = { w: 8, h: 4 };
      }
      return out;
    },
    log: () => undefined,
    now: () => t,
    ...over,
  };
  return { s: new WeaponIconService(d), calls, advance: (ms: number) => (t += ms) };
}

describe('weapon icons (unit 150)', () => {
  it('decodes the missing icons once, serves them from disk afterwards and refuses malformed uids', async () => {
    const { s, calls } = service();
    const a = await s.ensure(['11', '12', '13', 'abc', '0', '11']);
    expect(a['11']).toEqual({ url: 'r6asset://cache/ui/weapons/11.png', w: 8, h: 4 });
    expect(a['12']?.w).toBe(8);
    expect(a['13']).toBeNull();
    expect(a.abc).toBeNull();
    expect(a['0']).toBeNull();
    expect(calls).toEqual([['11', '12', '13']]);
    // on disk now: no worker call; 13 failed and is in its cooldown
    const b = await s.ensure(['11', '13']);
    expect(b['11']?.h).toBe(4);
    expect(b['13']).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('retries a failed uid after the cooldown, and fails without an install or a fresh index', async () => {
    const { s, calls, advance } = service({ cooldownMs: 5000 });
    await s.ensure(['13']);
    advance(4000);
    await s.ensure(['13']);
    expect(calls).toHaveLength(1);
    advance(2000);
    await s.ensure(['13']);
    expect(calls).toHaveLength(2);

    const noInstall = service({ canExtract: async () => ({ ok: false, reason: 'no install' }) });
    expect(await noInstall.s.ensure(['11'])).toEqual({ '11': null });
    expect(noInstall.calls).toHaveLength(0);
    const stale = service({ indexFresh: async () => false });
    expect(await stale.s.ensure(['11'])).toEqual({ '11': null });
    expect(stale.calls).toHaveLength(0);
    const crash = service({
      extract: async () => {
        throw new Error('worker exited');
      },
    });
    expect(await crash.s.ensure(['11'])).toEqual({ '11': null });
  });

  it('serves a build other than the live install from its own folder URL', async () => {
    const { s } = service({ buildKey: '9429324' });
    expect((await s.ensure(['12']))['12']?.url).toBe('r6asset://cache/builds/9429324/ui/weapons/12.png');
  });

  it('writes original placeholder silhouettes under R6_MOCK', async () => {
    const { s, calls } = service({ mock: true });
    const r = await s.ensure(['77', '78']);
    expect(r['77']).toMatchObject({ w: 136, h: 48 });
    expect(calls).toHaveLength(0);
    const png = decodePng(new Uint8Array(fs.readFileSync(path.join(dir, WEAPON_ICONS_DIR, '77.png'))));
    let opaque = 0;
    for (let i = 3; i < png.rgba.length; i += 4) if (png.rgba[i]) opaque++;
    expect(opaque).toBeGreaterThan(500);
    expect(mockWeaponIcon('77').png).toEqual(mockWeaponIcon('77').png);
    expect(pngSize(path.join(dir, 'nope.png'))).toBeUndefined();
  });
});
