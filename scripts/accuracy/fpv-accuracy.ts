/**
 * First-person accuracy report against the real map (bun scripts/accuracy/fpv-accuracy.ts).
 *
 *   bun scripts/accuracy/fpv-accuracy.ts --scene <mapscene dir> --rounds <a.rec,b.rec|match folder> [--json out.json]
 *
 * Measures, per round and overall:
 *   floor    feet → map floor distance (ray down from feet + 1 m) on alive samples every 0.5 s
 *   los      killer eye → victim target clear of map geometry (static-only and all kinds)
 *   aim      angle between the killer's view ray and eye → victim target at the kill time
 *   eyeClear eye point not inside geometry (ray up from the feet reaches the eye height)
 *
 * The eye/FOV model comes from `--eye` (default: the app camera's `fpvPose` when importable, else the
 * unit 03 calibration), so the same numbers validate the viewer's first-person camera.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRound } from '@r6/rec-parser';
import type { KillEvent, PlayerTrack, RoundData } from '@r6/shared';
import { quatForward } from '@r6/shared';
import { MapRaycaster, type PlacementKind, type Vec3 } from './mapRaycaster';

export interface EyePose {
  eye: Vec3;
  forward: Vec3;
  stance: number;
  lean: number;
  zoom: number;
  fovDeg?: number;
}

/** Pose provider: the replay eye at time t (undefined when the player has no view sample). */
export type PoseFn = (round: RoundData, tr: PlayerTrack, t: number) => EyePose | undefined;

const EYE_HEIGHT: Vec3 = [1.64, 1.23, 0.66];
const LEAN_OFFSET: Vec3 = [0, -0.1, 0.13];
const DEFAULT_GAME_DIR = "C:/Program Files (x86)/Steam/steamapps/common/Tom Clancy's Rainbow Six Siege";
const CHEST_FRACTION = 1.354 / 1.641;
const HEAD_ABOVE_EYE = 0.05;

