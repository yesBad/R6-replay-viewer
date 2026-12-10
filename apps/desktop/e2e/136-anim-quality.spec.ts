/**
 * Unit 136: character animation and model quality on a real round (R6_REAL=1). Close-up shots of every player
 * at typical moments (running, walking, standing, crouched, prone), from the front quarter and the side, with
 * short fixed-camera sequences (0.1 s apart) to show foot sliding and clip transitions, plus a first-person shot
 * per player. Names hidden, no outlines, no HUD. Each `R6_136_EXP` entry (JSON list of `engine.experiment`
 * objects) shoots every moment again with that experiment on (A/B).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=<asset cache> [R6_136_OUT=<dir>] [R6_136_PLAYERS=0,1,…]
 *   [R6_136_SETTINGS='{"render":{"quality":"low"}}'] [R6_136_MOMENTS=run,walk,idle,crouch,prone,ads] [R6_136_SEQ=10] [R6_136_EXP='[{"key":true}]']
 *   [R6_136_AUDIT=<s>: the pose audit while playing, per variant] [R6_136_SHOTS=0: the audit only]
 *   bash ~/.r6-gpu/gpu-lock.sh <tag> bun run --cwd apps/desktop e2e 136-anim-quality.spec.ts --retries=0
 *
 * Shots are of real rounds: they stay under %TEMP%, never in the repo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp } from './helpers';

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

interface Moment {
  p: number;
  name: string;
  t: number;
  pos: number[];
  yaw: number;
  speed: number;
  stance: number;
}

test('unit 136: character close-ups on a real round', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_136_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '136', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const logFile = path.join(out, 'log.txt');
  fs.writeFileSync(logFile, '');
  const log = (m: string) => fs.appendFileSync(logFile, `${m}\n`);
  const exps = JSON.parse(process.env.R6_136_EXP ?? '[]') as Record<string, unknown>[];
  const seqN = Number(process.env.R6_136_SEQ ?? 10);

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-136-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false, hidePlayerNames: true },
    render: { outlines: false },
    hud: {
      elements: Object.fromEntries(
        [
          'topBar',
          'killFeed',
          'casterCards',
          'minimap',
          'fpvHud',
          'controlBar',
          'aimIndicators',
          'nameTags',
        ].map((k) => [k, false]),
      ),
    },
    assets: {
      textureTier: 2,
      autoExtract: true,
      ...(process.env.R6_SHOTS_CACHE ? { cacheDir: process.env.R6_SHOTS_CACHE } : {}),
    },
  };
  // R6_136_SETTINGS (JSON) merges one level deep per section, e.g. '{"render":{"quality":"low"}}'
  const extra = JSON.parse(process.env.R6_136_SETTINGS ?? '{}') as Record<string, Record<string, unknown>>;
  const merged: Record<string, unknown> = { ...settings };
  for (const [k, v] of Object.entries(extra))
    merged[k] = { ...((merged[k] as Record<string, unknown> | undefined) ?? {}), ...v };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings: merged }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  try {
    const { page } = app;
    page.on('console', (m) => {
      if (m.type() === 'error') log(`[error] ${m.text().slice(0, 300)}`);
    });
    await page.setViewportSize({ width: 1280, height: 720 }).catch(() => {});
    await page.waitForFunction(
      () =>
        !!document.querySelector('[data-testid="player-screen"][data-ready="true"]') &&
        (window.__r6test?.isReady('playback') ?? false) &&
        (window.__r6test?.isReady('map') ?? false) &&
        (window.__r6test?.isReady('characters') ?? false),
      undefined,
      { timeout: 1_200_000, polling: 1000 },
    );

    const settle = (frames = 8) =>
      page
        .waitForFunction(
          (n) => {
            const e = window.__r6test?.call('engine') as { frames?: number } | undefined;
            const w = window as unknown as { __r6f?: number };
            if (w.__r6f === undefined) w.__r6f = e?.frames ?? 0;
            if ((e?.frames ?? 0) - w.__r6f >= (n as number)) {
              w.__r6f = undefined;
              return true;
            }
            return false;
          },
          frames,
          { timeout: 30_000, polling: 50 },
        )
        .catch(() => {});
    const control = async (t: number, p: number, view: string) => {
      await page.evaluate(
        ([tt, pp, vv]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode(vv as never);
        },
        [t, p, view] as const,
      );
      await settle();
    };
    const stats = () =>
      page.evaluate(() => window.__r6test?.call('characters') as Record<string, unknown> | undefined);

    // the moments: per player, the first sample after the action start (or prep + 20 s) of each kind
    const wanted = (process.env.R6_136_MOMENTS ?? 'run,walk,idle,crouch,prone,ads').split(',');
    const only = process.env.R6_136_PLAYERS?.split(',').map(Number);
    const info = (await page.evaluate((wantedIn) => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          phases: { prepStart: number; actionStart?: number; end: number };
          players: { operator: { name?: string; heroName?: number } }[];
          tracks: {
            t: Float32Array;
            pos: Float32Array;
            bodyT: Float32Array;
            bodyQ: Float32Array;
            view?: { t: Float32Array; stance: Uint8Array; speed: Float32Array; zoom: Float32Array };
            presence: { start: number; end?: number }[];
            rappel?: { start: number; end?: number }[];
          }[];
          events: { kind: string; t: number; victim?: number }[];
        } | null;
      };
      const r = c.round();
      if (!r) return null;
      const start = Math.max(r.phases.actionStart ?? r.phases.prepStart + 20, r.phases.prepStart + 5);
      const kinds: Record<string, (speed: number, stance: number, zoom: number) => boolean> = {
        ads: (v, s, z) => s === 0 && v < 1.5 && z < 0.95,
        run: (v, s) => s === 0 && v > 2.6,
        walk: (v, s) => s === 0 && v > 0.7 && v < 1.8,
        idle: (v, s) => s === 0 && v < 0.05,
        crouch: (v, s) => s === 1 && v > 0.5,
        prone: (_v, s) => s === 2,
      };
      const deaths = new Map<number, number>();
      for (const e of r.events)
        if (e.kind === 'kill' && e.victim !== undefined && !deaths.has(e.victim)) deaths.set(e.victim, e.t);
      const moments: {
        p: number;
        name: string;
        t: number;
        pos: number[];
        yaw: number;
        speed: number;
        stance: number;
      }[] = [];
      r.tracks.forEach((tr, p) => {
        const v = tr.view;
        if (!v?.t.length) return;
        const dead = deaths.get(p) ?? r.phases.end;
        for (const name of wantedIn) {
          const ok = kinds[name];
          let found = -1;
          // a stretch of 0.4 s of the same kind (not a passing sample)
          for (let i = 0; i < v.t.length && found < 0; i++) {
            const t = v.t[i];
            if (t < start || t > dead - 1.5) continue;
            if (tr.rappel?.some((s) => t >= s.start - 1 && t <= (s.end ?? 1e9) + 1)) continue;
            if (!ok(v.speed[i], v.stance[i], v.zoom[i])) continue;
            let j = i;
            while (
              j + 1 < v.t.length &&
              v.t[j + 1] - t < 0.4 &&
              ok(v.speed[j + 1], v.stance[j + 1], v.zoom[j + 1])
            )
              j++;
            if (v.t[j] - t >= 0.3) found = t + 0.1;
            else i = j;
          }
          if (found < 0) continue;
          let k = 0;
          while (k + 1 < tr.t.length && tr.t[k + 1] <= found) k++;
          let b = 0;
          while (b + 1 < tr.bodyT.length && tr.bodyT[b + 1] <= found) b++;
          const [x, y, z, w] = [
            tr.bodyQ[4 * b],
            tr.bodyQ[4 * b + 1],
            tr.bodyQ[4 * b + 2],
            tr.bodyQ[4 * b + 3],
          ];
          // forward = q·(0,1,0)
          const fx = 2 * (x * y - w * z);
          const fy = 1 - 2 * (x * x + z * z);
          let vi = 0;
          while (vi + 1 < v.t.length && v.t[vi + 1] <= found) vi++;
          moments.push({
            p,
            name,
            t: found,
            pos: [tr.pos[3 * k], tr.pos[3 * k + 1], tr.pos[3 * k + 2]],
            yaw: Math.atan2(fy, fx),
            speed: v.speed[vi],
            stance: v.stance[vi],
          });
        }
      });
      return {
        moments,
        operators: r.players.map((pl) => pl.operator?.name ?? String(pl.operator?.heroName ?? '?')),
      };
    }, wanted)) as { moments: Moment[]; operators: string[] } | null;
    expect(info).not.toBeNull();
    if (!info) return;
    log(`operators: ${info.operators.map((o, i) => `p${i} ${o}`).join(', ')}`);

    // the animation library must be live (clip locomotion)
    const m0 = info.moments[0];
    await control(m0.t, m0.p, 'follow3p');
    let live = false;
    const t0 = Date.now();
    while (!live && Date.now() - t0 < 900_000) {
      await hook(page, 'characters.animReload');
      await page.waitForTimeout(1500);
      await settle(4);
      live = Number((await stats())?.animLoco ?? 0) > 0;
      if (!live) await page.waitForTimeout(5000);
    }
    log(`clip locomotion live: ${live} after ${Date.now() - t0} ms`);
    expect(live).toBe(true);

    const variants: [string, Record<string, unknown> | null][] = [
      ['base', null],
      ...exps.map((e, i): [string, Record<string, unknown>] => [`x${i}`, e]),
    ];
    // the pose audit (characters/poseAudit.ts): play R6_136_AUDIT seconds from the action start in the
    // overhead view (every player posed) per variant, and log the pose paths, foot and aim errors
    const auditS = Number(process.env.R6_136_AUDIT ?? 0);
    if (auditS > 0) {
      const start = await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as {
          round: () => { phases: { prepStart: number; actionStart?: number } } | null;
        };
        const ph = c.round()?.phases;
        return ph ? (ph.actionStart ?? ph.prepStart + 20) + 2 : 30;
      });
      for (const [vname, exp] of variants) {
        await hook(page, 'engine.experiment', { reset: true });
        if (exp) await hook(page, 'engine.experiment', exp);
        await control(start, 0, 'overhead');
        await hook(page, 'characters.poseAudit', true);
        const playing = (on: boolean) =>
          page.evaluate((o) => {
            const c = window.__r6test?.call('playbackControl') as Record<string, () => void> | undefined;
            if (o) c?.play();
            else c?.pause();
          }, on);
        await playing(true);
        await page.waitForTimeout(auditS * 1000);
        await playing(false);
        const a = await hook<Record<string, unknown>>(page, 'characters.poseAudit', false);
        log(`audit ${vname} from ${start.toFixed(1)} s for ${auditS} s: ${JSON.stringify(a)}`);
      }
      await hook(page, 'engine.experiment', { reset: true });
    }
    if (process.env.R6_136_SHOTS === '0') return;

    const moments = info.moments.filter((m) => !only || only.includes(m.p));
    // a camera direction whose line of sight to the hips is clear (the map's raycast), nearest the wanted one
    const clearCam = async (hips: number[], yaw: number, dist: number, up: number, taken: number[]) => {
      let best: { eye: number[]; a: number } | null = null;
      for (const d of [dist, 0.7 * dist, 0.5 * dist]) {
        for (let k = 0; k < 24 && !best; k++) {
          const off = (k % 2 ? -1 : 1) * Math.ceil(k / 2) * (Math.PI / 12);
          const a = yaw + off;
          if (taken.some((x) => Math.abs(Math.atan2(Math.sin(a - x), Math.cos(a - x))) < 0.5)) continue;
          const eye = [hips[0] + d * Math.cos(a), hips[1] + d * Math.sin(a), hips[2] + up];
          const dir = [eye[0] - hips[0], eye[1] - hips[1], eye[2] - hips[2]];
          const len = Math.hypot(dir[0], dir[1], dir[2]);
          const hit = await hook<{ distance: number } | null>(
            page,
            'engine.raycast',
            hips,
            dir.map((x) => x / len),
            len + 0.3,
          );
          if (!hit || hit.distance > len + 0.25) best = { eye, a };
        }
        if (best) break;
      }
      return best;
    };
    const posAt = (p: number, t: number) =>
      page.evaluate(
        ([pp, tt]) => {
          const c = window.__r6test?.call('playbackControl') as {
            round: () => { tracks: { t: Float32Array; pos: Float32Array }[] } | null;
          };
          const tr = c.round()?.tracks[pp as number];
          if (!tr?.t.length) return null;
          let i = 0;
          while (i + 1 < tr.t.length && tr.t[i + 1] <= (tt as number)) i++;
          const f =
            i + 1 < tr.t.length
              ? Math.min(1, Math.max(0, ((tt as number) - tr.t[i]) / (tr.t[i + 1] - tr.t[i])))
              : 0;
          const j = Math.min(i + 1, tr.t.length - 1);
          return [0, 1, 2].map((c2) => tr.pos[3 * i + c2] * (1 - f) + tr.pos[3 * j + c2] * f);
        },
        [p, t] as const,
      );

    for (const m of moments) {
      const tag = `p${m.p}-${m.name}`;
      const lift = m.stance === 2 ? 0.3 : m.stance === 1 ? 0.7 : 0.95;
      const hips = [m.pos[0], m.pos[1], m.pos[2] + lift];
      await control(m.t, m.p, 'follow3p');
      const cams: [string, number[]][] = [];
      const taken: number[] = [];
      for (const [cname, off, up] of [
        ['front', 0.7, 0.35],
        ['side', Math.PI / 2, 0.2],
        ['back', Math.PI + 0.4, 0.5],
      ] as const) {
        const c = await clearCam(hips, m.yaw + off, 2.6, up, taken);
        if (c) {
          cams.push([cname, c.eye]);
          taken.push(c.a);
        }
      }
      for (const [vname, exp] of variants) {
        await hook(page, 'engine.experiment', { reset: true });
        if (exp) await hook(page, 'engine.experiment', exp);
        await control(m.t, m.p, 'follow3p');
        await page.screenshot({ path: path.join(out, `${tag}-follow-${vname}.png`) });
        for (const [cname, eye] of cams) {
          await hook(page, 'engine.setCamera', { eye, target: hips, fovDeg: 50 });
          await settle(4);
          await page.screenshot({ path: path.join(out, `${tag}-${cname}-${vname}.png`) });
        }
        const s = await stats();
        log(
          `${tag} ${vname} t=${m.t.toFixed(2)} v=${m.speed.toFixed(2)} stance=${m.stance} op=${info.operators[m.p]} tier=${(s?.tiers as number[])?.[m.p]} lod=${(s?.lods as number[])?.[m.p]} pose=${(s?.poses as string[])?.[m.p]} animLoco=${s?.animLoco} cams=${cams.map((c) => c[0]).join('/')}`,
        );
        // a camera tracking the body at a fixed offset, 1/15 s steps: pops, transitions, foot plants
        const track = cams.find((c) => c[0] === 'side') ?? cams[0];
        if (seqN > 0 && track) {
          const seqDir = path.join(out, 'seq', `${tag}-${vname}`);
          fs.mkdirSync(seqDir, { recursive: true });
          const off = [track[1][0] - hips[0], track[1][1] - hips[1], track[1][2] - hips[2]];
          for (let k = 0; k < seqN; k++) {
            const tk = m.t + k / 15;
            await control(tk, m.p, 'follow3p');
            const pk = (await posAt(m.p, tk)) ?? m.pos;
            const hk = [pk[0], pk[1], pk[2] + lift];
            await hook(page, 'engine.setCamera', {
              eye: [hk[0] + off[0], hk[1] + off[1], hk[2] + off[2]],
              target: hk,
              fovDeg: 50,
            });
            await settle(3);
            await page.screenshot({ path: path.join(seqDir, `k${String(k).padStart(2, '0')}.png`) });
          }
        }
        await hook(page, 'engine.setCamera', null);
        if (m.name === 'walk' || m.name === 'run' || m.name === 'ads') {
          await control(m.t, m.p, 'fpv');
          await settle(6);
          await page.screenshot({ path: path.join(out, `${tag}-fpv-${vname}.png`) });
        }
      }
    }
    await hook(page, 'engine.experiment', { reset: true });
    log(`${moments.length} moments; shots in ${out}`);
  } finally {
    await app.close();
  }
});
