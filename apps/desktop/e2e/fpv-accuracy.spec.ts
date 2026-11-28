/**
 * First-person accuracy on real data (R6_REAL=1), in the running app.
 *
 * Opens a corpus round in first person on its real MapScene, then for every kill follows the killer,
 * pauses 50 ms before the kill and checks, from the rendered frame:
 *   pose   the rendered camera equals the camera sampler's eye and view (no drift in controllers/rig)
 *   fov    the camera's vertical FOV equals settings FOV × the ADS zoom (Siege's DefaultFOV is vertical)
 *   aim    the victim (chest, head for headshots) projects onto the screen centre: median angular error
 *          ≤ 2.5° (the replay's own kill-aim accuracy, unit 03 / scripts/accuracy)
 * Screenshots of the first kills carry a test-only centre mark and a mark at the victim's projection.
 *
 *   R6_REAL=1 [R6_FPV_ROUND=<.rec>] bun run --cwd apps/desktop e2e fpv-accuracy.spec.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { ARTIFACTS, engineStats, launchApp, shot, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const SLUG = 'fpv-accuracy';
const EYE = [1.64, 1.23, 0.66];
const CHEST_FRACTION = 1.354 / 1.641;

type V3 = [number, number, number];
type Q = [number, number, number, number];

function rotate(q: Q, v: V3): V3 {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ];
}
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const angleDeg = (a: V3, b: V3) =>
  (Math.acos(Math.max(-1, Math.min(1, dot(a, b) / (len(a) * len(b))))) * 180) / Math.PI;
/** Replay frame (Z up) → three.js (Y up), the frozen `worldToThree`. */
const toThree = (p: V3): V3 => [p[0], p[2], -p[1]];

function roundFile(): string | undefined {
  if (process.env.R6_FPV_ROUND) return process.env.R6_FPV_ROUND;
  const c = corpus().find((m) => m.map === 'clubhouse') ?? corpus()[0];
  return c ? corpusRounds(c)[0] : undefined;
}

interface KillProbe {
  t: number;
  killer: number;
  victim: number;
  headshot: boolean;
  camPos: V3;
  camQ: Q;
  fov: number;
  aspect: number;
  viewEye?: V3;
  viewQ?: Q;
  viewFov?: number;
  zoom?: number;
  mode?: string;
  victimPos: V3;
  victimStance: number;
  victimPresent: boolean;
}

