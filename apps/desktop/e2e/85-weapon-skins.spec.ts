/**
 * Unit 85 (weapon skins), real data only (R6_REAL=1): opens a real round with its asset cache, waits for the
 * replay weapons (asset job `attachments`, `<uid>-<skin>` keys), picks the weapons whose equipped skin reached
 * the most parts (the weapon body first), and for each one finds a moment where its owner holds it, then
 * screenshots first person (hip) and a third-person close-up with the equipped skins ON and OFF
 * (`optics.skins` A/B: off = every part in its default skin, the unit 55 look). Logs the per-weapon skin
 * stats (parts skinned, why others kept the default, dressing meshes) and the pixel change per pair.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<cache dir> [R6_SKIN_WEAPONS=4]
 *   [R6_SHOTS_OUT=%TEMP%\r6-e2e\85\shots] bun run --cwd apps/desktop e2e 85-weapon-skins.spec.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

type Q = [number, number, number, number];
type V = [number, number, number];
function qrot(q: Q, v: V): V {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
}

interface WeaponStat {
  player: number;
  slot: number;
  sight?: string;
  skin?: string;
  skinned?: string[];
  skinMissing?: Record<string, string>;
  dressing?: number;
  draws: number;
  triangles: number;
}

/** Pixels whose RGB differ by more than 30 (sum) between two same-size screenshots. */
function pixelDiff(a: string, b: string): number {
  const [pa, pb] = [a, b].map((f) => PNG.sync.read(fs.readFileSync(f)));
  if (pa.width !== pb.width || pa.height !== pb.height) return -1;
  let n = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    const d =
      Math.abs(pa.data[i] - pb.data[i]) +
      Math.abs(pa.data[i + 1] - pb.data[i + 1]) +
      Math.abs(pa.data[i + 2] - pb.data[i + 2]);
    if (d > 30) n++;
  }
  return n;
}

async function waitOptics(page: Page) {
  await page.waitForFunction(
    () => (window.__r6test?.call('optics') as { state?: string } | undefined)?.state === 'ready',
    undefined,
    { timeout: 900_000, polling: 500 },
  );
}

async function setSkins(page: Page, on: boolean) {
  await page.evaluate((v) => {
    (window.__r6test?.hooks['optics.skins'] as ((on: boolean) => unknown) | undefined)?.(v);
  }, on);
  await waitOptics(page);
  // the rebuilt weapons' programs and textures load over the next frames (software GL: seconds)
  await page.waitForTimeout(15_000);
}

