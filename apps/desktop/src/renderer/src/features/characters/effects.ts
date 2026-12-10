/**
 * Overlay effects in the replay frame:
 *   - aim indicators (Y11S4): ray from each operator's eye along the view to the first map hit (throttled
 *     raycasts, cached per replay time), a dot at the hit and a 3 m translucent cone; brightens on shots
 *   - kill lines: killer eye → victim chest/head at the kill time, fading over KILL_LINE_S
 *   - name tags: constant-pixel-size sprites above heads, drawn through walls (like the caster view)
 * Lines are LineSegments2 (screen-space width, clipping-plane aware).
 */
import type { Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { RENDER_ORDER } from './materials';
import { clamp, qrot, smoothstep } from './math3';
import { dotTexture, drawTag, TAG_H, TAG_W, type TagContent } from './textures';

export const AIM_MAX_DIST = 60;
export const AIM_CONE_LEN = 3;
export const KILL_LINE_S = 3;

/** Sprite scale giving `px` screen pixels with sizeAttenuation = false (perspective or ortho). */
export function pixelScale(px: number, camera: THREE.Camera, viewportH: number): number {
  const p11 = camera.projectionMatrix.elements[5] || 1;
  return (2 * px) / (Math.max(1, viewportH) * p11);
}

class Segments {
  readonly line: LineSegments2;
  readonly geo: LineSegmentsGeometry;
  readonly mat: LineMaterial;
  private pos: Float32Array;
  private col: Float32Array;
  count = 0;

  constructor(
    private readonly max: number,
    width: number,
    opacity: number,
  ) {
    this.geo = new LineSegmentsGeometry();
    this.pos = new Float32Array(max * 6);
    this.col = new Float32Array(max * 6);
    this.geo.setPositions(this.pos);
    this.geo.setColors(this.col);
    this.mat = new LineMaterial({
      linewidth: width,
      vertexColors: true,
      transparent: true,
      opacity,
      depthWrite: false,
      worldUnits: false,
    });
    this.line = new LineSegments2(this.geo, this.mat);
    this.line.frustumCulled = false;
    this.line.renderOrder = 3;
  }

  begin() {
    this.count = 0;
  }

  push(a: Readonly<Vec3>, b: Readonly<Vec3>, ca: THREE.Color, cb: THREE.Color) {
    if (this.count >= this.max) return;
    const k = this.count * 6;
    this.pos.set([a[0], a[1], a[2], b[0], b[1], b[2]], k);
    this.col.set([ca.r, ca.g, ca.b, cb.r, cb.g, cb.b], k);
    this.count++;
  }

  end(width: number, height: number) {
    const ps = this.geo.attributes.instanceStart as THREE.InterleavedBufferAttribute;
    const cs = this.geo.attributes.instanceColorStart as THREE.InterleavedBufferAttribute;
    (ps.data.array as Float32Array).set(this.pos);
    (cs.data.array as Float32Array).set(this.col);
    ps.data.needsUpdate = true;
    cs.data.needsUpdate = true;
    this.geo.instanceCount = this.count;
    this.line.visible = this.count > 0;
    this.mat.resolution.set(width, height);
  }

  dispose() {
    this.geo.dispose();
    this.mat.dispose();
  }
}

export interface AimEntry {
  index: number;
  eye: Vec3;
  /** View orientation (replay frame). */
  q: [number, number, number, number];
  color: THREE.Color;
  /** 0..1 shot flash. */
  shot: number;
}

interface HitCache {
  t: number;
  dist: number;
  hit: boolean;
  valid: boolean;
}

export class AimIndicators {
  readonly group = new THREE.Group();
  private rays: Segments;
  private cones: THREE.Mesh[] = [];
  private dots: THREE.Sprite[] = [];
  private cache: HitCache[] = [];
  private coneGeo: THREE.ConeGeometry;
  private rr = 0;
  visibleCount = 0;

  constructor(private readonly n: number) {
    this.group.name = 'aim-indicators';
    this.rays = new Segments(n, 1.6, 0.85);
    this.group.add(this.rays.line);
    this.coneGeo = new THREE.ConeGeometry(0.32, AIM_CONE_LEN, 24, 1, true);
    this.coneGeo.rotateX(Math.PI); // apex at −h/2 …
    this.coneGeo.translate(0, AIM_CONE_LEN / 2, 0); // … → apex at the eye, base 3 m ahead (+Y)
    for (let i = 0; i < n; i++) {
      const cone = new THREE.Mesh(
        this.coneGeo,
        new THREE.MeshBasicMaterial({
          transparent: true,
          opacity: 0.1,
          depthWrite: false,
          side: THREE.DoubleSide,
          forceSinglePass: true, // additive: order-free, one pass (no per-draw program look-ups)
          blending: THREE.AdditiveBlending,
          toneMapped: false,
        }),
      );
      cone.renderOrder = 3;
      cone.visible = false;
      const dot = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: dotTexture(),
          sizeAttenuation: false,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      dot.renderOrder = 4;
      dot.visible = false;
      this.cones.push(cone);
      this.dots.push(dot);
      this.cache.push({ t: Number.NaN, dist: AIM_MAX_DIST, hit: false, valid: false });
      this.group.add(cone, dot);
    }
  }

  invalidate(): void {
    for (const c of this.cache) c.valid = false;
  }

  /**
   * `raycast` = ctx.raycast. Each player's hit is refreshed when replay time moved > 0.1 s since the last
   * cast (round-robin, ≤ 3 casts/frame), so paused frames are stable and cheap.
   */
  update(
    entries: AimEntry[],
    t: number,
    raycast: (o: Vec3, d: Vec3, max: number) => { distance: number } | null,
    camera: THREE.Camera,
    size: { width: number; height: number },
  ): void {
    this.rays.begin();
    const seen = new Set<number>();
    let casts = 0;
    const n = entries.length;
    for (let k = 0; k < n; k++) {
      const e = entries[(k + this.rr) % n];
      const c = this.cache[e.index];
      if (!c) continue;
      if ((!c.valid || Math.abs(c.t - t) > 0.1) && casts < 3) {
        casts++;
        const dir = qrot(e.q, [0, 1, 0]);
        const hit = raycast(e.eye, dir, AIM_MAX_DIST);
        c.dist = hit ? Math.max(0.05, hit.distance) : AIM_MAX_DIST;
        c.hit = !!hit;
        c.t = t;
        c.valid = true;
      }
    }
    this.rr = n ? (this.rr + 1) % n : 0;
    const dotScale = pixelScale(7, camera, size.height);
    for (const e of entries) {
      const c = this.cache[e.index];
      const cone = this.cones[e.index];
      const dot = this.dots[e.index];
      if (!c || !cone || !dot) continue;
      seen.add(e.index);
      const dir = qrot(e.q, [0, 1, 0]);
      const dist = c.valid ? c.dist : AIM_MAX_DIST;
      const end: Vec3 = [e.eye[0] + dir[0] * dist, e.eye[1] + dir[1] * dist, e.eye[2] + dir[2] * dist];
      const bright = e.color.clone().lerp(new THREE.Color(1, 1, 1), 0.55 * e.shot);
      const faint = e.color.clone().multiplyScalar(0.55 + 0.45 * e.shot);
      this.rays.push(e.eye, end, bright, faint);
      cone.visible = true;
      cone.position.set(e.eye[0], e.eye[1], e.eye[2]);
      cone.quaternion.set(e.q[0], e.q[1], e.q[2], e.q[3]);
      const cl = Math.min(1, dist / AIM_CONE_LEN);
      cone.scale.set(cl, cl, cl);
      const cm = cone.material as THREE.MeshBasicMaterial;
      cm.color.copy(e.color);
      cm.opacity = 0.1 + 0.12 * e.shot;
      dot.visible = c.valid && c.hit;
      if (dot.visible) {
        const back = Math.max(0, dist - 0.03);
        dot.position.set(e.eye[0] + dir[0] * back, e.eye[1] + dir[1] * back, e.eye[2] + dir[2] * back);
        const s = dotScale * (1 + 0.6 * e.shot);
        dot.scale.set(s, s, s);
        (dot.material as THREE.SpriteMaterial).color.copy(bright);
      }
    }
    for (let i = 0; i < this.n; i++) {
      if (seen.has(i)) continue;
      this.cones[i].visible = false;
      this.dots[i].visible = false;
    }
    this.visibleCount = seen.size;
    this.rays.end(size.width, size.height);
  }

  hide(): void {
    this.rays.begin();
    this.rays.end(1, 1);
    for (const c of this.cones) c.visible = false;
    for (const d of this.dots) d.visible = false;
    this.visibleCount = 0;
  }

  dispose(): void {
    this.rays.dispose();
    this.coneGeo.dispose();
    for (const c of this.cones) (c.material as THREE.Material).dispose();
    for (const d of this.dots) (d.material as THREE.Material).dispose();
    this.group.clear();
  }
}

export interface KillLine {
  from: Vec3;
  to: Vec3;
  color: THREE.Color;
  age: number;
}

export class KillLines {
  readonly group = new THREE.Group();
  private seg = new Segments(24, 3, 0.95);
  private ends: THREE.Sprite[] = [];
  count = 0;

  constructor() {
    this.group.name = 'kill-lines';
    this.group.add(this.seg.line);
    this.seg.line.renderOrder = 5;
    for (let i = 0; i < 24; i++) {
      const s = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: dotTexture(),
          sizeAttenuation: false,
          transparent: true,
          depthWrite: false,
        }),
      );
      s.visible = false;
      s.renderOrder = 5;
      this.ends.push(s);
      this.group.add(s);
    }
  }

  update(lines: KillLine[], camera: THREE.Camera, size: { width: number; height: number }): void {
    this.seg.begin();
    const sc = pixelScale(9, camera, size.height);
    let i = 0;
    for (const l of lines) {
      if (i >= this.ends.length) break;
      // pulse in, hold, fade out over the last second
      const a = smoothstep(0, 0.12, l.age) * (1 - smoothstep(KILL_LINE_S - 1, KILL_LINE_S, l.age));
      if (a <= 0) continue;
      const c = l.color.clone().multiplyScalar(a);
      const hot = l.color
        .clone()
        .lerp(new THREE.Color(1, 1, 1), 0.5 * (1 - clamp(l.age / 0.4, 0, 1)))
        .multiplyScalar(a);
      this.seg.push(l.from, l.to, hot, c);
      const s = this.ends[i++];
      s.visible = true;
      s.position.set(l.to[0], l.to[1], l.to[2]);
      s.scale.set(sc, sc, sc);
      (s.material as THREE.SpriteMaterial).color.copy(hot);
    }
    this.count = i;
    for (; i < this.ends.length; i++) this.ends[i].visible = false;
    this.seg.end(size.width, size.height);
  }

  hide(): void {
    this.seg.begin();
    this.seg.end(1, 1);
    for (const s of this.ends) s.visible = false;
    this.count = 0;
  }

  dispose(): void {
    this.seg.dispose();
    for (const s of this.ends) (s.material as THREE.Material).dispose();
    this.group.clear();
  }
}

