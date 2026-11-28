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

/** Lens opacity (a guess: the materials carry no glass parameters, see attachments.md). */
export const GLASS_OPACITY = 0.1;
/** Reticle brightness multiplier (emissive; not tone mapped, so it reads in the dark). */
export const RETICLE_INTENSITY = 1;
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
uniform vec3 uColor;
uniform float uCutoff;
uniform vec3 uCenter;
uniform vec2 uMin;
uniform vec2 uOrigin;
uniform vec2 uDu;
uniform vec2 uDv;
uniform vec3 uEye;
varying vec3 vObj;
void main() {
  vec3 r = vObj - uEye;
  if (r.y <= 1e-4) discard;
  // collimated: the reticle point seen along this ray, at the eye's distance from the reticle plane
  float d = max(uCenter.y - uEye.y, 0.005);
  vec2 p = uCenter.xz + r.xz / r.y * d;
  vec2 q = p - uMin;
  vec2 uv = uOrigin + uDu * q.x + uDv * q.y;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;
  float a = texture2D(uMap, uv).a;
  if (uCutoff > 0.0) a = step(uCutoff, a);
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor, a);
}
`;

/** Where the collimated reticle samples its texture for an eye and a point on the aperture (JS mirror of FRAG). */
export function reticleUv(
  r: Pick<AttachmentReticle, 'center' | 'size' | 'uv'>,
  eye: readonly [number, number, number],
  at: readonly [number, number, number],
): [number, number] | null {
  const ry = at[1] - eye[1];
  if (ry <= 1e-4) return null;
  const d = Math.max(r.center[1] - eye[1], 0.005);
  const px = r.center[0] + ((at[0] - eye[0]) / ry) * d;
  const pz = r.center[2] + ((at[2] - eye[2]) / ry) * d;
  const qx = px - (r.center[0] - r.size[0] / 2);
  const qz = pz - (r.center[2] - r.size[1] / 2);
  return [
    r.uv.origin[0] + r.uv.du[0] * qx + r.uv.dv[0] * qz,
    r.uv.origin[1] + r.uv.du[1] * qx + r.uv.dv[1] * qz,
  ];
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

export function createReticleMaterial(r: AttachmentReticle, map: THREE.Texture): THREE.ShaderMaterial {
  const c = new THREE.Color().setRGB(r.color[0], r.color[1], r.color[2], THREE.LinearSRGBColorSpace);
  return new THREE.ShaderMaterial({
    name: 'r6-reticle',
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uMap: { value: map },
      uColor: { value: new THREE.Vector3(c.r, c.g, c.b).multiplyScalar(RETICLE_INTENSITY) },
      uCutoff: { value: r.alphaCutoff },
      uCenter: { value: new THREE.Vector3(...r.center) },
      uMin: { value: new THREE.Vector2(r.center[0] - r.size[0] / 2, r.center[2] - r.size[1] / 2) },
      uOrigin: { value: new THREE.Vector2(...r.uv.origin) },
      uDu: { value: new THREE.Vector2(...r.uv.du) },
      uDv: { value: new THREE.Vector2(...r.uv.dv) },
      uEye: { value: new THREE.Vector3() },
    },
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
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
    (material.uniforms.uEye.value as THREE.Vector3).copy(eyeWorld.applyMatrix4(invWorld));
  };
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
        return null;
      });
    textures.set(url, p);
  }
  return p;
}

export function clearReticleTextures(): void {
  for (const p of textures.values()) void p.then((t) => t?.dispose());
  textures.clear();
}