test('weapon skins: equipped skins on the replay weapons, first and third person (real data)', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '85', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-skins-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  page.on('console', (m) => {
    if (m.type() === 'warning' || m.type() === 'error') log(`[${m.type()}] ${m.text()}`);
  });
  try {
    await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
    const t0 = Date.now();
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('characters') ?? false),
      undefined,
      { timeout: 1_200_000, polling: 1000 },
    );
    log(`map + characters ready after ${Date.now() - t0} ms`);
    await waitOptics(page);
    const stats = (await page.evaluate(() => window.__r6test?.call('optics'))) as {
      composed: number;
      loadouts: number;
      weapons: WeaponStat[];
    };
    log(`optics ready after ${Date.now() - t0} ms`);
    fs.writeFileSync(path.join(out, 'optics.json'), JSON.stringify(stats, null, 1));
    expect(stats.composed).toBeGreaterThan(0);

    // roster, weapon names and each player's held-slot spans (weapon switch events)
    const info = (await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          duration?: number;
          header: { duration?: number };
          players: { operator: { name?: string } }[];
          weapons: { ownerPlayerIndex?: number; slot?: number; name?: string }[];
          events: { kind: string; t: number; player?: number; slot?: number }[];
        } | null;
      };
      const r = c.round();
      return {
        duration: r?.duration ?? r?.header.duration ?? 180,
        roster: (r?.players ?? []).map((p, i) => p.operator.name ?? `p${i}`),
        names: (r?.weapons ?? []).map((w) => [`${w.ownerPlayerIndex}:${w.slot}`, w.name ?? '?'] as const),
        switches: (r?.events ?? [])
          .filter((e) => e.kind === 'weaponSwitch' && e.player !== undefined && e.slot !== undefined)
          .map((e) => ({ p: e.player as number, t: e.t, slot: e.slot as number }))
          .sort((a, b) => a.t - b.t),
      };
    })) as {
      duration: number;
      roster: string[];
      names: [string, string][];
      switches: { p: number; t: number; slot: number }[];
    };
    const names = new Map(info.names);
    for (const w of stats.weapons)
      log(
        `weapon p${w.player} ${info.roster[w.player] ?? ''} slot ${w.slot} ${names.get(`${w.player}:${w.slot}`) ?? '?'}: skin ${w.skin ?? '-'} skinned [${(w.skinned ?? []).join(',')}] default ${JSON.stringify(w.skinMissing ?? {})} dressing ${w.dressing ?? 0} draws ${w.draws} tris ${w.triangles}`,
      );
    const skinnedWeapons = stats.weapons.filter((w) => (w.skinned ?? []).length > 0);
    log(
      `${skinnedWeapons.length} / ${stats.weapons.length} weapons with an equipped skin applied; body skins ${stats.weapons.filter((w) => w.skinned?.includes('weapon')).length}, dressing ${stats.weapons.filter((w) => (w.dressing ?? 0) > 0).length}`,
    );
    expect(skinnedWeapons.length).toBeGreaterThan(0);

    // spans where a player holds a slot, alive, on foot and not on a device
    const spans = (p: number, slot: number) => {
      const sw = info.switches.filter((s) => s.p === p);
      const out: [number, number][] = [];
      for (let i = 0; i < sw.length; i++) {
        if (sw[i].slot !== slot) continue;
        const end = i + 1 < sw.length ? sw[i + 1].t : info.duration;
        if (end - sw[i].t > 2.5) out.push([sw[i].t + 1, end - 0.5]);
      }
      return out;
    };
    const moment = async (p: number, slot: number) =>
      page.evaluate(
        ([pp, ranges]) => {
          const c = window.__r6test?.call('playbackControl') as {
            sceneAt: (t: number) => {
              players: { alive: boolean; present: boolean; viewing?: string; zoom: number; speed: number }[];
            } | null;
          };
          for (const [a, b] of ranges as [number, number][])
            for (let t = Math.max(a, 6); t < b; t += 0.5) {
              const s = c.sceneAt(t)?.players[pp as number];
              const n = c.sceneAt(t + 1)?.players[pp as number];
              if (s?.alive && s.present && !s.viewing && s.zoom >= 0.99 && s.speed < 1 && n?.alive) return t;
            }
          return null;
        },
        [p, spans(p, slot)] as const,
      );

    // weapons to show: body skin first, then the most skinned parts, one per player
    const want = Number(process.env.R6_SKIN_WEAPONS ?? 4);
    const ranked = [...skinnedWeapons].sort(
      (a, b) =>
        Number(b.skinned?.includes('weapon')) - Number(a.skinned?.includes('weapon')) ||
        (b.dressing ?? 0) - (a.dressing ?? 0) ||
        (b.skinned?.length ?? 0) - (a.skinned?.length ?? 0),
    );
    const picks: { w: WeaponStat; t: number; tag: string }[] = [];
    const usedPlayers = new Set<number>();
    for (const w of ranked) {
      if (picks.length >= want || usedPlayers.has(w.player)) continue;
      const t = await moment(w.player, w.slot);
      if (t === null) continue;
      usedPlayers.add(w.player);
      const tag =
        `p${w.player}-${info.roster[w.player] ?? ''}-s${w.slot}-${names.get(`${w.player}:${w.slot}`) ?? ''}`.replace(
          /[^\w.-]/g,
          '_',
        );
      picks.push({ w, t, tag });
      log(`pick ${tag} at ${t}: skinned [${(w.skinned ?? []).join(',')}]`);
    }
    expect(picks.length).toBeGreaterThanOrEqual(3);

    const shoot = async (on: boolean) => {
      const files: Record<string, string> = {};
      for (const { w, t, tag } of picks) {
        // first person, hip
        await page.evaluate(
          ([tt, pp]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.pause();
            c.seek(tt as number);
            c.follow(pp as number);
            c.setCameraMode('fpv' as never);
          },
          [t, w.player] as const,
        );
        await page.waitForTimeout(3000);
        const fp = path.join(out, `${tag}-fp-${on ? 'skin' : 'default'}.png`);
        await page.screenshot({ path: fp, timeout: 180_000 });
        files[`${tag}-fp`] = fp;
        // third person: a close camera on the weapon's right side
        const pose = await page.evaluate(
          ([tt, pp]) => {
            const c = window.__r6test?.call('playbackControl') as {
              sceneAt: (t: number) => { players: { pos: number[]; viewQ: number[] }[] } | null;
            };
            const s = c.sceneAt(tt as number)?.players[pp as number];
            return s ? { pos: s.pos, q: s.viewQ } : null;
          },
          [t, w.player] as const,
        );
        if (!pose) continue;
        const f = qrot(pose.q as Q, [0, 1, 0]);
        const fl = Math.hypot(f[0], f[1]) || 1;
        const fw: V = [f[0] / fl, f[1] / fl, 0];
        const rt: V = [fw[1], -fw[0], 0];
        const at = (k: number, r: number, up: number): V => [
          pose.pos[0] + fw[0] * k + rt[0] * r,
          pose.pos[1] + fw[1] * k + rt[1] * r,
          pose.pos[2] + up,
        ];
        await page.evaluate(
          async ([tt, e, tg]) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
            c.pause();
            c.seek(tt as number);
            c.setCameraMode('free' as never);
            const set = window.__r6test?.hooks['engine.setCamera'] as (p: unknown) => unknown;
            await set({ eye: e, target: tg, fovDeg: 30 });
          },
          [t, at(0.4, 0.75, 1.5), at(0.3, 0.05, 1.35)] as const,
        );
        await page.waitForTimeout(3000);
        const tp = path.join(out, `${tag}-3p-${on ? 'skin' : 'default'}.png`);
        await page.screenshot({ path: tp, timeout: 180_000 });
        files[`${tag}-3p`] = tp;
        await page.evaluate(() => {
          const set = window.__r6test?.hooks['engine.setCamera'] as ((p: unknown) => unknown) | undefined;
          return set?.(null);
        });
      }
      return files;
    };
    const withSkins = await shoot(true);
    await setSkins(page, false);
    const without = await shoot(false);
    await setSkins(page, true);
    let changed = 0;
    for (const k of Object.keys(withSkins)) {
      if (!without[k]) continue;
      const n = pixelDiff(withSkins[k], without[k]);
      if (n > 500) changed++;
      log(`pixels ${path.basename(withSkins[k])} vs default: ${n}`);
    }
    // the skins must change the picture of most shots (a weapon off screen in one view is allowed)
    expect(changed).toBeGreaterThanOrEqual(3);
    log(`done after ${Date.now() - t0} ms`);
  } finally {
    await app.close();
  }
});
