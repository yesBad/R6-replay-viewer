/**
 * Unit 68 (tp-weapons): third-person holster / draw on the replay's weapon switches, the shield's
 * one-handed sweep, the damped left-side mirror and the mirrored reload.
 *
 *  - Mock: the `characters.tpWeapons` flags hook answers and switches; the mock round (no game data, no
 *    fpanim.json) plays no 3P aim, holster or draw clip.
 *  - Real data (R6_REAL=1): switch sequences around the replay's own weapon switches (the layer's phase
 *    against the event time, a contact sheet per switch, on / off), the shield hold, a left lean and a reload
 *    during one (mirror on / off), the weapon pitch against the view pitch per weapon and stance, and the
 *    per-character cost (on / off interleaved).
 *
 *   R6_REAL=1 R6_SHOTS_ROUND=<.rec> R6_SHOTS_CACHE=%TEMP%\r6-e2e\68\assets [R6_SHOTS_OUT=…]
 *   [R6_TP68_SWITCHES=6] [R6_TP68_COST=40:6] [R6_TP68_PLAYERS=0,4]
 *   [R6_TP68_PARTS=switch,shield,lean,reload,pitch,cost] [R6_TP68_FRAMES=<max frames per seek>]
 *   bun run --cwd apps/desktop e2e 68-tp-weapons.spec.ts --retries=0
 *
 * Shots carry the HUD's player names: they stay under %TEMP%.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { PNG } from 'pngjs';
import { expectNoConsoleErrors, launchApp, waitForFeature } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_SHOTS_ROUND ?? '';
/** Parts of the real-data run (all by default); a slow (occluded) window can run a few at a time. */
const PARTS = new Set((process.env.R6_TP68_PARTS ?? 'switch,shield,lean,reload,pitch,cost').split(','));
/** Cap on the rendered frames each seek settles on (the defaults are 3–8). */
const FRAMES = Number(process.env.R6_TP68_FRAMES ?? 99);

type Cat = 'stand' | 'crouch' | 'prone' | 'sprint' | 'lowered';
type Sw = { at: number; role: 'holster' | 'draw'; u: number; w: number } | null;

interface AimHook {
  on: boolean;
  frames: number;
  ms: number;
  lean: number;
  mirrored: number;
  holster: number;
  draw: number;
  shield: number;
  pitch: Record<Cat, [number, number][]>;
  byWeapon: Record<string, [number, number][]>;
  last: Record<
    string,
    {
      t: number;
      cat: Cat;
      pitch: number;
      weapon: number | null;
      lean: number;
      mirrored: number;
      aim: number;
      pos: number[];
      yaw: number;
      sw: Sw;
      shield: boolean;
    }
  >;
}

interface Flags {
  switch: boolean;
  mirrorDamp: boolean;
  shield: boolean;
  reloadMirror: boolean;
}

const aimHook = (page: Page, on?: boolean) =>
  page.evaluate(
    (o) => (window.__r6test?.hooks['characters.tpAim'] as (x: unknown) => unknown)?.(o),
    on,
  ) as Promise<AimHook | undefined>;
const flagsHook = (page: Page, f?: Partial<Flags>) =>
  page.evaluate(
    (o) => (window.__r6test?.hooks['characters.tpWeapons'] as (x: unknown) => unknown)?.(o),
    f,
  ) as Promise<Flags | undefined>;