function lowerIndex(ts: Float32Array, t: number): number {
  let lo = 0;
  let hi = ts.length - 1;
  if (hi < 0 || t < ts[0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function feetAt(tr: PlayerTrack, t: number): Vec3 | undefined {
  const i = lowerIndex(tr.t, t);
  if (i < 0) return undefined;
  const j = Math.min(tr.t.length - 1, i + 1);
  const t0 = tr.t[i];
  const t1 = tr.t[j];
  if (j !== i && t1 - t0 > 1.6) return [tr.pos[i * 3], tr.pos[i * 3 + 1], tr.pos[i * 3 + 2]];
  const a = j === i || t1 <= t0 ? 0 : Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
  return [0, 1, 2].map((k) => tr.pos[i * 3 + k] + (tr.pos[j * 3 + k] - tr.pos[i * 3 + k]) * a) as Vec3;
}

/** Interim pose: unit 03 eye model, held view sample (the app camera replaces this when available). */
export const calibratedPose: PoseFn = (_round, tr, t) => {
  const v = tr.view;
  const p = feetAt(tr, t);
  if (!v?.t.length || !p) return undefined;
  const i = Math.max(0, lowerIndex(v.t, t));
  const q: [number, number, number, number] = [v.q[i * 4], v.q[i * 4 + 1], v.q[i * 4 + 2], v.q[i * 4 + 3]];
  const f = quatForward(q) as Vec3;
  const stance = Math.min(2, v.stance[i]);
  const lean = Math.min(2, v.lean[i]);
  const fh = Math.hypot(f[0], f[1]) || 1;
  const rx = f[1] / fh;
  const ry = -f[0] / fh;
  const lat = LEAN_OFFSET[lean] ?? 0;
  return {
    eye: [p[0] + rx * lat, p[1] + ry * lat, p[2] + EYE_HEIGHT[stance]],
    forward: f,
    stance,
    lean,
    zoom: v.zoom[i],
  };
};

function pct(xs: number[], p: number): number {
  const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return Number.NaN;
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

const deg = (a: Vec3, b: Vec3): number => {
  const la = Math.hypot(...a);
  const lb = Math.hypot(...b);
  const c = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb || 1);
  return (Math.acos(Math.max(-1, Math.min(1, c))) * 180) / Math.PI;
};

function deathTime(round: RoundData, player: number): number {
  let t = Number.POSITIVE_INFINITY;
  for (const e of round.events) {
    if ((e.kind === 'kill' || e.kind === 'death') && (e as KillEvent).victim === player) t = Math.min(t, e.t);
  }
  return t;
}

function present(tr: PlayerTrack, t: number): boolean {
  if (!tr.presence.length) return true;
  return tr.presence.some((s) => t >= s.start && (s.end === undefined || t <= s.end));
}

export interface RoundReport {
  file: string;
  floor: {
    n: number;
    absDz: number[];
    noFloor: number;
    stance: number[];
    missing: [number, number, number, number][];
  };
  eyeClear: { n: number; blocked: number };
  kills: {
    t: number;
    killer: number;
    victim: number;
    headshot: boolean;
    dist: number;
    aim: number;
    aimChest: number;
    losStatic: boolean;
    losAll: boolean;
    blocker?: { kind: PlacementKind; dist: number };
    stance: number;
    lean: number;
    zoom: number;
  }[];
}

export function measureRound(
  round: RoundData,
  map: MapRaycaster,
  pose: PoseFn,
  step = 0.5,
  killsOnly = false,
): RoundReport {
  const rep: RoundReport = {
    file: path.basename(round.file),
    floor: { n: 0, absDz: [], noFloor: 0, stance: [], missing: [] },
    eyeClear: { n: 0, blocked: 0 },
    kills: [],
  };
  // floor / eye clearance: any geometry. Line of sight: opaque surfaces only (glass, decals, alpha-tested
  // fences and foliage are see-through); "static" excludes breakables, whose destruction is not modelled.
  const any = {};
  const losStatic = { opaqueOnly: true, kind: (k: PlacementKind) => k !== 'breakable' };
  const losAll = { opaqueOnly: true };
  const t0 = round.phases?.prepStart ?? 0;
  for (const tr of round.tracks) {
    if (!tr.t.length || killsOnly) continue;
    const dead = deathTime(round, tr.playerIndex);
    const end = Math.min(dead - 0.2, tr.t[tr.t.length - 1]);
    for (let t = Math.max(tr.t[0], t0 ?? 0); t <= end; t += step) {
      if (!present(tr, t)) continue;
      const p = feetAt(tr, t);
      if (!p) continue;
      const hit = map.raycast([p[0], p[1], p[2] + 1], [0, 0, -1], 2.5, any);
      rep.floor.n++;
      if (!hit) {
        rep.floor.noFloor++;
        rep.floor.missing.push([t, p[0], p[1], p[2]]);
      } else rep.floor.absDz.push(Math.abs(1 - hit.distance));
      const ps = pose(round, tr, t);
      if (ps) {
        rep.floor.stance.push(ps.stance);
        // eye clearance: from 0.3 m above the feet up to the eye, nothing in between
        const h = ps.eye[2] - p[2] - 0.3;
        if (h > 0.05) {
          rep.eyeClear.n++;
          const up = map.raycast([ps.eye[0], ps.eye[1], p[2] + 0.3], [0, 0, 1], h, { opaqueOnly: true });
          if (up) rep.eyeClear.blocked++;
        }
      }
    }
  }
  const byIndex = new Map(round.tracks.map((tr) => [tr.playerIndex, tr]));
  for (const e of round.events) {
    if (e.kind !== 'kill') continue;
    const k = e as KillEvent;
    if (k.killer === undefined || k.killer === k.victim) continue;
    const kt = byIndex.get(k.killer);
    const vt = byIndex.get(k.victim);
    if (!kt || !vt) continue;
    const ps = pose(round, kt, k.t);
    const vp = feetAt(vt, k.t);
    if (!ps || !vp) continue;
    const vs = vt.view?.t.length ? Math.min(2, vt.view.stance[Math.max(0, lowerIndex(vt.view.t, k.t))]) : 0;
    const hv = EYE_HEIGHT[vs];
    const chest: Vec3 = [vp[0], vp[1], vp[2] + hv * CHEST_FRACTION];
    const target: Vec3 = k.headshot ? [vp[0], vp[1], vp[2] + hv + HEAD_ABOVE_EYE] : chest;
    const dir: Vec3 = [target[0] - ps.eye[0], target[1] - ps.eye[1], target[2] - ps.eye[2]];
    const dist = Math.hypot(...dir);
    const hd = Math.hypot(vp[0] - ps.eye[0], vp[1] - ps.eye[1]);
    if (!(hd > 0.5 && hd < 80)) continue;
    const far = Math.max(0, dist - 0.3);
    const hitAll = far > 0 ? map.raycast(ps.eye, dir, far, losAll) : undefined;
    const hitStatic = far > 0 ? map.raycast(ps.eye, dir, far, losStatic) : undefined;
    const aimChest = deg(ps.forward, [chest[0] - ps.eye[0], chest[1] - ps.eye[1], chest[2] - ps.eye[2]]);
    rep.kills.push({
      t: k.t,
      killer: k.killer,
      victim: k.victim,
      headshot: k.headshot,
      dist,
      aim: deg(ps.forward, dir),
      aimChest,
      losStatic: !hitStatic,
      losAll: !hitAll,
      blocker: hitAll ? { kind: hitAll.kind, dist: hitAll.distance } : undefined,
      stance: ps.stance,
      lean: ps.lean,
      zoom: ps.zoom,
    });
  }
  return rep;
}

export function summarize(reps: RoundReport[]) {
  const absDz = reps.flatMap((r) => r.floor.absDz);
  const n = reps.reduce((s, r) => s + r.floor.n, 0);
  const noFloor = reps.reduce((s, r) => s + r.floor.noFloor, 0);
  const kills = reps.flatMap((r) => r.kills);
  const eyeN = reps.reduce((s, r) => s + r.eyeClear.n, 0);
  const eyeB = reps.reduce((s, r) => s + r.eyeClear.blocked, 0);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    floor: {
      samples: n,
      noFloorWithin1_5m: r3(noFloor / (n || 1)),
      medianAbsDz: r3(pct(absDz, 0.5)),
      p90AbsDz: r3(pct(absDz, 0.9)),
      within5cm: r3(absDz.filter((x) => x <= 0.05).length / (absDz.length || 1)),
      within15cm: r3(absDz.filter((x) => x <= 0.15).length / (absDz.length || 1)),
    },
    eyeClear: { samples: eyeN, blocked: r3(eyeB / (eyeN || 1)) },
    kills: {
      n: kills.length,
      aimP50: r3(
        pct(
          kills.map((k) => k.aim),
          0.5,
        ),
      ),
      aimP75: r3(
        pct(
          kills.map((k) => k.aim),
          0.75,
        ),
      ),
      aimP90: r3(
        pct(
          kills.map((k) => k.aim),
          0.9,
        ),
      ),
      within2_5deg: r3(kills.filter((k) => k.aim <= 2.5).length / (kills.length || 1)),
      losClearStatic: r3(kills.filter((k) => k.losStatic).length / (kills.length || 1)),
      losClearAll: r3(kills.filter((k) => k.losAll).length / (kills.length || 1)),
    },
  };
}

function roundFiles(spec: string): string[] {
  return spec.split(',').flatMap((s) => {
    const p = s.trim();
    if (fs.existsSync(p) && fs.statSync(p).isDirectory())
      return fs
        .readdirSync(p)
        .filter((f) => /-R\d+\.rec$/i.test(f))
        .sort()
        .map((f) => path.join(p, f));
    return [p];
  });
}

async function loadAppPose(tune?: string): Promise<PoseFn | undefined> {
  try {
    const mod = (await import('./appPose')) as { appPose?: PoseFn; tuneApp?: (j?: string) => void };
    mod.tuneApp?.(tune);
    return mod.appPose;
  } catch (e) {
    console.warn(`appPose unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const corpusRoot = get('--corpus');
  const jobs: { scene: string; rounds: string }[] = [];
  if (corpusRoot) {
    // every test-corpus match whose MapScene is built under <corpusRoot>/<worldId>
    const replays = get('--replays') ?? path.join(process.env.R6_GAME_DIR ?? DEFAULT_GAME_DIR, 'MatchReplay');
    const corpus = JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), '../../docs/research/test-corpus.json'),
        'utf8',
      ),
    ) as {
      matches: { folder: string; worldId: string }[];
    };
    for (const m of corpus.matches) {
      const scene = path.join(corpusRoot, m.worldId);
      if (fs.existsSync(path.join(scene, 'manifest.json')))
        jobs.push({ scene, rounds: path.join(replays, m.folder) });
    }
  } else {
    const scene = get('--scene');
    const rounds = get('--rounds');
    if (scene && rounds) jobs.push({ scene, rounds });
  }
  if (!jobs.length) {
    console.error(
      'usage: (--corpus <mapscene root> [--replays <MatchReplay>] | --scene <dir> --rounds <rec,...|folder>) [--eye app|calibrated] [--json out]',
    );
    process.exit(2);
  }
  const which = get('--eye') ?? 'app';
  const app = which === 'app' ? await loadAppPose(get('--tune')) : undefined;
  const pose = app ?? calibratedPose;
  console.log(`eye model: ${app ? 'app camera (appPose)' : 'unit 03 calibration'}`);
  const reps: RoundReport[] = [];
  for (const job of jobs) {
    const t = performance.now();
    const map = MapRaycaster.load(job.scene);
    console.log(
      `map ${map.manifest.worldId}: ${map.instances.length} instances (${(performance.now() - t).toFixed(0)} ms)`,
    );
    for (const f of roundFiles(job.rounds)) {
      const r0 = performance.now();
      const round = await parseRound(f);
      const rep = measureRound(round, map, pose, 0.5, args.includes('--kills-only'));
      reps.push(rep);
      const s = summarize([rep]);
      console.log(
        `  ${rep.file}: floor med ${s.floor.medianAbsDz} p90 ${s.floor.p90AbsDz} none ${s.floor.noFloorWithin1_5m} | eye blocked ${s.eyeClear.blocked} | kills ${s.kills.n} aim p50 ${s.kills.aimP50} los ${s.kills.losClearStatic}/${s.kills.losClearAll} (${(performance.now() - r0).toFixed(0)} ms)`,
      );
    }
  }
  const all = summarize(reps);
  console.log(JSON.stringify(all, null, 2));
  const out = get('--json');
  if (out) fs.writeFileSync(out, JSON.stringify({ summary: all, rounds: reps }, null, 2));
}

if (import.meta.main) await main();
