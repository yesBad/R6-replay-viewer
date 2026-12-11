/**
 * Sight reticles and lens glass (unit 55).
 *
 * Reticle: the game draws it on a small quad inside the sight with its own shader (class 25, no readable
 * source). We draw it collimated — at infinity — like a real red dot / holo / prism scope: on an aperture
 * plane the size of the sight's lens, each fragment looks up the reticle by the ANGLE of its view ray to the
 * sight axis (+Y of the mount frame), so the reticle sits on the axis line through the eye whatever the eye's
 * offset (no parallax drift) and has the size the game quad has at the current eye distance. Rays too far off
 * axis fall outside the texture: from the side (third person, hip fire) no reticle shows, as with real optics.
 *
 * Glass: a faint see-through tint with the lens colour of the game material (opacity is not in the data).
 */
import type { AttachmentLens, AttachmentReticle } from '@r6/shared';
import * as THREE from 'three';
import { adsPolish, adsTuning } from '../characters/adsPolish';
import { recordFallback } from '../diagnostics/fallbacks';

/** Lens opacity (a guess: the materials carry no glass parameters, see attachments.md). */
export const GLASS_OPACITY = 0.1;
/** Reticle brightness multiplier (emissive; not tone mapped, so it reads in the dark). Unit 55's value. */
export const RETICLE_INTENSITY = 1;
/**
 * Unit 56: the reticle's linear intensity in the HDR frame. The post chain applies the map's tone curve
 * (and LUT) to the whole frame, so intensity 1 displays as a dull red. Measured on Outback R02 (holo,
 * exposure 1): the brightest reticle pixel reads 102 / 149 / 188 / 226 at 1 / 4 / 12 / 32, and the bloom
 * halo grows past 12; the game's footage holo ring peaks at 238–255 with no visible halo. 20 sits between
 * (docs/units/56-ads-polish.md). The game's own value is not in the data (shader class 25 has no readable
 * source).
 */
export const RETICLE_DISPLAY_INTENSITY = 20;

const reticleIntensity = (): number =>
  adsPolish.reticle
    ? Number.isFinite(adsTuning.reticleIntensity)
      ? adsTuning.reticleIntensity
      : RETICLE_DISPLAY_INTENSITY
    : RETICLE_INTENSITY;
/** Aperture when the sight has no lens group: this many times the reticle quad. */
const APERTURE_FALLBACK_SCALE = 4;

const VERT = /* glsl */ `
varying vec3 vObj;
void main() {
  vObj = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec2 uSize;
uniform vec3 uColor;
uniform float uCutoff;
uniform float uCoverage;
uniform vec3 uCenter;
uniform vec2 uAxis;
uniform vec2 uMin;
uniform vec2 uOrigin;
uniform vec2 uDu;
uniform vec2 uDv;
uniform vec3 uEye;
varying vec3 vObj;
void main() {
  vec3 r = vObj - uEye;
  // collimated: the reticle point seen along this ray, at the eye's distance from the reticle plane; a ray
  // parallel to the sight axis sees the reticle at the axis point (the sight's aim node, unit 56)
  float d = max(uCenter.y - uEye.y, 0.005);
  vec2 p = uAxis + r.xz / max(r.y, 1e-4) * d;
  vec2 q = p - uMin;
  vec2 uv = uOrigin + uDu * q.x + uDv * q.y;
  // texels per screen pixel (derivatives before any discard)
  vec2 fw = fwidth(uv) * uSize;
  float texel = max(fw.x, fw.y);
  float a = texture2D(uMap, uv).a;
  float alpha;
  if (uCoverage > 0.5) {
    // unit 56: the masks are binary shapes with 6–8 texel lines; minified, the mip average is the pixel's
    // coverage, scaled back by the texel footprint so a line stays at least one pixel wide and opaque
    // (an alpha test at the material cutoff 0.992 dropped the holo ring and the red dot below ~60 px)
    float cov = clamp(a * texel, 0.0, 1.0);
    float edge = uCutoff > 0.0 ? smoothstep(0.5 - 0.5 * fwidth(a), 0.5 + 0.5 * fwidth(a), a) : a;
    alpha = mix(edge, cov, clamp(texel - 1.0, 0.0, 1.0));
  } else {
    alpha = uCutoff > 0.0 ? step(uCutoff, a) : a;
  }
  if (r.y <= 1e-4 || uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || alpha < 0.004) discard;
  gl_FragColor = vec4(uColor, alpha);
}
`;

/**
 * Where the collimated reticle samples its texture for an eye and a point on the aperture (JS mirror of
 * FRAG). `axis`: the sight's aim node (mount frame); a ray parallel to the sight axis sees the reticle at
 * the aim node's x/z. Unit 55 used the quad centre, which put the middle of the 2.5x stadia (not the
 * chevron tip) on the crosshair. Without an aim node the quad centre stays the axis.
 */
