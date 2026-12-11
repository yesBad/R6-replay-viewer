/**
 * Unit 128 (device cameras) on a real round (R6_REAL=1): the views through map security cameras, Black Eyes,
 * placed gadget cameras and drones, under the unit 128 device model and the unit 25 one
 * (`engine.experiment({ deviceViews: false })`), as numbers:
 *
 *   origin   eye → device distance (m); the lens offset of each device kind
 *   upright  the view's up vector z (a level, upright picture is > 0.9)
 *   clear    forward ray from the eye: distance to the first map hit (`engine.raycast`); < 0.5 m = blocked
 *            (`clearPast`: the same ray from 0.2 m out; a security camera's ray first hits its own glass dome)
 *   pick     what the centre pixel shows (`engine.pick`): the device's own model / the map's camera prop
 *            right at the eye means the view is blocked by the device itself
 *   fov      the view's vertical FOV
 *
 * Unit 152 adds a third run per case, the unit 128 model without the unit 152 switches (`droneLookYaw`,
 * `deviceLens`, `deviceHeads` off), against all on: the drone view's heading change (the look yaw), the eye
 * moving onto the model's lens bone (Evil Eye 0.21 m out) and the turn of a turret head in the world (`head`, deg,
 * from the `devices` hook).
 *
 *   R6_REAL=1 R6_128_ROUND=<.rec> R6_128_CACHE=<copy of an asset cache> bun run --cwd apps/desktop e2e 128-device-cameras.spec.ts
 *
 * R6_128_PER_KIND (default 6) cases per device kind; R6_128_SHOTS=1 screenshots (real names may be on screen:
 * %TEMP%\r6-e2e\128 only, never commit). Output: %TEMP%\r6-e2e\128\<round>.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { scratchDir } from '@r6/shared/node';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_128_ROUND ?? '';
const OUT = scratchDir('128');
const PER_KIND = Number(process.env.R6_128_PER_KIND ?? 6);

type Vec3 = [number, number, number];
type Quat = [number, number, number, number];
type Kind = 'security' | 'blackEye' | 'gadgetCamera' | 'drone';
interface Case {
  player: number;
  t: number;
  entityId: string;
  kind: Kind;
  pos: Vec3;
  look: boolean;
}
interface Sample {
  eyeDist: number;
  upZ: number;
  fwd: Vec3;
  clear: number;
  /** Clearance of the same ray from 0.2 m out (past a camera's own glass dome), + 0.2. */
  clearPast: number;
  fov: number;
  pick?: string;
  device?: string;
  /** Unit 152: the device's turret head turn in the world model (deg), when it has one. */
  head?: number;
  /** The device's gadget name (devices hook). */
  name?: string;
}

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

const rot = (q: Quat, v: Vec3): Vec3 => {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ];
};

/** Viewing spans of the round, a few per device kind (mid-span times, spans with look angles first). */
async function cases(page: Page): Promise<Case[]> {
  return page.evaluate((perKind) => {
    type Dev = {
      entityId: string;
      kind: string;
      gadget?: string;
      t: ArrayLike<number>;
      pos: ArrayLike<number>;
      spawn: number;
      despawn?: number;
    };
    type Tr = {
      playerIndex: number;
      viewing?: { start: number; end?: number; entityId: string }[];
      lookAngles?: { t: ArrayLike<number> };
    };
    const c = window.__r6test?.call('playbackControl') as {
      round(): { devices: Dev[]; tracks: Tr[] } | null;
    };
    const r = c.round();
    if (!r) return [];
    const out: Record<string, Case[]> = {};
    for (const tr of r.tracks) {
      for (const s of tr?.viewing ?? []) {
        if (s.end === undefined || s.end - s.start < 0.8) continue;
        const t = (s.start + s.end) / 2;
        const d = r.devices.find(
          (x) => x.entityId === s.entityId && x.spawn <= t && (x.despawn === undefined || x.despawn > t),
        );
        if (!d) continue;
        const kind: Kind | undefined =
          d.kind === 'drone'
            ? 'drone'
            : d.kind === 'blackEye'
              ? 'blackEye'
              : d.kind === 'camera'
                ? d.gadget === 'security_camera'
                  ? 'security'
                  : 'gadgetCamera'
                : undefined;
        if (!kind) continue;
        // the device position at t, interpolated like the engine does (drones move up to ~0.2 m per sample)
        let i = 0;
        while (i + 1 < d.t.length && d.t[i + 1] <= t) i++;
        const j = Math.min(i + 1, d.t.length - 1);
        const u = j > i && d.t[j] > d.t[i] ? Math.min(1, Math.max(0, (t - d.t[i]) / (d.t[j] - d.t[i]))) : 0;
        const at = (k: number) => d.pos[i * 3 + k] + (d.pos[j * 3 + k] - d.pos[i * 3 + k]) * u;
        const la = tr.lookAngles;
        let look = false;
        if (la) for (let k = 0; k < la.t.length; k++) if (la.t[k] >= s.start && la.t[k] < s.end) look = true;
        if (!out[kind]) out[kind] = [];
        out[kind].push({
          player: tr.playerIndex,
          t,
          entityId: d.entityId,
          kind,
          pos: [at(0), at(1), at(2)],
          look,
        });
      }
    }
    const pick: Case[] = [];
    for (const list of Object.values(out)) {
      list.sort((a, b) => Number(b.look) - Number(a.look));
      // spread over devices: one case per entity first, then more spans up to perKind
      const seen = new Set<string>();
      const first = list.filter((x) => !seen.has(x.entityId) && !!seen.add(x.entityId));
      const rest = list.filter((x) => !first.includes(x));
      pick.push(...[...first, ...rest].slice(0, perKind));
    }
    return pick;
  }, PER_KIND) as Promise<Case[]>;
}

