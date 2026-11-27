/**
 * "Ghost map" fallback when no MapScene is available (missing assets, empty scene, load failure):
 * a ground grid plus the round's pawn-position cloud coloured by height, which outlines floors, stairs
 * and walkable rooms well enough to follow the action. Replay frame (child of ctx.world).
 */
import type { RoundData } from '@r6/shared';
import * as THREE from 'three';

const LOW = new THREE.Color(0x2f7bff);
const HIGH = new THREE.Color(0xffb02e);

export interface GhostInfo {
  points: number;
  bounds: THREE.Box3;
}

/** Sample every player's position track (≥ `minGap` s apart) into a flat xyz array. */
export function pawnCloud(round: RoundData | null, minGap = 0.25, cap = 120_000): Float32Array {
  if (!round) return new Float32Array(0);
  const out: number[] = [];
  for (const tr of round.tracks ?? []) {
    const t = tr.t;
    const p = tr.pos;
    if (!t || !p) continue;
    let last = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < t.length && out.length < cap * 3; i++) {
      if (t[i] - last < minGap) continue;
      const x = p[i * 3];
      const y = p[i * 3 + 1];
      const z = p[i * 3 + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      last = t[i];
      out.push(x, y, z);
    }
  }
  return Float32Array.from(out);
}

export function buildGhost(round: RoundData | null): {
  group: THREE.Group;
  info: GhostInfo;
  dispose(): void;
} {
  const group = new THREE.Group();
  group.name = 'ghost-map';
  const pts = pawnCloud(round);
  const bounds = new THREE.Box3();
  for (let i = 0; i < pts.length; i += 3)
    bounds.expandByPoint(new THREE.Vector3(pts[i], pts[i + 1], pts[i + 2]));
  const centre = bounds.isEmpty() ? new THREE.Vector3() : bounds.getCenter(new THREE.Vector3());
  const zMin = bounds.isEmpty() ? 0 : bounds.min.z;
  const zMax = bounds.isEmpty() ? 1 : Math.max(bounds.max.z, zMin + 1);

  // grid in the replay XY plane at the lowest pawn height, centred on the cloud
  const span = bounds.isEmpty()
    ? 200
    : Math.ceil(Math.max(120, bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y) / 20) * 20 + 40;
  const grid = new THREE.GridHelper(span, span / 2, 0x3a4458, 0x1c2332);
  grid.rotation.x = Math.PI / 2; // XZ → replay XY
  grid.position.set(Math.round(centre.x / 2) * 2, Math.round(centre.y / 2) * 2, zMin - 0.05);
  grid.name = 'ghost-grid';
  const gm = grid.material as THREE.LineBasicMaterial;
  gm.transparent = true;
  gm.opacity = 0.7;
  gm.depthWrite = false;
  grid.raycast = () => {};
  group.add(grid);

  let cloud: THREE.Points | null = null;
  if (pts.length) {
    const colors = new Float32Array(pts.length);
    const c = new THREE.Color();
    for (let i = 0; i < pts.length; i += 3) {
      c.lerpColors(LOW, HIGH, THREE.MathUtils.clamp((pts[i + 2] - zMin) / (zMax - zMin), 0, 1));
      colors[i] = c.r;
      colors[i + 1] = c.g;
      colors[i + 2] = c.b;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const m = new THREE.PointsMaterial({
      size: 3,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      fog: false,
    });
    cloud = new THREE.Points(g, m);
    cloud.name = 'ghost-cloud';
    cloud.raycast = () => {};
    group.add(cloud);
  }
  return {
    group,
    info: { points: pts.length / 3, bounds },
    dispose() {
      grid.geometry.dispose();
      gm.dispose();
      if (cloud) {
        cloud.geometry.dispose();
        (cloud.material as THREE.Material).dispose();
      }
    },
  };
}
