/**
 * Procedural grip for GLB hands. Animations are not decodable, so skinned hands would stay in their bind
 * pose (flat, open palms sticking out past the weapon). Every character holds a weapon, so finger chains
 * get a fixed grip curl: each knuckle rotates the rest of its finger towards the palm, in bind space.
 *
 * The palm side comes from the bind geometry: the normal of the (index knuckle, pinky knuckle) plane
 * through the wrist, signed by the side the fingers already bow to and the thumb sits on.
 * Trigger hand (right): index finger resting on the trigger, the rest wrapped round the grip. Support
 * hand (left): all fingers wrapped round the handguard.
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';

type Side = 'Left' | 'Right';
type Finger = 'Index' | 'Middle' | 'Ring' | 'Pinky' | 'Thumb';
const FINGERS: Finger[] = ['Index', 'Middle', 'Ring', 'Pinky', 'Thumb'];

/** Curl per knuckle (degrees: joints 1, 2, 3). */
export const GRIP_CURL: Record<Side, Record<Finger, [number, number, number]>> = {
  Right: {
    Index: [16, 28, 16],
    Middle: [66, 78, 48],
    Ring: [70, 80, 48],
    Pinky: [72, 78, 46],
    Thumb: [10, 26, 18],
  },
  Left: {
    Index: [40, 50, 32],
    Middle: [46, 56, 34],
    Ring: [50, 58, 34],
    Pinky: [54, 60, 34],
    Thumb: [10, 22, 14],
  },
};

const JOINT_RE = /(Left|Right)Hand(Index|Middle|Ring|Pinky|Thumb)([123])$/i;
const HAND_RE = /(Left|Right)Hand$/i;

function canonical(s: string): string {
  return s.replace(/^.*[:|]/, '').replace(/^mixamorig_?/i, '');
}

function cap<T extends string>(s: string): T {
  return (s[0].toUpperCase() + s.slice(1).toLowerCase()) as T;
}

/**
 * Bind-space grip transforms by joint index (null = joint not curled). `bind(j)` is joint j's bind
 * position (model frame). Joints are matched by Mixamo-style name; anything missing leaves that finger
 * (or hand) straight. With `parents` (nearest ancestor joint index, -1 none), every other joint below a
 * curled finger joint (unnamed corrective / twist joints the finger skin is also weighted to) moves with
 * its nearest curled ancestor, so the skin does not tear into spikes.
 */
export function gripCurl(
  names: readonly string[],
  bind: (j: number) => Vec3 | undefined,
  parents?: readonly number[],
  curl: Record<Side, Record<Finger, [number, number, number]>> = GRIP_CURL,
): (THREE.Matrix4 | null)[] {
  const out: (THREE.Matrix4 | null)[] = names.map(() => null);
  const at = new Map<string, number>();
  names.forEach((n, j) => {
    const c = canonical(n);
    const m = JOINT_RE.exec(c);
    if (m) at.set(`${cap(m[1])}${cap(m[2])}${m[3]}`, j);
    const h = HAND_RE.exec(c);
    if (h && c.length === h[0].length) at.set(`${cap(h[1])}Hand`, j);
  });
  const v = (key: string): THREE.Vector3 | undefined => {
    const j = at.get(key);
    const p = j === undefined ? undefined : bind(j);
    return p ? new THREE.Vector3(p[0], p[1], p[2]) : undefined;
  };
  for (const side of ['Left', 'Right'] as const) {
    const H = v(`${side}Hand`);
    const I = v(`${side}Index1`);
    const P = v(`${side}Pinky1`);
    const M1 = v(`${side}Middle1`);
    const M2 = v(`${side}Middle2`);
    const M3 = v(`${side}Middle3`);
    const T = v(`${side}Thumb3`) ?? v(`${side}Thumb1`);
    if (!H || !I || !P) continue;
    const palm = new THREE.Vector3().crossVectors(I.clone().sub(H), P.clone().sub(H));
    if (palm.lengthSq() < 1e-12) continue;
    palm.normalize();
    // sign: the fingers' natural bow and the thumb both lie on the palm side
    let vote = 0;
    if (M1 && M2 && M3) {
      const d = M2.clone().sub(M1).normalize();
      const tip = M3.clone().sub(M1);
      vote += palm.dot(tip.sub(d.multiplyScalar(tip.dot(d))));
    }
    if (T) vote += 0.5 * palm.dot(T.clone().sub(H));
    if (vote < 0) palm.negate();
    for (const f of FINGERS) {
      const p = [1, 2, 3].map((k) => v(`${side}${f}${k}`));
      const deg = curl[side][f];
      let acc = new THREE.Matrix4();
      for (let k = 0; k < 3; k++) {
        const pk = p[k];
        if (!pk) break;
        // finger direction at this knuckle (towards the next joint; the last segment reuses the previous)
        const next =
          p[k + 1] ?? (k > 0 ? pk.clone().add(pk.clone().sub(p[k - 1] as THREE.Vector3)) : undefined);
        if (!next) break;
        const dir = next.clone().sub(pk);
        const axis = new THREE.Vector3().crossVectors(dir, palm);
        if (axis.lengthSq() < 1e-12) break;
        axis.normalize();
        const r = new THREE.Matrix4()
          .makeTranslation(pk.x, pk.y, pk.z)
          .multiply(new THREE.Matrix4().makeRotationAxis(axis, THREE.MathUtils.degToRad(deg[k])))
          .multiply(new THREE.Matrix4().makeTranslation(-pk.x, -pk.y, -pk.z));
        acc = acc.clone().multiply(r);
        const j = at.get(`${side}${f}${k + 1}`);
        if (j !== undefined) out[j] = acc.clone();
      }
    }
  }
  if (parents) {
    const named = out.map(Boolean);
    for (let j = 0; j < out.length; j++) {
      if (named[j]) continue;
      for (let p = parents[j], guard = 0; p >= 0 && guard < 64; p = parents[p] ?? -1, guard++)
        if (named[p]) {
          out[j] = out[p];
          break;
        }
    }
  }
  return out;
}