async function measure(page: Page, c: Case, shot?: string): Promise<Sample | null> {
  await page.evaluate(
    ([p, t]) => {
      const ctl = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
      ctl.pause();
      ctl.follow(p as number);
      ctl.setCameraMode('device' as never);
      ctl.seek(t as number);
    },
    [c.player, c.t] as const,
  );
  await page.waitForTimeout(700);
  const cam = await hook<{
    view: { eye: Vec3; q: Quat; fovDeg: number; viewing?: string; device?: string } | null;
  }>(page, 'camera');
  const v = cam?.view;
  if (!v || v.viewing !== c.entityId) return null;
  const f = rot(v.q, [0, 1, 0]);
  const hit = await hook<{ distance: number } | null>(page, 'engine.raycast', v.eye, f, 50);
  const o2: Vec3 = [v.eye[0] + f[0] * 0.2, v.eye[1] + f[1] * 0.2, v.eye[2] + f[2] * 0.2];
  const hit2 = await hook<{ distance: number } | null>(page, 'engine.raycast', o2, f, 50);
  const box = await page.locator('canvas').first().boundingBox();
  const pk = box
    ? await hook<{ hit: { path: string } | null }>(
        page,
        'engine.pick',
        box.x + box.width / 2,
        box.y + box.height / 2,
      )
    : null;
  if (shot) await page.screenshot({ path: path.join(OUT, shot) });
  const devs = await hook<{ list: { entityId: string; head?: number; name?: string }[] }>(page, 'devices');
  const dev = devs.list.find((x) => x.entityId === c.entityId);
  return {
    head: dev?.head,
    name: dev?.name,
    eyeDist: Math.hypot(v.eye[0] - c.pos[0], v.eye[1] - c.pos[1], v.eye[2] - c.pos[2]),
    upZ: rot(v.q, [0, 0, 1])[2],
    fwd: f,
    clear: hit?.distance ?? 50,
    clearPast: 0.2 + (hit2?.distance ?? 50),
    fov: v.fovDeg,
    pick: pk?.hit?.path?.split(' < ').slice(0, 3).join(' < '),
    device: v.device,
  };
}

