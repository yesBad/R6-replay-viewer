/**
 * Destruction parity on real data (R6_REAL=1): before / after screenshots of
 *  - a reinforced-wall breach (hard-breach cut in the reinforcement model, from its own hits): from the
 *    defender side (the reinforcement's face) and from the attacker side (on Chalet R03 a static plank
 *    cladding of the map scene stays in front of the soft wall there; see INTEGRATION.md);
 *  - the breach charge's debris (estimated motion) in the air and on the floor;
 *  - a soft-wall hole cluster, plus the count of holed surfaces drawn instanced (they could not show holes);
 *  - a floor hole;
 * and the seek-exactness of the reinforcement state.
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache copy> [R6_SHOTS_OUT=<dir>]
 *   bun run --cwd apps/desktop e2e 84-destruction-parity.spec.ts
 *
 * Reference round: Chalet `Match-2026-11-25_20-06-26-22976-R03` (Thermite's Exothermic Charge on a reinforced
 * wall at 74.6 s). Output: R6_SHOTS_OUT or %TEMP%\r6-e2e\84: NN-*.png, evidence.json, console.txt.
 * Never point R6_SHOTS_CACHE at the shared asset cache.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

type Vec3 = [number, number, number];
const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error(`hook ${name} missing`);
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

async function call<T = unknown>(page: Page, name: string, method: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, method, args }) => {
      const o = window.__r6test?.call(name) as Record<string, (...a: unknown[]) => unknown> | undefined;
      if (!o?.[method]) throw new Error(`${name}.${method} missing`);
      return (await o[method](...args)) as never;
    },
    { name, method, args },
  ) as Promise<T>;
}

interface ReinfSummary {
  entityId: string;
  cuts: number;
  placed: number;
  shown: number;
  broken: boolean;
  model: boolean;
  heat: number;
  tools: string[];
  breakAt?: number;
  first?: { t: number; pos: Vec3; normal?: Vec3; tool: string };
}

interface Summary {
  t: number;
  loaded: boolean;
  events: Record<string, number>;
  counts: Record<string, number>;
  list: {
    subject: number;
    uid?: string;
    kind: string;
    procedural: boolean;
    state: string;
    holes: number;
    center: Vec3;
  }[];
  reinforcements: ReinfSummary[];
  chargeDebris: { detonations: number; pieces: number; flying: number; landed: number } | null;
}

interface Hole {
  t: number;
  target?: string;
  entityId?: string;
  pos: Vec3;
  normal?: Vec3;
  cause?: string;
  radius?: number;
}

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

test('real-data destruction parity', async () => {
  test.setTimeout(2_400_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '84');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'console.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'console.txt'), '');
  const evidence: Record<string, unknown> = { round: path.basename(ROUND), shots: [] as unknown[] };
  const save = () => fs.writeFileSync(path.join(out, 'evidence.json'), JSON.stringify(evidence, null, 2));

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-shots-84-'));
  const settings: Record<string, unknown> = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: {
      textureTier: Number(process.env.R6_SHOTS_TIER ?? 2),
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
  page.on('console', (m) => log(`[${m.type()}] ${m.text()}`));
  await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});

  try {
    const t0 = Date.now();
    let ready = false;
    for (let i = 0; i < 400 && !ready; i++) {
      ready = await page
        .evaluate(
          () =>
            !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
            (window.__r6test?.isReady('playback') ?? false) &&
            (window.__r6test?.isReady('map') ?? false),
        )
        .catch(() => false);
      if (!ready) await page.waitForTimeout(1500);
    }
    log(`map ready: ${ready} after ${Date.now() - t0} ms`);
    expect(ready).toBe(true);

    const summary = () => hook<Summary>(page, 'destruction');
    const seek = async (t: number, ms = 1500) => {
      await call(page, 'playbackControl', 'seek', t);
      await page.waitForTimeout(ms);
      return summary();
    };
    const round = await call<{ duration: number } | null>(page, 'playbackControl', 'round');
    const duration = round?.duration ?? 200;
    // models load with the devices layer: run to the end once so every reinforcement is drawn and patched
    let end = await seek(duration - 1, 4000);
    for (let i = 0; i < 30 && end.reinforcements.some((r) => r.cuts && !r.model); i++) {
      await page.waitForTimeout(2000);
      end = await seek(duration - 1, 500);
    }
    evidence.end = {
      events: end.events,
      counts: end.counts,
      reinforcements: end.reinforcements,
      chargeDebris: end.chargeDebris,
    };
    save();
    expect(end.loaded).toBe(true);

    // round events (holes) for camera targets
    const holes = await page.evaluate(() => {
      const r = (
        window.__r6test?.call('playbackControl') as { round: () => { events: unknown[] } } | undefined
      )?.round() ?? { events: [] };
      return (r.events as Record<string, unknown>[])
        .filter((e) => e.kind === 'destruction' && e.action === 'hole' && e.pos)
        .map((e) => ({
          t: e.t,
          target: e.target,
          entityId: e.entityId,
          pos: e.pos,
          normal: e.normal,
          cause: e.cause,
          radius: e.radius,
        }));
    });
    const hs = holes as Hole[];

    await call(page, 'playbackControl', 'setCameraMode', 'free');
    await page.waitForTimeout(500);
    /** Camera at `dist` from `centre` along `dir`, pulled in before any surface in between. */
    const aim = async (centre: Vec3, dir: Vec3, dist: number, fovDeg = 70) => {
      const d = norm(dir);
      const from = add(centre, d, 0.25);
      const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', from, d, dist);
      const len = hit ? Math.max(0.6, hit.distance - 0.1) + 0.25 : dist;
      const eye = add(centre, d, len);
      await hook(page, 'engine.setCamera', { eye, target: centre, fovDeg });
      return eye;
    };
    let n = 0;
    const shot = async (name: string, t: number, extra: Record<string, unknown> = {}) => {
      const s = await seek(t);
      const file = `${String(++n).padStart(2, '0')}-${name}.png`;
      await page.screenshot({ path: path.join(out, file) });
      (evidence.shots as unknown[]).push({
        file,
        t,
        ...extra,
        reinforcements: s.reinforcements,
        chargeDebris: s.chargeDebris,
      });
      save();
      return s;
    };

    // ── 1. reinforced-wall breach ──
    const breach =
      end.reinforcements.find((r) => r.first && r.first.tool === 'thermite' && r.shown > 0) ??
      end.reinforcements.find((r) => r.first && r.shown > 0);
    evidence.breach = breach ?? null;
    save();
    expect(breach, 'a hard-breach cut placed on a reinforcement').toBeTruthy();
    if (breach?.first) {
      const f = breach.first;
      const nrm: Vec3 = f.normal ? norm(f.normal) : [1, 0, 0];
      // attacker side (the charge's side), a little from above
      const view = add(nrm, [0, 0, 0.25]);
      await aim(f.pos, view, 2.6);
      const before = await shot('reinforced-breach-before', f.t - 1.0, { side: 'attacker' });
      const glow = await shot('reinforced-breach-after-hot', f.t + 0.6, { side: 'attacker' });
      const cool = await shot('reinforced-breach-after', f.t + 12, { side: 'attacker' });
      const r0 = before.reinforcements.find((r) => r.entityId === breach.entityId);
      const r1 = glow.reinforcements.find((r) => r.entityId === breach.entityId);
      const r2 = cool.reinforcements.find((r) => r.entityId === breach.entityId);
      expect(r0?.shown ?? 0).toBe(0);
      expect(r1?.shown ?? 0).toBeGreaterThan(0);
      expect(r1?.heat ?? 0).toBeGreaterThan(0.5);
      expect(r2?.heat ?? 1).toBe(0);
      // defender side: the reinforcement's face (the charge sits ~0.5 m out on the attacker side)
      const face = add(f.pos, nrm, -0.5);
      await aim(face, add([-nrm[0], -nrm[1], -nrm[2]], [0, 0, 0.2]), 2.6);
      await shot('reinforced-breach-defender-before', f.t - 1.0, { side: 'defender' });
      await shot('reinforced-breach-defender-after-hot', f.t + 0.8, { side: 'defender' });
      await shot('reinforced-breach-defender-after', f.t + 12, { side: 'defender' });
      // seek-exact both ways
      const back = await seek(f.t - 5);
      expect(back.reinforcements.find((r) => r.entityId === breach.entityId)?.shown ?? 0).toBe(0);
      const again = await seek(f.t + 12);
      expect(again.reinforcements.find((r) => r.entityId === breach.entityId)?.shown).toBe(r2?.shown);

      // ── 2. charge debris (estimated motion) ──
      if (end.chargeDebris?.pieces) {
        await aim(f.pos, add(nrm, [0.3, 0.3, 0.6]), 3.2);
        await shot('charge-debris-before', f.t - 0.3);
        const mid = await shot('charge-debris-flying', f.t + 0.3);
        const landed = await shot('charge-debris-landed', f.t + 2.5);
        expect(mid.chargeDebris?.flying ?? 0).toBeGreaterThan(0);
        expect(landed.chargeDebris?.landed ?? 0).toBeGreaterThan(0);
      }
    }

    // ── 3. soft-wall hole cluster ──
    const wallObjs = new Set(
      end.list.filter((s) => s.kind === 'wall' && s.procedural && s.holes > 0).map((s) => s.uid),
    );
    const byTarget = new Map<string, Hole[]>();
    for (const h of hs) {
      if (!h.target || !wallObjs.has(h.target) || !h.normal || Math.abs(h.normal[2]) > 0.3) continue;
      if (h.cause === 'breach' || h.cause === 'explosion') continue; // small holes, not blown-away walls
      const l = byTarget.get(h.target) ?? [];
      l.push(h);
      byTarget.set(h.target, l);
    }
    // the densest 8 s burst of small holes on one wall (a firefight), so before / after shows just those
    const burst = (l: Hole[]) => {
      const s = [...l].sort((a, b) => a.t - b.t);
      let best: Hole[] = [];
      for (let i = 0; i < s.length; i++) {
        const w = s.filter((h) => h.t >= s[i].t && h.t <= s[i].t + 8);
        if (w.length > best.length) best = w;
      }
      return best;
    };
    const wall = [...byTarget.entries()]
      .map(([k, l]) => [k, burst(l)] as const)
      .sort((a, b) => b[1].length - a[1].length)[0];
    evidence.wall = wall ? { target: wall[0], holes: wall[1].length } : null;
    if (wall) {
      const list = wall[1];
      const c: Vec3 = [0, 1, 2].map((a) => list.reduce((s, h) => s + h.pos[a], 0) / list.length) as Vec3;
      await aim(c, list[0].normal as Vec3, 1.8);
      await shot('soft-wall-holes-before', Math.min(...list.map((h) => h.t)) - 0.5, { target: wall[0] });
      await shot('soft-wall-holes-after', Math.max(...list.map((h) => h.t)) + 0.5, { target: wall[0] });
    }

    // ── 4. floor hole ──
    const floors = new Set(end.list.filter((s) => s.kind === 'floor' && s.holes > 0).map((s) => s.uid));
    const fh = hs
      .filter((h) => h.target && floors.has(h.target))
      .sort((a, b) => (b.radius ?? 0) - (a.radius ?? 0))[0];
    evidence.floor = fh ?? null;
    if (fh) {
      await aim(fh.pos, [0.35, 0.25, 1], 2.4);
      await shot('floor-hole-before', fh.t - 0.5, { target: fh.target, cause: fh.cause, radius: fh.radius });
      await shot('floor-hole-after', fh.t + 1.5, { target: fh.target, cause: fh.cause, radius: fh.radius });
      // and from the room below, through the hole
      await aim(fh.pos, [0.25, 0.2, -1], 2.4);
      await shot('floor-hole-below-after', fh.t + 1.5, { target: fh.target });
    }
    expect(fh, 'a floor hole in the round').toBeTruthy();

    // ── stats: instanced holed surfaces (the old gap), events handled by the reinforcement layer ──
    evidence.instancedHoled = end.events.instancedHoled;
    evidence.elsewhere = end.events.elsewhere;
    evidence.unresolved = end.events.unresolved;
    save();
    expect(end.events.instancedHoled).toBe(0);
    await hook(page, 'engine.setCamera', null);
    log(`shots in ${out}`);
  } finally {
    save();
    await app.close();
  }
});
