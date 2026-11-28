/** Which materials cause floor offsets and kill-LOS blocks (per map), with shader info from the forge. */
import fs from 'node:fs';
import path from 'node:path';
import { parseRound } from '@r6/rec-parser';
import type { KillEvent } from '@r6/shared';
import { calibratedPose, feetAt } from './fpv-accuracy';
import { MapRaycaster, type Vec3 } from './mapRaycaster';

const [sceneRoot, replayDir, ...specs] = process.argv.slice(2);
const floorBy = new Map<string, number>();
const losBy = new Map<string, number>();
for (const spec of specs) {
  const [folder, worldId] = spec.split(':');
  const map = MapRaycaster.load(path.join(sceneRoot, worldId));
  const dir = path.join(replayDir, folder);
  for (const f of fs
    .readdirSync(dir)
    .filter((x) => /-R\d+\.rec$/.test(x))
    .sort()) {
    const round = await parseRound(path.join(dir, f));
    for (const tr of round.tracks)
      for (let k = 0; k < tr.t.length; k += 15) {
        const p = feetAt(tr, tr.t[k]);
        if (!p) continue;
        const hit = map.raycast([p[0], p[1], p[2] + 1], [0, 0, -1], 2.5);
        if (hit && Math.abs(1 - hit.distance) > 0.05) {
          const key = `${map.manifest.name}:${hit.material?.uid}${hit.material?.albedo === undefined ? '(bare)' : ''}`;
          floorBy.set(key, (floorBy.get(key) ?? 0) + 1);
        }
      }
    const by = new Map(round.tracks.map((t) => [t.playerIndex, t]));
    for (const e of round.events) {
      if (e.kind !== 'kill') continue;
      const k = e as KillEvent;
      if (k.killer === undefined || k.killer === k.victim) continue;
      const kt = by.get(k.killer);
      const vt = by.get(k.victim);
      if (!kt || !vt) continue;
      const ps = calibratedPose(round, kt, k.t);
      const vp = feetAt(vt, k.t);
      if (!ps || !vp) continue;
      const tgt: Vec3 = [vp[0], vp[1], vp[2] + 1.35];
      const d: Vec3 = [tgt[0] - ps.eye[0], tgt[1] - ps.eye[1], tgt[2] - ps.eye[2]];
      const dist = Math.hypot(...d);
      if (dist < 1) continue;
      const hit = map.raycast(ps.eye, d, dist - 0.3, { opaqueOnly: true });
      if (hit) {
        const key = `${map.manifest.name}:${hit.kind}:${hit.material?.uid}${hit.material?.albedo === undefined ? '(bare)' : ''}`;
        losBy.set(key, (losBy.get(key) ?? 0) + 1);
      }
    }
  }
}
console.log('floor offsets > 5 cm by material:');
for (const [k, v] of [...floorBy].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log('  ', v, k);
console.log('kill LOS blockers by material:');
for (const [k, v] of [...losBy].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log('  ', v, k);