test.describe('unit 128: device camera views (real data)', () => {
  test.setTimeout(1_800_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_128_ROUND');

  test('security cameras, Black Eyes, gadget cameras and drones', async () => {
    const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-128-'));
    const settings = {
      // no real names on screen (screenshots stay in %TEMP% all the same)
      ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
      assets: {
        textureTier: 2,
        autoExtract: true,
        ...(process.env.R6_128_CACHE ? { cacheDir: process.env.R6_128_CACHE } : {}),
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
    const tag = path.basename(ROUND, '.rec').replace(/^Match-/, '');
    const report: Record<string, unknown> = { round: tag };
    try {
      await page.setViewportSize({ width: 1600, height: 900 }).catch(() => {});
      await page.waitForFunction(
        () =>
          !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
          (window.__r6test?.isReady('playback') ?? false) &&
          (window.__r6test?.isReady('map') ?? false),
        undefined,
        { timeout: 900_000, polling: 500 },
      );
      await page
        .waitForFunction(() => window.__r6test?.isReady('characters') ?? false, undefined, {
          timeout: 600_000,
        })
        .catch(() => undefined);
      const list = await cases(page);
      console.log(
        `[128] ${list.length} cases`,
        JSON.stringify(list.map((c) => [c.kind, c.player, +c.t.toFixed(2)])),
      );
      expect(list.length).toBeGreaterThan(0);
      const rows: (Case & { before: Sample | null; u128: Sample | null; after: Sample | null })[] = [];
      const u152 = (on: boolean) => ({ droneLookYaw: on, deviceLens: on, deviceHeads: on });
      for (const [i, c] of list.entries()) {
        const shots = process.env.R6_128_SHOTS === '1';
        await hook(page, 'engine.experiment', { deviceViews: false, ...u152(false) });
        const before = await measure(page, c, shots ? `${tag}-${i}-${c.kind}-before.png` : undefined);
        await hook(page, 'engine.experiment', { deviceViews: true, ...u152(false) });
        const u128 = await measure(page, c, shots ? `${tag}-${i}-${c.kind}-u128.png` : undefined);
        await hook(page, 'engine.experiment', { deviceViews: true, ...u152(true) });
        const after = await measure(page, c, shots ? `${tag}-${i}-${c.kind}-after.png` : undefined);
        rows.push({ ...c, before, u128, after });
        console.log(
          `[128] ${i} ${c.kind} p${c.player} t ${c.t.toFixed(2)}`,
          JSON.stringify({ before, u128, after }),
        );
      }
      await hook(page, 'engine.experiment', { reset: true });
      // summary per kind
      const summary: Record<string, unknown> = {};
      for (const kind of ['security', 'blackEye', 'gadgetCamera', 'drone'] as Kind[]) {
        const rs = rows.filter((r) => r.kind === kind && r.before && r.u128 && r.after);
        if (!rs.length) continue;
        const stat = (k: 'before' | 'u128' | 'after') => {
          const s = rs.map((r) => r[k] as Sample);
          const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
          return {
            n: s.length,
            eyeDistMax: Math.max(...s.map((x) => x.eyeDist)),
            upright: s.filter((x) => x.upZ > 0.9).length,
            blocked: s.filter((x) => x.clear < 0.5).length,
            clearMedian: med(s.map((x) => x.clear)),
            blockedPast: s.filter((x) => x.clearPast < 0.5).length,
            fov: med(s.map((x) => x.fov)),
            eyeDistMedian: med(s.map((x) => x.eyeDist)),
            heads: s.filter((x) => x.head !== undefined).length,
            headTurned: s.filter((x) => (x.head ?? 0) > 1).length,
          };
        };
        // unit 152: how far the view heading moved from the unit 128 model (drones: the look yaw)
        const turn = rs.map((r) => {
          const a = (r.u128 as Sample).fwd;
          const b = (r.after as Sample).fwd;
          return (
            (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))) * 180) / Math.PI
          );
        });
        summary[kind] = {
          before: stat('before'),
          u128: stat('u128'),
          after: stat('after'),
          turnedFrom128: turn.filter((x) => x > 1).length,
          turnMaxDeg: Math.max(...turn),
          names: [...new Set(rs.map((r) => r.after?.name ?? '?'))],
        };
      }
      report.summary = summary;
      report.rows = rows;
      console.log('[128] summary', JSON.stringify(summary));

      // unit 128 model: the eye is on the device's lens, the picture is upright and the view starts clear
      for (const r of rows) {
        const a = r.after;
        if (!a) continue;
        // unit 152: on the model's lens bone; Evil Eye's is 0.21 m out of its base
        const maxEye = r.kind === 'gadgetCamera' ? 0.3 : 0.15;
        expect(a.eyeDist, `${r.kind} p${r.player} t ${r.t}: eye on the device`).toBeLessThan(maxEye);
        expect(a.fov).toBeGreaterThan(20);
        expect(a.fov).toBeLessThan(120);
        if (r.kind !== 'drone')
          expect(a.upZ, `${r.kind} p${r.player} t ${r.t}: upright`).toBeGreaterThan(0.3);
      }
      // Black Eye and gadget cameras: no more blocked views than the unit 25 model
      for (const kind of ['blackEye', 'gadgetCamera']) {
        const k = summary[kind] as { before: { blocked: number }; after: { blocked: number } } | undefined;
        if (k) expect(k.after.blocked, kind).toBeLessThanOrEqual(k.before.blocked);
      }
      // unit 152: a turret head in the world turns with the look angles while someone looks through it
      for (const r of rows) {
        if (r.look && r.after?.head !== undefined && r.u128?.head !== undefined)
          expect(r.u128.head, `${r.kind} p${r.player} t ${r.t}: head off with the switch`).toBe(0);
      }
    } finally {
      fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify(report, null, 1));
      await app.close();
    }
  });
});