export function reticleUv(
  r: Pick<AttachmentReticle, 'center' | 'size' | 'uv'>,
  eye: readonly [number, number, number],
  at: readonly [number, number, number],
  axis?: readonly [number, number, number],
): [number, number] | null {
  const ry = at[1] - eye[1];
  if (ry <= 1e-4) return null;
  const d = Math.max(r.center[1] - eye[1], 0.005);
  const [ax, az] = reticleAxis(r, axis);
  const px = ax + ((at[0] - eye[0]) / ry) * d;
  const pz = az + ((at[2] - eye[2]) / ry) * d;
  const qx = px - (r.center[0] - r.size[0] / 2);
  const qz = pz - (r.center[2] - r.size[1] / 2);
  return [
    r.uv.origin[0] + r.uv.du[0] * qx + r.uv.dv[0] * qz,
    r.uv.origin[1] + r.uv.du[1] * qx + r.uv.dv[1] * qz,
  ];
}

/**
 * JS mirror of FRAG's alpha (unit 56): `a` the filtered mask alpha, `texel` texels per screen pixel, `fwA`
 * the alpha's screen derivative. Coverage shading keeps minified lines opaque; unit 55's path is the plain
 * alpha test at the cutoff.
 */
export function reticleAlpha(a: number, texel: number, cutoff: number, coverage: boolean, fwA = 0): number {
  if (!coverage) return cutoff > 0 ? (a >= cutoff ? 1 : 0) : a;
  const cov = Math.min(1, Math.max(0, a * texel));
  const lo = 0.5 - 0.5 * fwA;
  const hi = 0.5 + 0.5 * fwA;
  const edge = cutoff > 0 ? (hi > lo ? smooth(lo, hi, a) : a >= 0.5 ? 1 : 0) : a;
  const k = Math.min(1, Math.max(0, texel - 1));
  return edge + (cov - edge) * k;
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** The reticle's axis point (x, z in the mount frame): the sight's aim node, else the quad centre. */
export function reticleAxis(
  r: Pick<AttachmentReticle, 'center'>,
  axis?: readonly [number, number, number],
): [number, number] {
  return adsPolish.reticle && axis ? [axis[0], axis[2]] : [r.center[0], r.center[2]];
}

/** Aperture of a reticle: the smallest lens of the sight (the window the eye looks through). */
export function reticleAperture(
  r: Pick<AttachmentReticle, 'size'>,
  lenses: readonly Pick<AttachmentLens, 'size'>[],
): [number, number] {
  let best: [number, number] | undefined;
  for (const l of lenses) if (!best || l.size[0] * l.size[1] < best[0] * best[1]) best = l.size;
  return best
    ? [best[0], best[1]]
    : [r.size[0] * APERTURE_FALLBACK_SCALE, r.size[1] * APERTURE_FALLBACK_SCALE];
}

/** `axis`: the sight's aim node in the mount frame (see `reticleUv`). */
export function createReticleMaterial(
  r: AttachmentReticle,
  map: THREE.Texture,
  axis?: readonly [number, number, number],
): THREE.ShaderMaterial {
  const c = new THREE.Color().setRGB(r.color[0], r.color[1], r.color[2], THREE.LinearSRGBColorSpace);
  const img = map.image as { width?: number; height?: number } | undefined;
  const base = new THREE.Vector3(c.r, c.g, c.b);
  const mat = new THREE.ShaderMaterial({
    name: 'r6-reticle',
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uMap: { value: map },
      uSize: { value: new THREE.Vector2(img?.width ?? 256, img?.height ?? 256) },
      uColor: { value: base.clone().multiplyScalar(reticleIntensity()) },
      uBase: { value: base },
      uCoverage: { value: adsPolish.reticle ? 1 : 0 },
      uCutoff: { value: r.alphaCutoff },
      uCenter: { value: new THREE.Vector3(...r.center) },
      uAxis: { value: new THREE.Vector2(...reticleAxis(r, axis)) },
      uMin: { value: new THREE.Vector2(r.center[0] - r.size[0] / 2, r.center[2] - r.size[1] / 2) },
      uOrigin: { value: new THREE.Vector2(...r.uv.origin) },
      uDu: { value: new THREE.Vector2(...r.uv.du) },
      uDv: { value: new THREE.Vector2(...r.uv.dv) },
      uEye: { value: new THREE.Vector3() },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    toneMapped: false,
  });
  // unit 56: the e2e probe reads the quad size and axis (vmProbe.ts); the A/B switch re-reads the axis
  mat.userData.r6Reticle = { size: r.size, center: r.center, axis };
  return mat;
}

/** Aperture plane (mount frame, normal −Y towards the eye) centred on the reticle. */
export function createAperture(
  r: Pick<AttachmentReticle, 'center'>,
  size: [number, number],
): THREE.BufferGeometry {
  const [cx, cy, cz] = r.center;
  const hx = size[0] / 2;
  const hz = size[1] / 2;
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [cx - hx, cy, cz - hz, cx + hx, cy, cz - hz, cx + hx, cy, cz + hz, cx - hx, cy, cz + hz],
      3,
    ),
  );
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.computeBoundingSphere();
  return g;
}