/** Name tag sprite (redrawn only when its content changes). */
export class NameTag {
  readonly sprite: THREE.Sprite;
  private tex: THREE.CanvasTexture | null = null;
  /** What the texture shows (unit 120: compared field by field, no key string built per frame). */
  private shown: TagContent | null = null;

  constructor() {
    this.sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        sizeAttenuation: false,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        toneMapped: false,
      }),
    );
    this.sprite.center.set(0.5, 0);
    this.sprite.renderOrder = RENDER_ORDER.tags;
    this.sprite.visible = false;
    this.sprite.name = 'name-tag';
  }

  set(c: TagContent): void {
    const s = this.shown;
    if (s && s.name === c.name && s.operator === c.operator && s.color === c.color && s.state === c.state)
      return;
    this.shown = { name: c.name, operator: c.operator, color: c.color, state: c.state };
    const tex = drawTag(this.tex, c);
    if (tex && tex !== this.tex) {
      this.tex = tex;
      const m = this.sprite.material as THREE.SpriteMaterial;
      m.map = tex;
      m.needsUpdate = true;
    }
  }

  /** Force a redraw (fonts finished loading). */
  refresh(): void {
    this.shown = null;
  }

  place(at: Vec3, camera: THREE.Camera, viewportH: number, opacity: number): void {
    this.sprite.visible = opacity > 0.01 && !!this.tex;
    if (!this.sprite.visible) return;
    this.sprite.position.set(at[0], at[1], at[2]);
    const h = pixelScale(26, camera, viewportH);
    this.sprite.scale.set((h * TAG_W) / TAG_H, h, 1);
    (this.sprite.material as THREE.SpriteMaterial).opacity = opacity;
  }

  dispose(): void {
    this.tex?.dispose();
    (this.sprite.material as THREE.Material).dispose();
  }
}
