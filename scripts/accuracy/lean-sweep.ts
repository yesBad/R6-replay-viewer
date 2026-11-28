/**
 * Lean eye-offset calibration (lateral × vertical) from the real maps: for kills where the killer is
 * leaning, per candidate offset, the share of kills with a clear eye → victim ray (opaque static/prop
 * geometry only) and the median aim error over short-range kills (where the offset matters).
 *   bun scripts/accuracy/lean-sweep.ts <mapsceneRoot> <MatchReplay dir> <folder:worldId>...
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseRound } from '@r6/rec-parser';
import type { KillEvent } from '@r6/shared';
import { quatForward } from '@r6/shared';
import { feetAt } from './fpv-accuracy';
import { MapRaycaster, type Vec3 } from './mapRaycaster';

const [sceneRoot, replayDir, ...specs] = process.argv.slice(2);
const H: Vec3 = [1.64, 1.23, 0.66];
const LAT = [0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5];
const DROP = [0, 0.05, 0.1, 0.15];
const li = (ts: Float32Array, t: number) => {
  let lo = 0;
  let hi = ts.length - 1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (ts[m] <= t) lo = m;
    else hi = m - 1;
  }
  return lo;
};
const deg = (a: Vec3, b: Vec3) => {
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (Math.hypot(...a) * Math.hypot(...b) || 1);
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
};
interface Cell {
  clear: number;
  n: number;
  angles: number[];
}
const grid: Record<string, Cell[][]> = {};
for (const spec of specs) {
  const [folder, worldId] = spec.split(':');
  const map = MapRaycaster.load(path.join(sceneRoot, worldId));
  const dir = path.join(replayDir, folder);
  for (const f of fs
    .readdirSync(dir)
    .filter((x) => /-R\d+\.rec$/.test(x))
    .sort()) {
    const round = await parseRound(path.join(dir, f));
    const by = new Map(round.tracks.map((t) => [t.playerIndex, t]));
    for (const e of round.events) {
      if (e.kind !== 'kill') continue;
      const k = e as KillEvent;
      if (k.killer === undefined || k.killer === k.victim) continue;
      const kt = by.get(k.killer);
      const vt = by.get(k.victim);
      if (!kt?.view?.t.length || !vt) continue;
      const p = feetAt(kt, k.t);
      const vp = feetAt(vt, k.t);
      if (!p || !vp) continue;
      const i = li(kt.view.t, k.t);
      const lean = kt.view.lean[i];
      const st = Math.min(2, kt.view.stance[i]);
      if (lean === 0 || st === 2) continue;
      const side = lean === 1 ? -1 : 1;
      const key = `${lean === 1 ? 'left' : 'right'}/${st === 0 ? 'stand' : 'crouch'}`;
      const fw = quatForward([
        kt.view.q[i * 4],
        kt.view.q[i * 4 + 1],
        kt.view.q[i * 4 + 2],
        kt.view.q[i * 4 + 3],
      ]) as Vec3;
      const fh = Math.hypot(fw[0], fw[1]) || 1;
      const r: Vec3 = [fw[1] / fh, -fw[0] / fh, 0];
      const vs = vt.view?.t.length ? Math.min(2, vt.view.stance[li(vt.view.t, k.t)]) : 0;
      const tgt: Vec3 = [vp[0], vp[1], vp[2] + (k.headshot ? H[vs] + 0.05 : H[vs] * (1.354 / 1.641))];
      const hd = Math.hypot(vp[0] - p[0], vp[1] - p[1]);
      if (!(hd > 1 && hd < 80)) continue;
      grid[key] ??= LAT.map(() => DROP.map(() => ({ clear: 0, n: 0, angles: [] })));
      LAT.forEach((lat, a) => {
        DROP.forEach((drop, b) => {
          const o = side * lat;
          const eye: Vec3 = [p[0] + r[0] * o, p[1] + r[1] * o, p[2] + H[st] - drop];
          const d: Vec3 = [tgt[0] - eye[0], tgt[1] - eye[1], tgt[2] - eye[2]];
          const dist = Math.hypot(...d);
          const hit = map.raycast(eye, d, dist - 0.3, {
            opaqueOnly: true,
            kind: (x) => x === 'static' || x === 'prop',
          });
          const c = grid[key][a][b];
          c.n++;
          if (!hit) c.clear++;
          if (hd < 10) c.angles.push(deg(fw, d));
        });
      });
    }
  }
}
const med = (xs: number[]) => {
  const s = [...xs].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : Number.NaN;
};
for (const key of Object.keys(grid).sort()) {
  const g = grid[key];
  console.log(
    `\n${key}: n=${g[0][0].n} short=${g[0][0].angles.length}   cells = LOS clear / aim p50 (short range)`,
  );
  console.log('latdrop ', DROP.map((d) => d.toFixed(2).padStart(12)).join(''));
  LAT.forEach((lat, a) => {
    console.log(
      lat.toFixed(2).padStart(8),
      g[a].map((c) => `${c.clear}/${med(c.angles).toFixed(2)}`.padStart(12)).join(''),
    );
  });
}