const invWorld = new THREE.Matrix4();
const eyeWorld = new THREE.Vector3();

/** Mesh hook: the camera position in the reticle mesh's own (mount) frame, every draw. */
export function trackEye(mesh: THREE.Mesh, material: THREE.ShaderMaterial): void {
  mesh.onBeforeRender = (_r, _s, camera) => {
    eyeWorld.setFromMatrixPosition(camera.matrixWorld);
    invWorld.copy(mesh.matrixWorld).invert();
    const u = material.uniforms;
    (u.uEye.value as THREE.Vector3).copy(eyeWorld.applyMatrix4(invWorld));
    // unit 56 A/B switch (e2e): coverage shading and display brightness on / off
    u.uCoverage.value = adsPolish.reticle ? 1 : 0;
    const info = material.userData.r6Reticle as
      | { center: AttachmentReticle['center']; axis?: [number, number, number] }
      | undefined;
    if (info) (u.uAxis.value as THREE.Vector2).set(...reticleAxis(info, info.axis));
    (u.uColor.value as THREE.Vector3).copy(u.uBase.value as THREE.Vector3).multiplyScalar(reticleIntensity());
  };
}

/**
 * Unit 56: the scope tube interior (`optic: 'tube'`, black in the game data, attachments.md) drawn unlit
 * black. As the GLB's lit MeshStandardMaterial it took the scene environment's specular at grazing angles
 * (`scene.environment` overrides a material's envMapIntensity), so a 2.5x tube read as a bright white
 * ring around the eyepiece opening (Villa R06), where the game's is black. Also drawn for the 2.5x A's
 * unflagged grey tube (`isTubeInterior`, compose.ts). One shared instance:
 * holders draw clones of it.
 */
let tube: THREE.MeshBasicMaterial | undefined;
export function tubeMaterial(): THREE.MeshBasicMaterial {
  if (!tube) {
    tube = new THREE.MeshBasicMaterial({ name: 'r6-tube', color: 0x000000, side: THREE.DoubleSide });
    tube.userData.r6 = { optic: 'tube' };
  }
  return tube;
}

export function createGlassMaterial(color: readonly [number, number, number]): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    name: 'r6-lens',
    color: new THREE.Color().setRGB(color[0], color[1], color[2], THREE.LinearSRGBColorSpace),
    transparent: true,
    opacity: GLASS_OPACITY,
    roughness: 0.05,
    metalness: 0,
    depthWrite: false,
    side: THREE.DoubleSide,
    // one pass for both faces (no per-draw program look-ups; see map/materials.ts)
    forceSinglePass: true,
  });
}

const textures = new Map<string, Promise<THREE.Texture | null>>();

/** Reticle mask (PNG, alpha = mask), cached by URL; uv as authored (glTF convention, no flip). */
export function loadReticleTexture(url: string): Promise<THREE.Texture | null> {
  let p = textures.get(url);
  if (!p) {
    p = new THREE.TextureLoader()
      .loadAsync(url)
      .then((t) => {
        t.flipY = false;
        t.colorSpace = THREE.NoColorSpace;
        t.generateMipmaps = true;
        t.minFilter = THREE.LinearMipmapLinearFilter;
        t.anisotropy = 4;
        t.needsUpdate = true;
        return t;
      })
      .catch((e) => {
        console.warn('[optics] reticle texture failed', url, e instanceof Error ? e.message : e);
        recordFallback('optics', `reticle ${url.split('/').pop() ?? url}`, 'no reticle', e); // unit 124
        return null;
      });
    textures.set(url, p);
  }
  return p;
}

/** Unit 146: dispose the cached reticle masks of these URLs (an earlier game build's sights). */
export function releaseReticleTextures(urls: Iterable<string>): void {
  for (const u of urls) {
    const p = textures.get(u);
    textures.delete(u);
    void p?.then((t) => t?.dispose());
  }
}

export function clearReticleTextures(): void {
  for (const p of textures.values()) void p.then((t) => t?.dispose());
  textures.clear();
}