test.describe('first-person accuracy (real data)', () => {
  test.skip(!REAL, 'set R6_REAL=1');
  test.setTimeout(900_000);

  test('rendered first-person view matches the replay at every kill', async () => {
    const file = roundFile();
    test.skip(!file, 'corpus round missing');
    const env = testEnv();
    const app = await launchApp({
      mock: false,
      screen: 'player',
      view: 'fpv',
      paused: true,
      env: {
        R6_OPEN_REPLAY: file as string,
        ...(env.forgeIndex && fs.existsSync(env.forgeIndex) ? { R6_FORGE_INDEX: env.forgeIndex } : {}),
      },
      timeoutMs: 180_000,
    });
    try {
      const { page } = app;
      await waitForFeature(page, 'engine', 180_000);
      await waitForFeature(page, 'camera', 180_000);
      // the real MapScene is built on demand by the extract worker (≈25 s cold)
      await expect
        .poll(async () => (await engineStats(page))?.mapLoaded, { timeout: 600_000, intervals: [2000] })
        .toBe(true);
      const stats0 = (await engineStats(page)) as { drawCalls: number; triangles: number };
      console.log(`[fpv] map loaded: ${stats0.drawCalls} draws, ${stats0.triangles} tris`);
      // character models are extracted per round on demand; wait for them (capsules if unavailable)
      const charStats = () =>
        page.evaluate(
          () => window.__r6test?.call('characters') as { assets: number; tiers: number[] } | undefined,
        );
      await expect
        .poll(async () => (await charStats())?.assets ?? 0, { timeout: 300_000, intervals: [2000] })
        .toBeGreaterThan(0)
        .catch(() => console.log('[fpv] no character models loaded: victims are capsules'));
      console.log(`[fpv] characters: ${JSON.stringify(await charStats())}`);

      const kills = await page.evaluate(() => {
        const c = window.__r6test?.call('playbackControl') as {
          round(): {
            events: { kind: string; t: number; killer?: number; victim: number; headshot: boolean }[];
          } | null;
        };
        const r = c.round();
        return (r?.events ?? [])
          .filter((e) => e.kind === 'kill' && e.killer !== undefined && e.killer !== e.victim)
          .map((e) => ({ t: e.t, killer: e.killer as number, victim: e.victim, headshot: e.headshot }));
      });
      expect(kills.length).toBeGreaterThan(0);

      const probes: KillProbe[] = [];
      let shots = 0;
      for (const k of kills) {
        const t = k.t - 0.05;
        await page.evaluate(
          ({ killer }) => {
            const c = window.__r6test?.call('playbackControl') as {
              pause(): void;
              follow(i: number): void;
              setCameraMode(m: string): void;
            };
            c.pause();
            c.follow(killer);
            c.setCameraMode('fpv');
          },
          { killer: k.killer },
        );
        await page.waitForTimeout(600); // follow / mode blends finish
        await page.evaluate((tt) => {
          const c = window.__r6test?.call('playbackControl') as { seek(t: number): void } | undefined;
          c?.seek(tt);
        }, t);
        // a few frames so the camera, culling and the scene snapshot are at t
        await page.evaluate(
          () =>
            new Promise<void>((res) =>
              requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => res()))),
            ),
        );
        await page.waitForTimeout(150);
        const p = await page.evaluate(
          ({ tt, victim }) => {
            const r6 = window.__r6test;
            const eng = r6?.call('engine') as {
              camera: { position: [number, number, number]; quaternion: [number, number, number, number] };
            };
            const cam = r6?.call('camera') as {
              fov: number;
              mode: string;
              view: {
                eye: [number, number, number];
                q: [number, number, number, number];
                fovDeg: number;
                zoom: number;
                mode: string;
              } | null;
            };
            const c = r6?.call('playbackControl') as {
              sceneAt(t: number): {
                players: { index: number; pos: [number, number, number]; stance: number; present: boolean }[];
              } | null;
            };
            const snap = c.sceneAt(tt);
            const v = snap?.players.find((x) => x.index === victim);
            const canvas = document.querySelector('canvas');
            const rect = canvas?.getBoundingClientRect();
            return {
              camPos: eng.camera.position,
              camQ: eng.camera.quaternion,
              fov: cam.fov,
              aspect: rect ? rect.width / rect.height : 16 / 9,
              viewEye: cam.view?.eye,
              viewQ: cam.view?.q,
              viewFov: cam.view?.fovDeg,
              zoom: cam.view?.zoom,
              mode: cam.view?.mode,
              victimPos: v?.pos ?? [0, 0, 0],
              victimStance: v?.stance ?? 0,
              victimPresent: !!v?.present,
            };
          },
          { tt: t, victim: k.victim },
        );
        const probe: KillProbe = { ...k, ...p } as KillProbe;
        probes.push(probe);
        console.log(
          `[fpv] kill t ${k.t.toFixed(2)} killer ${k.killer} → ${k.victim}: mode ${p.mode}, fov ${p.fov?.toFixed(1)}`,
        );

        if (shots < 6 && probe.mode === 'pawn') {
          // test-only overlay: centre cross (white) and the victim's projection (red ring)
          const h = EYE[Math.min(2, Math.max(0, Math.round(probe.victimStance)))];
          const tgt = toThree([
            probe.victimPos[0],
            probe.victimPos[1],
            probe.victimPos[2] + (k.headshot ? h + 0.05 : h * CHEST_FRACTION),
          ]);
          const inv: Q = [-probe.camQ[0], -probe.camQ[1], -probe.camQ[2], probe.camQ[3]];
          const local = rotate(inv, sub(tgt, probe.camPos));
          const ty = Math.tan((probe.fov * Math.PI) / 180 / 2);
          const ndc = [local[0] / -local[2] / (ty * probe.aspect), local[1] / -local[2] / ty];
          await page.evaluate((n) => {
            const canvas = document.querySelector('canvas');
            const r = canvas?.getBoundingClientRect();
            if (!r) return;
            for (const id of ['__fpv_c', '__fpv_v']) document.getElementById(id)?.remove();
            const mk = (id: string, x: number, y: number, css: string) => {
              const d = document.createElement('div');
              d.id = id;
              d.style.cssText = `position:fixed;left:${x - 9}px;top:${y - 9}px;width:18px;height:18px;pointer-events:none;z-index:99999;${css}`;
              document.body.appendChild(d);
            };
            mk(
              '__fpv_c',
              r.left + r.width / 2,
              r.top + r.height / 2,
              'background:linear-gradient(#fff,#fff) center/2px 18px no-repeat,linear-gradient(#fff,#fff) center/18px 2px no-repeat;',
            );
            if (Math.abs(n[0]) < 1.2 && Math.abs(n[1]) < 1.2)
              mk(
                '__fpv_v',
                r.left + ((n[0] + 1) / 2) * r.width,
                r.top + ((1 - n[1]) / 2) * r.height,
                'border:2px solid #ff3d2c;border-radius:50%;',
              );
          }, ndc);
          await shot(page, SLUG, `kill-${String(shots + 1).padStart(2, '0')}-t${k.t.toFixed(1)}`);
          await page.evaluate(() => {
            for (const id of ['__fpv_c', '__fpv_v']) document.getElementById(id)?.remove();
          });
          shots++;
        }
      }

      // ── metrics ──
      const rows = probes
        .filter((p) => p.mode === 'pawn' && p.victimPresent)
        .map((p) => {
          const h = EYE[Math.min(2, Math.max(0, Math.round(p.victimStance)))];
          const tgt = toThree([
            p.victimPos[0],
            p.victimPos[1],
            p.victimPos[2] + (p.headshot ? h + 0.05 : h * CHEST_FRACTION),
          ]);
          const fwd = rotate(p.camQ, [0, 0, -1]);
          const aim = angleDeg(fwd, sub(tgt, p.camPos));
          const eye = p.viewEye ? toThree(p.viewEye) : undefined;
          const poseErr = eye ? len(sub(eye, p.camPos)) : Number.NaN;
          // the sampler's view forward (replay frame +Y) vs the rendered camera's forward
          const vf = p.viewQ ? toThree(rotate(p.viewQ, [0, 1, 0])) : undefined;
          const dirErr = vf ? angleDeg(vf, fwd) : Number.NaN;
          const dist = len(sub(tgt, p.camPos));
          return {
            t: p.t,
            aim,
            poseErr,
            dirErr,
            fov: p.fov,
            viewFov: p.viewFov ?? Number.NaN,
            zoom: p.zoom ?? 1,
            dist,
          };
        });
      const sorted = (xs: number[]) => [...xs].filter(Number.isFinite).sort((a, b) => a - b);
      const q = (xs: number[], f: number) => {
        const s = sorted(xs);
        return s[Math.min(s.length - 1, Math.floor(f * s.length))];
      };
      const settingsFov = await page.evaluate(
        async () => (await window.r6?.invoke('settings:get'))?.camera.fovDeg,
      );
      const summary = {
        kills: kills.length,
        measured: rows.length,
        settingsFov,
        aimP50: q(
          rows.map((r) => r.aim),
          0.5,
        ),
        aimP75: q(
          rows.map((r) => r.aim),
          0.75,
        ),
        aimP90: q(
          rows.map((r) => r.aim),
          0.9,
        ),
        poseErrMax: q(
          rows.map((r) => r.poseErr),
          1,
        ),
        dirErrMax: q(
          rows.map((r) => r.dirErr),
          1,
        ),
        fovMismatchMax: q(
          rows.map((r) => Math.abs(r.fov - r.viewFov)),
          1,
        ),
        rows,
      };
      fs.mkdirSync(path.join(ARTIFACTS, SLUG), { recursive: true });
      fs.writeFileSync(path.join(ARTIFACTS, SLUG, 'summary.json'), JSON.stringify(summary, null, 2));
      console.log(`[fpv] ${JSON.stringify({ ...summary, rows: undefined })}`);
      for (const r of rows)
        console.log(
          `[fpv]   t ${r.t.toFixed(2)} aim ${r.aim.toFixed(2)}° dist ${r.dist.toFixed(1)} m pose ${(r.poseErr * 100).toFixed(1)} cm dir ${r.dirErr.toFixed(2)}° fov ${r.fov.toFixed(1)} (zoom ${r.zoom.toFixed(2)})`,
        );
      expect(rows.length).toBeGreaterThanOrEqual(Math.min(3, kills.length));
      // the rendered camera is the sampler's camera: same eye (lean clamp may pull ≤ 0.3 m), same view
      expect(summary.poseErrMax).toBeLessThan(0.3);
      expect(summary.dirErrMax).toBeLessThan(1); // synthetic lean roll does not move the forward axis
      // vertical FOV = settings FOV × zoom (the viewport is 16:9 or wider in e2e)
      expect(summary.fovMismatchMax).toBeLessThan(0.5);
      for (const r of rows) expect(Math.abs(r.viewFov - (settingsFov ?? 60) * r.zoom)).toBeLessThan(0.6);
      expect(summary.aimP50).toBeLessThanOrEqual(2.5);
    } finally {
      await app.close();
    }
  });
});
