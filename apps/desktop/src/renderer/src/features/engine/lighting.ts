/**
 * Siege-like lighting rig: cool hemisphere sky fill + warm low sun with an optional static shadow map
 * (fitted to the map core, refreshed only on demand), gradient sky dome, mild exponential haze, ACES
 * tone mapping (set on the renderer by the Engine). Fog and sky are disabled for orthographic cameras.
 *
 * The shadow map is static (`shadowMap.autoUpdate = false`): the map system re-renders it with every
 * instance visible after a load / quality change. Dynamic objects should not rely on sun shadows.
 */
import { worldToThree } from '@r6/shared';
import * as THREE from 'three';

export const SKY = {
  zenith: new THREE.Color(0x4f6f96),
  horizon: new THREE.Color(0xb9c4cf),
  // below the horizon: distant hazy terrain, not a void (maps without backdrop geometry end abruptly)
  ground: new THREE.Color(0x6b6c66),
  background: new THREE.Color(0x0c0f16),
};

/** Sun direction in the replay frame (towards the sun): elevation 50°, from the south-west. */
export const SUN_DIR_REPLAY: [number, number, number] = (() => {
  const el = THREE.MathUtils.degToRad(50);
  const az = THREE.MathUtils.degToRad(-128);
  return [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)];
})();

const SKY_VS = /* glsl */ `
varying vec3 vDir;
void main() {
	vDir = normalize( ( modelMatrix * vec4( position, 0.0 ) ).xyz );
	gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
	gl_Position.z = gl_Position.w;
}`;

const SKY_FS = /* glsl */ `
uniform vec3 zenith;
uniform vec3 horizon;
uniform vec3 ground;
uniform vec3 sunDir;
varying vec3 vDir;
void main() {
	vec3 d = normalize( vDir );
	float h = d.y;
	vec3 c = h > 0.0 ? mix( horizon, zenith, pow( smoothstep( 0.0, 1.0, h ), 0.55 ) )
		: mix( horizon, ground, smoothstep( 0.0, 0.4, -h ) );
	float s = max( dot( d, sunDir ), 0.0 );
	c += vec3( 1.0, 0.86, 0.66 ) * ( pow( s, 900.0 ) * 6.0 + pow( s, 12.0 ) * 0.18 );
	gl_FragColor = vec4( c, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}`;

export class LightingRig {
  readonly hemi: THREE.HemisphereLight;
  readonly sun: THREE.DirectionalLight;
  readonly fill: THREE.DirectionalLight;
  readonly sky: THREE.Mesh;
  readonly fog: THREE.FogExp2;
  /** Set when the static shadow map must be re-rendered (map system consumes it). */
  shadowPending = true;
  private fogDensity = 0.0026;
  private group = new THREE.Group();

  constructor(
    private scene: THREE.Scene,
    private renderer: THREE.WebGLRenderer,
  ) {
    this.group.name = 'lighting';
    // warm bounce from below keeps ceilings and undersides readable (interiors are mostly indirect light)
    this.hemi = new THREE.HemisphereLight(0xc9d8ee, 0x8a7c6a, 1.5);
    this.sun = new THREE.DirectionalLight(0xffefd9, 2.4);
    this.sun.name = 'sun';
    this.fill = new THREE.DirectionalLight(0xbfd2ff, 0.25); // soft bounce from the opposite side
    const sd = worldToThree(SUN_DIR_REPLAY);
    this.fill.position.set(-sd[0], 0.4, -sd[2]);
    this.group.add(this.hemi, this.sun, this.sun.target, this.fill);
    const sunThree = new THREE.Vector3(...sd).normalize();
    const mat = new THREE.ShaderMaterial({
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      uniforms: {
        zenith: { value: SKY.zenith },
        horizon: { value: SKY.horizon },
        ground: { value: SKY.ground },
        sunDir: { value: sunThree },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), mat);
    this.sky.name = 'sky';
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1000;
    this.sky.raycast = () => {};
    this.group.add(this.sky);
    this.fog = new THREE.FogExp2(SKY.horizon.getHex(), this.fogDensity);
    scene.fog = this.fog;
    scene.background = SKY.background;
    scene.add(this.group);
    this.fitShadow(new THREE.Box3(new THREE.Vector3(-40, -40, -10), new THREE.Vector3(40, 40, 20)));
  }

  /** Enable/size the sun shadow (0 = off). Changing the enabled state recompiles lit programs. */
  setShadows(mapSize: number): void {
    const on = mapSize > 0;
    const sm = this.renderer.shadowMap;
    if (sm.enabled !== on) sm.enabled = on;
    sm.type = THREE.PCFShadowMap;
    sm.autoUpdate = false;
    this.sun.castShadow = on;
    if (on && this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null as never;
    }
    this.shadowPending = true;
  }

  /** Fit the sun's orthographic shadow camera around replay-frame bounds (capped to ~260 m). */
  fitShadow(box: THREE.Box3): void {
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const cap = 260;
    const half = new THREE.Vector3(
      Math.min(size.x, cap) / 2,
      Math.min(size.y, cap) / 2,
      Math.min(size.z, 120) / 2,
    );
    const ct = new THREE.Vector3(...worldToThree([c.x, c.y, c.z]));
    const dir = new THREE.Vector3(...worldToThree(SUN_DIR_REPLAY)).normalize();
    const radius = half.length();
    this.sun.position.copy(ct).addScaledVector(dir, radius + 50);
    this.sun.target.position.copy(ct);
    this.sun.updateMatrixWorld();
    this.sun.target.updateMatrixWorld();
    // project the (capped) box corners into light view space (same basis three's shadow camera uses)
    const lv = new THREE.Matrix4()
      .lookAt(this.sun.position, ct, this.sun.shadow.camera.up)
      .setPosition(this.sun.position)
      .invert();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const p = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      const w = worldToThree([
        c.x + (i & 1 ? half.x : -half.x),
        c.y + (i & 2 ? half.y : -half.y),
        c.z + (i & 4 ? half.z : -half.z),
      ]);
      p.set(w[0], w[1], w[2]).applyMatrix4(lv);
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }
    const cam = this.sun.shadow.camera;
    cam.left = minX - 2;
    cam.right = maxX + 2;
    cam.bottom = minY - 2;
    cam.top = maxY + 2;
    cam.near = Math.max(0.1, -maxZ - 10);
    cam.far = -minZ + 10;
    cam.updateProjectionMatrix();
    const texel = (cam.right - cam.left) / Math.max(512, this.sun.shadow.mapSize.x);
    this.sun.shadow.bias = -0.0002;
    this.sun.shadow.normalBias = Math.min(0.12, texel * 1.6);
    this.shadowPending = true;
  }

  /** Per frame: sky follows the camera; ortho views get no sky or haze. */
  update(camera: THREE.Camera): void {
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    this.sky.visible = !ortho;
    this.fog.density = ortho ? 0 : this.fogDensity;
    camera.getWorldPosition(this.sky.position);
    this.sky.updateMatrixWorld();
  }

  dispose(): void {
    this.scene.remove(this.group);
    if (this.scene.fog === this.fog) this.scene.fog = null;
    this.sky.geometry.dispose();
    (this.sky.material as THREE.Material).dispose();
    this.sun.shadow.map?.dispose();
  }
}

const rigs = new WeakMap<THREE.Scene, LightingRig>();
export function setLightingRig(scene: THREE.Scene, rig: LightingRig | null): void {
  if (rig) rigs.set(scene, rig);
  else rigs.delete(scene);
}
export function getLightingRig(scene: THREE.Scene): LightingRig | undefined {
  return rigs.get(scene);
}