test('tp weapons: hooks and switches on the mock round', async () => {
  const app = await launchApp({
    mock: true,
    screen: 'player',
    round: 'mock:1',
    paused: true,
    seek: 30,
    view: 'follow3p',
  });
  try {
    for (const f of ['engine', 'map', 'camera', 'characters']) await waitForFeature(app.page, f);
    await app.page.waitForTimeout(700);
    const all = { switch: true, mirrorDamp: true, shield: true, reloadMirror: true };
    expect(await flagsHook(app.page)).toEqual(all);
    expect((await flagsHook(app.page, { switch: false, reloadMirror: false }))?.switch).toBe(false);
    expect(await flagsHook(app.page, { switch: true, reloadMirror: true })).toEqual(all);
    await app.page.waitForTimeout(500);
    // no game data in mock mode: no fpanim.json, no 3P clip of any kind
    const h = await aimHook(app.page);
    expect(h?.frames).toBe(0);
    expect(h?.holster).toBe(0);
    expect(h?.draw).toBe(0);
    expect(h?.shield).toBe(0);
    expect(Object.keys(h?.byWeapon ?? {})).toHaveLength(0);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

function contactSheet(files: string[], out: string, cols = 4, scale = 4) {
  if (!files.length) return;
  const first = PNG.sync.read(fs.readFileSync(files[0]));
  const tw = Math.floor(first.width / scale);
  const th = Math.floor(first.height / scale);
  const rows = Math.ceil(files.length / cols);
  const sheet = new PNG({ width: tw * cols, height: th * rows });
  sheet.data.fill(255);
  files.forEach((f, i) => {
    const png = i === 0 ? first : PNG.sync.read(fs.readFileSync(f));
    const ox = (i % cols) * tw;
    const oy = Math.floor(i / cols) * th;
    for (let y = 0; y < th; y++)
      for (let x = 0; x < tw; x++) {
        const acc = [0, 0, 0];
        for (let dy = 0; dy < scale; dy++)
          for (let dx = 0; dx < scale; dx++) {
            const k = 4 * ((y * scale + dy) * png.width + x * scale + dx);
            acc[0] += png.data[k];
            acc[1] += png.data[k + 1];
            acc[2] += png.data[k + 2];
          }
        const o = 4 * ((oy + y) * sheet.width + ox + x);
        const edge = x === 0 || y === 0;
        for (let c = 0; c < 3; c++) sheet.data[o + c] = edge ? 0 : Math.round(acc[c] / (scale * scale));
        sheet.data[o + 3] = 255;
      }
  });
  fs.writeFileSync(out, PNG.sync.write(sheet));
}

interface SwitchEv {
  p: number;
  t: number;
  slot?: number;
  fromSlot?: number;
}

test('tp weapons: holster, draw, shield, mirror and reload in third person (real data)', async () => {
  test.setTimeout(3_000_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_SHOTS_ROUND');
  const out = process.env.R6_SHOTS_OUT ?? path.join(os.tmpdir(), 'r6-e2e', '68', 'shots');
  fs.mkdirSync(out, { recursive: true });
  const log = (m: string) => fs.appendFileSync(path.join(out, 'log.txt'), `${m}\n`);
  fs.writeFileSync(path.join(out, 'log.txt'), '');

  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-tp68-'));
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
  try {
    const { page } = app;
    page.on('console', (m) => {
      if (m.type() === 'warning' || m.type() === 'error') log(`[${m.type()}] ${m.text()}`);
    });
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
    // the round: roster, weapon tracks, switches, reloads, lean
    const info = (await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          duration: number;
          players: { operator: { name?: string } }[];
          weapons: { ownerPlayerIndex?: number; slot?: number; name?: string }[];
          events: {
            kind: string;
            t: number;
            player?: number;
            slot?: number;
            fromSlot?: number;
            initial?: boolean;
          }[];
          tracks: ({ view?: { t: Float32Array; lean: Uint8Array; stance: Uint8Array } } | undefined)[];
        } | null;
      };
      const r = c.round();
      const leanAt = (p: number, t: number) => {
        const v = r?.tracks[p]?.view;
        if (!v) return -1;
        let k = 0;
        while (k + 1 < v.t.length && v.t[k + 1] <= t) k++;
        return v.lean[k];
      };
      // a reload whose clip (about 2 s before the ammo event) has a held left lean: the first time in
      // [event − 2 s, event] with the lean held for 0.3 s
      const leftAt = (p: number, t: number) => {
        for (let x = t - 2; x <= t + 1e-6; x += 0.1)
          if (leanAt(p, x) === 1 && leanAt(p, x - 0.3) === 1) return x;
        return undefined;
      };
      return {
        duration: r?.duration ?? 0,
        roster: (r?.players ?? []).map((p, i) => p.operator.name ?? `p${i}`),
        weapons: (r?.weapons ?? []).map((w) => `${w.ownerPlayerIndex}:${w.slot}:${w.name ?? '?'}`),
        switches: (r?.events ?? [])
          .filter((e) => e.kind === 'weaponSwitch' && !e.initial && e.player !== undefined)
          .map((e) => ({ p: e.player as number, t: e.t, slot: e.slot, fromSlot: e.fromSlot })),
        leftReloads: (r?.events ?? [])
          .filter((e) => e.kind === 'reload' && e.player !== undefined)
          .map((e) => ({ p: e.player as number, t: e.t, at: leftAt(e.player as number, e.t) }))
          .filter((e): e is { p: number; t: number; at: number } => e.at !== undefined),
      };
    })) as {
      duration: number;
      roster: string[];
      weapons: string[];
      switches: SwitchEv[];
      leftReloads: { p: number; t: number; at: number }[];
    };
    const { roster } = info;
    log(`roster ${roster.map((n, i) => `${i}:${n}`).join(' ')}`);
    log(`weapon tracks ${info.weapons.join(' ')}`);
    const shieldPlayers = roster
      .map((_, i) => i)
      .filter(
        (i) =>
          !info.weapons.some((w) => w.startsWith(`${i}:2:`)) &&
          info.weapons.some((w) => w.startsWith(`${i}:3:`)),
      );
    log(`no primary track (shield): ${shieldPlayers.map((i) => `${i}:${roster[i]}`).join(' ') || '-'}`);

    const hook = (on?: boolean) => aimHook(page, on);
    const seek3p = async (t: number, p: number, frames = 8) => {
      await page.evaluate(
        ([tt, pp]) => {
          const c = window.__r6test?.call('playbackControl') as Record<string, (...a: unknown[]) => void>;
          c.pause();
          c.seek(tt as number);
          c.follow(pp as number);
          c.setCameraMode('follow3p' as never);
        },
        [t, p] as const,
      );
      // settle on rendered frames, not wall time (the machine may be loaded)
      await page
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
          Math.min(frames, FRAMES),
          { timeout: 30_000, polling: 50 },
        )
        .catch(() => {});
      return hook();
    };
    const front = async (h: AimHook | undefined, p: number, t: number, file: string, side = 1) => {
      const l = h?.last[String(p)];
      if (!l || Math.abs(l.t - t) > 0.05) return false;
      const [x, y, z] = l.pos;
      const f = [-Math.sin(l.yaw), Math.cos(l.yaw)];
      const r = [Math.cos(l.yaw), Math.sin(l.yaw)];
      const eye = [x + 1.7 * f[0] + 0.9 * side * r[0], y + 1.7 * f[1] + 0.9 * side * r[1], z + 1.5];
      await page.evaluate(
        ([e, tg]) =>
          (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.({
            eye: e,
            target: tg,
            fovDeg: 50,
          }),
        [eye, [x, y, z + 1.05]] as const,
      );
      await page.waitForTimeout(250);
      await page.screenshot({ path: file });
      await page.evaluate(() => (window.__r6test?.hooks['engine.setCamera'] as (o: unknown) => void)?.(null));
      return true;
    };
    const describe = (h: AimHook | undefined, p: number, t: number) => {
      const l = h?.last[String(p)];
      if (!l || Math.abs(l.t - t) > 0.05) return 'no aim frame';
      const sw = l.sw
        ? `${l.sw.role} u ${l.sw.u.toFixed(3)} w ${l.sw.w.toFixed(2)} (switch ${l.sw.at.toFixed(3)})`
        : 'no switch clip';
      return `${l.cat} view ${l.pitch.toFixed(1)}° weapon ${l.weapon?.toFixed(1) ?? '-'}° lean ${l.lean.toFixed(2)} mirrored ${l.mirrored.toFixed(2)} aim ${l.aim.toFixed(2)} ${sw}${l.shield ? ' shield' : ''}`;
    };

    // switches to show: weapon → weapon (holster + draw) first, then gadget → weapon (draw), one per player
    const gun = (s?: number) => s === 2 || s === 3;
    // R6_TP68_PLAYERS: the players whose switches and pitch to show (all by default)
    const players = (process.env.R6_TP68_PLAYERS ?? '').split(',').filter(Boolean).map(Number);
    const want = Number(process.env.R6_TP68_SWITCHES ?? 6);
    const seen = new Set<string>();
    const pick: SwitchEv[] = [];
    for (const pass of [0, 1])
      for (const s of info.switches) {
        if (pick.length >= want) break;
        const ww = gun(s.fromSlot) && gun(s.slot) && s.fromSlot !== s.slot;
        const gw = !gun(s.fromSlot) && gun(s.slot);
        if ((pass === 0 && !ww) || (pass === 1 && !gw) || s.t < 3) continue;
        if (players.length && !players.includes(s.p)) continue;
        const key = `${s.p}:${pass}`;
        if (seen.has(key)) continue;
        seen.add(key);
        pick.push(s);
      }
    log(
      `switches: ${pick.map((s) => `p${s.p} ${roster[s.p] ?? ''} ${s.fromSlot}→${s.slot} @${s.t.toFixed(3)}`).join(', ')}`,
    );

    log(`parts ${[...PARTS].join(',')}, at most ${FRAMES} frames per seek`);
    // warm: the fpanim files (version 6) rebuild and load on first use
    for (const s of pick) await seek3p(s.t, s.p, 4);
    await page.waitForTimeout(10_000);
    for (const s of pick) await seek3p(s.t, s.p, 4);
    await page.waitForTimeout(3000);

    // phase against the event: 0.05 s steps from −1.2 s to +0.95 s, layer on
    await flagsHook(page, { switch: true, mirrorDamp: true, shield: true, reloadMirror: true });
    await hook(true);
    for (const s of PARTS.has('switch') ? pick : []) {
      const rows: string[] = [];
      let firstHolster: number | undefined;
      let lastDraw: number | undefined;
      const files: string[] = [];
      for (let k = -24; k <= 19; k++) {
        const t = s.t + k * 0.05;
        const h = await seek3p(t, s.p, 6);
        const l = h?.last[String(s.p)];
        if (l && Math.abs(l.t - t) < 0.05 && l.sw) {
          if (l.sw.role === 'holster' && firstHolster === undefined) firstHolster = t;
          if (l.sw.role === 'draw') lastDraw = t;
        }
        rows.push(`  ${(k * 0.05).toFixed(2).padStart(5)} s: ${describe(h, s.p, t)}`);
        if (k % 3 === 0 && k >= -18 && k <= 15) {
          const file = path.join(out, `seq-p${s.p}-${s.t.toFixed(2)}-${String(k + 24).padStart(2, '0')}.png`);
          if (await front(h, s.p, t, file)) files.push(file);
        }
      }
      const sheet = path.join(out, `sheet-switch-p${s.p}-${s.fromSlot}to${s.slot}-${s.t.toFixed(2)}.png`);
      contactSheet(files, sheet);
      log(
        `switch p${s.p} ${roster[s.p] ?? ''} ${s.fromSlot}→${s.slot} event ${s.t.toFixed(3)}: holster from ${firstHolster !== undefined ? (firstHolster - s.t).toFixed(2) : '-'} s, draw to ${lastDraw !== undefined ? (lastDraw - s.t).toFixed(2) : '-'} s; sheet ${path.basename(sheet)} (${files.length} frames, 0.15 s apart from −0.90 s)`,
      );
      log(rows.join('\n'));
      // A/B at the middle of the holster and of the draw
      for (const dt of [-0.35, 0.3]) {
        const parts: string[] = [];
        for (const on of [true, false]) {
          await flagsHook(page, { switch: on });
          const t = s.t + dt;
          const h = await seek3p(t, s.p);
          const file = path.join(
            out,
            `ab-p${s.p}-${s.t.toFixed(2)}-${dt > 0 ? 'draw' : 'holster'}-${on ? 'on' : 'off'}.png`,
          );
          await front(h, s.p, t, file);
          parts.push(`${on ? 'on' : 'off'}: ${describe(h, s.p, t)}`);
        }
        log(`  A/B ${dt > 0 ? '+' : ''}${dt.toFixed(2)} s: ${parts.join(' | ')}`);
      }
      await flagsHook(page, { switch: true });
    }

    // shield: the one-handed sweep, on / off, on aimed standing / crouched frames of each shield player
    for (const p of PARTS.has('shield') ? shieldPlayers : []) {
      const ts: number[] = [];
      for (let t = 6; t < info.duration - 1 && ts.length < 2; t += 2) {
        const l = (await seek3p(t, p, 3))?.last[String(p)];
        if (
          l &&
          Math.abs(l.t - t) < 0.05 &&
          l.shield &&
          !l.sw &&
          l.aim > 0.9 &&
          (l.cat === 'stand' || l.cat === 'crouch') &&
          (!ts.length || t - ts[0] > 10)
        )
          ts.push(t);
      }
      if (!ts.length) log(`shield p${p} ${roster[p] ?? ''}: no aimed standing frame found`);
      for (const t of ts) {
        const parts: string[] = [];
        for (const on of [true, false]) {
          await flagsHook(page, { shield: on });
          const h = await seek3p(t, p);
          await front(h, p, t, path.join(out, `shield-p${p}-${t.toFixed(2)}-${on ? 'on' : 'off'}.png`), -1);
          parts.push(`${on ? 'on' : 'off'}: ${describe(h, p, t)}`);
        }
        log(`shield p${p} ${roster[p] ?? ''} t ${t.toFixed(2)}: ${parts.join(' | ')}`);
      }
      await flagsHook(page, { shield: true });
    }

    // left lean: the damped mirror (on) against the lean-weighted mirror (off), a sequence each
    const leans = (await page.evaluate(() => {
      const c = window.__r6test?.call('playbackControl') as {
        round: () => {
          tracks: ({ view?: { t: Float32Array; lean: Uint8Array; stance: Uint8Array } } | undefined)[];
        } | null;
      };
      const r = c.round();
      const found: { p: number; t: number }[] = [];
      for (let p = 0; p < (r?.tracks.length ?? 0) && found.length < 2; p++) {
        const v = r?.tracks[p]?.view;
        if (!v) continue;
        for (let k = 1; k < v.t.length; k++)
          if (v.t[k] > 4 && v.lean[k] === 1 && v.lean[k - 1] !== 1 && v.stance[k] !== 2) {
            let e = k;
            while (e < v.t.length && v.lean[e] === 1) e++;
            if (e < v.t.length && v.t[e] - v.t[k] >= 0.8) {
              found.push({ p, t: v.t[k] });
              break;
            }
          }
      }
      return found;
    })) as { p: number; t: number }[];
    for (const m of PARTS.has('lean') ? leans : []) {
      for (const on of [true, false]) {
        await flagsHook(page, { mirrorDamp: on });
        const files: string[] = [];
        const rows: string[] = [];
        for (let t = m.t - 0.1; t <= m.t + 0.6 + 1e-6; t += 0.05) {
          const h = await seek3p(t, m.p);
          const file = path.join(
            out,
            `lean-p${m.p}-${m.t.toFixed(2)}-${on ? 'damp' : 'lean'}-${t.toFixed(2)}.png`,
          );
          if (await front(h, m.p, t, file, -1)) files.push(file);
          rows.push(`  ${(t - m.t).toFixed(2)} s: ${describe(h, m.p, t)}`);
        }
        const sheet = path.join(out, `sheet-lean-p${m.p}-${m.t.toFixed(2)}-${on ? 'damp' : 'lean'}.png`);
        contactSheet(files, sheet);
        log(
          `left lean p${m.p} ${roster[m.p] ?? ''} from ${m.t.toFixed(2)} mirror ${on ? 'damped (unit 68)' : 'lean weight (unit 64)'}: sheet ${path.basename(sheet)}\n${rows.join('\n')}`,
        );
      }
      await flagsHook(page, { mirrorDamp: true });
    }

    // a reload during a left lean: mirrored reload on / off
    log(`reloads with a held left lean: ${info.leftReloads.length}`);
    for (const r of PARTS.has('reload') ? info.leftReloads.slice(0, 2) : []) {
      for (const dt of [r.at - r.t, r.at - r.t + 0.3]) {
        const parts: string[] = [];
        for (const on of [true, false]) {
          await flagsHook(page, { reloadMirror: on });
          const t = r.t + dt;
          const h = await seek3p(t, r.p);
          await front(
            h,
            r.p,
            t,
            path.join(out, `reload-left-p${r.p}-${t.toFixed(2)}-${on ? 'mirrored' : 'plain'}.png`),
            -1,
          );
          parts.push(`${on ? 'on' : 'off'}: ${describe(h, r.p, t)}`);
        }
        log(
          `reload in a left lean p${r.p} ${roster[r.p] ?? ''} event ${r.t.toFixed(2)} at ${dt.toFixed(2)} s: ${parts.join(' | ')}`,
        );
      }
      await flagsHook(page, { reloadMirror: true });
    }
    if (!info.leftReloads.length) log('no reload during a left lean in this round');

    // weapon pitch against view pitch per weapon: each player's own aimed frames, 1 s apart
    const who = !PARTS.has('pitch') ? [] : players.length ? players : roster.map((_, i) => i);
    await hook();
    const byWeapon: Record<string, [number, number][]> = {};
    for (const p of who)
      for (let t = 8; t < Math.min(info.duration - 1, 150); t += 3) {
        const h = await seek3p(t, p, 3);
        for (const [k, v] of Object.entries(h?.byWeapon ?? {})) {
          if (!byWeapon[k]) byWeapon[k] = [];
          byWeapon[k].push(...v);
        }
      }
    log('pitch per weapon and stance (frames of every character drawn, the followed one near):');
    for (const [k, s] of Object.entries(byWeapon).sort()) {
      const err = s.map(([a, w]) => w - a);
      const mean = err.reduce((x, y) => x + y, 0) / err.length;
      const mae = err.reduce((x, y) => x + Math.abs(y), 0) / err.length;
      const max = Math.max(...err.map(Math.abs));
      const aims = s.map(([a]) => a);
      log(
        `pitch ${k}: ${s.length} samples, aim ${Math.min(...aims).toFixed(1)}…${Math.max(...aims).toFixed(1)}°, weapon − aim mean ${mean.toFixed(2)}° |mean| ${mae.toFixed(2)}° max ${max.toFixed(2)}°`,
      );
    }

    // per-character cost while playing: locomotion and the aim layer, unit 68 on / off ×2
    const [cs, cd] = (process.env.R6_TP68_COST ?? '40:6').split(':').map(Number);
    const loco = (on?: boolean) =>
      page.evaluate(
        (o) => (window.__r6test?.hooks['characters.animLoco'] as (x: unknown) => unknown)?.(o),
        on,
      ) as Promise<{ enabled: boolean; calls: number; ms: number } | undefined>;
    for (const on of PARTS.has('cost') ? [true, false, true, false] : []) {
      await flagsHook(page, { switch: on, mirrorDamp: on, shield: on, reloadMirror: on });
      await seek3p(cs, pick[0]?.p ?? 0, 6);
      await loco();
      await hook();
      await page.evaluate(() =>
        (window.__r6test?.call('playbackControl') as Record<string, () => void> | undefined)?.play(),
      );
      await page.waitForTimeout(cd * 1000);
      await page.evaluate(() =>
        (window.__r6test?.call('playbackControl') as Record<string, () => void> | undefined)?.pause(),
      );
      const l = await loco();
      const a = await hook();
      const perAim = a?.frames ? a.ms / a.frames : 0;
      log(
        `cost ${on ? 'on ' : 'off'}: loco ${l?.calls} calls ${l?.ms.toFixed(1)} ms, aim ${a?.frames} frames ${a?.ms.toFixed(1)} ms (holster ${a?.holster} draw ${a?.draw} shield ${a?.shield} mirrored ${a?.mirrored}) → aim layer ${(perAim * 1000).toFixed(1)} µs per character frame (${(perAim * 10).toFixed(3)} ms per 10 characters)`,
      );
    }
    await flagsHook(page, { switch: true, mirrorDamp: true, shield: true, reloadMirror: true });
    expect(pick.length).toBeGreaterThan(0);
  } finally {
    await app.close();
  }
});
