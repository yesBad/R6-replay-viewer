/**
 * Local light pool (unit 38): picks the N map lights that matter most for the current view and writes
 * them into the shared `lightingUniforms` arrays (view-space position / direction, colour × intensity,
 * clip box). Importance = intensity / distance² for lights whose range sphere intersects the frustum.
 * Lights entering the pool fade in over ~¼ s so swaps do not pop.
 *
 * Intensity: the forge stores luminous flux (lm). Point and spot lights both use I = Φ / 4π (cd), the
 * Frostbite convention (a spot's cone does not change its brightness), times the rig's lamp scale.
 * Colour (unit 47): the stored colour scales the power as is (`rawColor`, the engine's convention: the
 * GI bake matches it and dim colours such as (0.12, 0.02, 0.03) at 1,000 lm exist), so a saturated lamp
 * emits Φ · lum(colour). Unit 38 normalised every colour to unit luminance (`rawColor: false`), which
 * made a 1,600 lm blue lamp 5.9× bluer than the game.
 */
import type { MapLight, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { lightingUniforms } from './lightingShader';

export interface PoolStats {
  /** Realtime lights on the map. */
  total: number;
  /** Lights whose range sphere is in view this frame. */
  candidates: number;
  /** Lights written to the shader this frame. */
  active: number;
}

interface PoolLight {
  pos: THREE.Vector3;
  dir: THREE.Vector3 | null;
  /** rgb with unit luminance × Φ/4π. */
  color: THREE.Color;
  intensity: number;
  range: number;
  sourceRadius: number;
  cosOuter: number;
  cosInner: number;
  min: THREE.Vector3;
  max: THREE.Vector3;
  fade: number;
  score: number;
  picked: boolean;
}

const BIG = 1e6;

function toPool(l: MapLight, rawColor: boolean): PoolLight {
  const [r, g, b] = l.color;
  const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const color = L > 1e-6 ? new THREE.Color(r / L, g / L, b / L) : new THREE.Color(1, 1, 1);
  // unit-luminance colour × luminous intensity: raw = Φ·lum(colour) / 4π, normalised = Φ / 4π
  const intensity = (Math.max(0, l.lumens) / (4 * Math.PI)) * (rawColor ? Math.max(0, L) : 1);
  // the forge's range is the artists' cut-off; fall back to where E drops under 0.02 lx
  const range = l.range > 0 ? l.range : Math.sqrt(intensity / 0.02);
  const spot = l.type === 'spot' && !!l.dir;
  const outer = spot ? Math.min(Math.PI / 2, l.outerCone ?? Math.PI / 4) : Math.PI;
  const inner = spot ? Math.min(outer, l.innerCone ?? outer * 0.8) : Math.PI;
  return {
    pos: new THREE.Vector3(l.pos[0], l.pos[1], l.pos[2]),
    dir: spot && l.dir ? new THREE.Vector3(l.dir[0], l.dir[1], l.dir[2]).normalize() : null,
    color,
    intensity,
    range: Math.max(0.5, range),
    // near-field clamp: fixtures hide the bulb, so irradiance never exceeds I / 0.3²
    sourceRadius: Math.max(0.3, l.sourceRadius || 0),
    cosOuter: Math.cos(outer),
    cosInner: Math.max(Math.cos(outer) + 1e-3, Math.cos(inner)),
    min: l.clip ? new THREE.Vector3(...l.clip.min) : new THREE.Vector3(-BIG, -BIG, -BIG),
    max: l.clip ? new THREE.Vector3(...l.clip.max) : new THREE.Vector3(BIG, BIG, BIG),
    fade: 0,
    score: 0,
    picked: false,
  };
}

export class LightPool {
  stats: PoolStats = { total: 0, candidates: 0, active: 0 };
  private lights: PoolLight[] = [];
  private frustum = new THREE.Frustum();
  private m = new THREE.Matrix4();
  private toView = new THREE.Matrix4();
  private sphere = new THREE.Sphere();
  private v = new THREE.Vector3();
  private order: PoolLight[] = [];
  private lastT = performance.now();

  /** `rawColor`: the stored colour scales the power (engine convention); false = unit-luminance colours. */
  setLights(lights: readonly MapLight[], rawColor = true): void {
    this.lights = lights.filter((l) => l.lumens > 0).map((l) => toPool(l, rawColor));
    this.stats = { total: this.lights.length, candidates: 0, active: 0 };
    lightingUniforms.r6LightCount.value = 0;
  }

  /**
   * Select up to `n` lights for `camera` (`cam` = camera position, replay frame) and upload them.
   * `scale` converts candela to scene units (lamp scale × adaptation).
   */
  update(
    camera: THREE.Camera,
    world: THREE.Object3D,
    cam: Readonly<Vec3>,
    n: number,
    scale: number,
    clip = true,
  ): void {
    const now = performance.now();
    const dt = Math.min(0.25, (now - this.lastT) / 1000);
    this.lastT = now;
    const u = lightingUniforms;
    if (n <= 0 || !this.lights.length) {
      u.r6LightCount.value = 0;
      this.stats.candidates = this.stats.active = 0;
      return;
    }
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    // frustum in the replay frame: projection × view × world
    this.m.multiplyMatrices((camera as THREE.PerspectiveCamera).projectionMatrix, camera.matrixWorldInverse);
    this.m.multiply(world.matrixWorld);
    this.frustum.setFromProjectionMatrix(this.m);
    this.toView.multiplyMatrices(camera.matrixWorldInverse, world.matrixWorld);
    const order = this.order;
    order.length = 0;
    for (const l of this.lights) {
      l.picked = false;
      this.sphere.center.copy(l.pos);
      this.sphere.radius = l.range;
      if (!this.frustum.intersectsSphere(this.sphere)) {
        l.score = 0;
        continue;
      }
      const dx = l.pos.x - cam[0];
      const dy = l.pos.y - cam[1];
      const dz = ortho ? 0 : l.pos.z - cam[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      // inside its range the light lights the camera's surroundings: favour it strongly
      l.score = (l.intensity / Math.max(1, d2)) * (d2 < l.range * l.range ? 4 : 1);
      order.push(l);
    }
    this.stats.candidates = order.length;
    order.sort((a, b) => b.score - a.score);
    const count = Math.min(n, order.length);
    for (let i = 0; i < count; i++) order[i].picked = true;
    const rate = dt * 4;
    for (const l of this.lights) l.fade = l.picked ? Math.min(1, l.fade + rate) : 0;
    for (let i = 0; i < count; i++) {
      const l = order[i];
      const p = this.v.copy(l.pos).applyMatrix4(this.toView);
      u.r6LightPos.value[i].set(p.x, p.y, p.z, l.range);
      const k = l.intensity * scale * l.fade;
      u.r6LightColor.value[i].set(l.color.r * k, l.color.g * k, l.color.b * k, l.sourceRadius);
      if (l.dir) {
        const d = this.v.copy(l.dir).transformDirection(this.toView);
        u.r6LightDir.value[i].set(d.x, d.y, d.z, l.cosOuter);
      } else u.r6LightDir.value[i].set(0, 0, -1, -2);
      if (clip) {
        u.r6LightMin.value[i].set(l.min.x, l.min.y, l.min.z, l.cosInner);
        u.r6LightMax.value[i].set(l.max.x, l.max.y, l.max.z, 0);
      } else {
        u.r6LightMin.value[i].set(-BIG, -BIG, -BIG, l.cosInner);
        u.r6LightMax.value[i].set(BIG, BIG, BIG, 0);
      }
    }
    u.r6LightCount.value = count;
    this.stats.active = count;
  }

  /**
   * Lamp illuminance around `cam` (replay frame, lux-like: cd / m²) for the unmetered exposure estimate:
   * every light whose range and clip box hold the camera, at the distance of the surfaces it lights
   * (at least 2 m), with the shader's range window. Lamps are not in the GI, so the probes alone miss them.
   */
  lampIlluminance(cam: Readonly<Vec3>): number {
    let e = 0;
    for (const l of this.lights) {
      const dx = l.pos.x - cam[0];
      const dy = l.pos.y - cam[1];
      const dz = l.pos.z - cam[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      const r2 = l.range * l.range;
      if (d2 >= r2) continue;
      const pad = 0.5;
      if (
        cam[0] < l.min.x - pad ||
        cam[1] < l.min.y - pad ||
        cam[2] < l.min.z - pad ||
        cam[0] > l.max.x + pad ||
        cam[1] > l.max.y + pad ||
        cam[2] > l.max.z + pad
      )
        continue;
      const w = 1 - (d2 / r2) ** 2;
      e += (l.intensity * w * w) / Math.max(4, d2);
    }
    return e;
  }
}
