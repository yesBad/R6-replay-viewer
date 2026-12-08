/**
 * Holes in replay barricades (real models from unit 36's devices layer).
 *
 * Barricades are not map geometry, so the map's hole atlas (holes.ts / shader.ts) does not reach them. Their
 * decoded `destruction` holes (bullets, shotgun pellets, melee, explosions; `entityId` = the barricade) go into a
 * small per-barricade hole mask in the plane of its panel (the two longest axes of the model's local bounds,
 * 1 cm per texel): R = through-hole, G = splintered rim. Each mesh of a holed barricade gets its own material clone
 * whose shader discards through-holes and shades the rim as raw wood. The mask is redrawn from the holes with
 * `t <= now` whenever that count changes, so seeking is exact in both directions.
 *
 * The devices layer owns the model; this only swaps materials on its instance meshes and restores them when
 * the round (or the instance) changes.
 */
import type { DestructionEvent, RoundData, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { barricades } from '../characters/devices';
import { localBounds } from './realBarricades';

export const BARRICADE_HOLES_VERSION = 'r6bh-1';
/** Mask resolution: metres per texel. */
const TEXEL = 0.01;
const MAX_TEX = 256;
/** Splintered rim around a hole: outer radius = r · RIM + RIM_MIN. */
const RIM = 2.2;
const RIM_MIN = 0.008;

export interface BarricadeHole {
  t: number;
  pos: Vec3;
  radius: number;
  cause?: string;
}

/** Hole events of each entity in `ids`, in time order (shotgun `points` are holes of the same radius). */
export function barricadeHoleEvents(
  round: RoundData | null,
  ids: ReadonlySet<string>,
): Map<string, BarricadeHole[]> {
  const out = new Map<string, BarricadeHole[]>();
  for (const ev of round?.events ?? []) {
    if (ev.kind !== 'destruction') continue;
    const d = ev as DestructionEvent;
    if (d.action !== 'hole' || !d.pos) continue;
    const id = d.entityId !== undefined ? String(d.entityId) : d.target !== undefined ? String(d.target) : '';
    if (!ids.has(id)) continue;
    let list = out.get(id);
    if (!list) {
      list = [];
      out.set(id, list);
    }
    const radius = d.radius ?? 0.01;
    list.push({ t: d.t, pos: d.pos, radius, cause: d.cause });
    for (const p of d.points ?? []) list.push({ t: d.t, pos: p, radius, cause: d.cause });
  }
  for (const l of out.values()) l.sort((a, b) => a.t - b.t);
  return out;
}

/** Panel plane of a model: bounds in its own frame and the two longest axes (u along the first). */
export interface PanelFrame {
  min: THREE.Vector3;
  size: THREE.Vector3;
  a: 0 | 1 | 2;
  b: 0 | 1 | 2;
  w: number;
  h: number;
}

export function panelFrame(box: THREE.Box3): PanelFrame {
  const size = box.getSize(new THREE.Vector3());
  const s = [size.x, size.y, size.z];
  const thin = s.indexOf(Math.min(...s)) as 0 | 1 | 2;
  const [a, b] = ([0, 1, 2] as const).filter((k) => k !== thin) as [0 | 1 | 2, 0 | 1 | 2];
  const texels = (m: number) => Math.min(MAX_TEX, Math.max(8, Math.ceil(m / TEXEL)));
  return { min: box.min.clone(), size, a, b, w: texels(s[a]), h: texels(s[b]) };
}

/** Deterministic 0..1 per hole (jagged outline phases). */
function hash(i: number, k: number): number {
  const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Paint holes (panel-local metres) into an RG8 mask (`w`×`h`, row 0 at min b). Ragged outlines: the radius
 * varies with the angle, stretched along u (barricade boards splinter along their grain).
 */
export function paintMask(
  data: Uint8Array,
  f: Pick<PanelFrame, 'w' | 'h' | 'size' | 'a' | 'b'>,
  holes: readonly { u: number; v: number; r: number }[],
): void {
  data.fill(0);
  const su = f.size.getComponent(f.a) / f.w;
  const sv = f.size.getComponent(f.b) / f.h;
  holes.forEach((hl, i) => {
    const p1 = hash(i, 1) * 6.283;
    const p2 = hash(i, 2) * 6.283;
    const p3 = hash(i, 3) * 6.283;
    const outer = hl.r * 1.35 * RIM + RIM_MIN;
    const x0 = Math.max(0, Math.floor((hl.u - outer) / su));
    const x1 = Math.min(f.w - 1, Math.ceil((hl.u + outer) / su));
    const y0 = Math.max(0, Math.floor((hl.v - outer) / sv));
    const y1 = Math.min(f.h - 1, Math.ceil((hl.v + outer) / sv));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        // grain along u: distances across the boards count 1.35× (holes run along the planks)
        const du = (x + 0.5) * su - hl.u;
        const dv = ((y + 0.5) * sv - hl.v) * 1.35;
        const d = Math.hypot(du, dv);
        const ang = Math.atan2(dv, du);
        const jag =
          1 + 0.22 * Math.sin(3 * ang + p1) + 0.12 * Math.sin(7 * ang + p2) + 0.07 * Math.sin(13 * ang + p3);
        const r = hl.r * jag;
        const k = (y * f.w + x) * 2;
        if (d < r) {
          data[k] = 255;
          continue;
        }
        const rim = r * RIM + RIM_MIN;
        if (d < rim) {
          const g = Math.round(255 * (1 - (d - r) / (rim - r)));
          if (g > data[k + 1]) data[k + 1] = g;
        }
      }
    }
  });
}

const VERTEX_HEAD = /* glsl */ `
uniform mat4 r6BHToLocal;
uniform vec4 r6BHU;
uniform vec4 r6BHV;
varying vec2 vR6BH;
`;
const VERTEX_BODY = /* glsl */ `
	{
		vec3 r6l = ( r6BHToLocal * vec4( transformed, 1.0 ) ).xyz;
		vR6BH = vec2( dot( r6l, r6BHU.xyz ) + r6BHU.w, dot( r6l, r6BHV.xyz ) + r6BHV.w );
	}
`;
const FRAGMENT_HEAD = /* glsl */ `
uniform sampler2D r6BHMask;
varying vec2 vR6BH;
`;
const FRAGMENT_TEST = /* glsl */ `
	vec2 r6bh = texture2D( r6BHMask, vR6BH ).rg;
	if ( r6bh.r > 0.5 ) discard;
`;
/** Raw splintered wood around the hole, darker right at the edge. Linear colours. */
const FRAGMENT_COLOR = /* glsl */ `
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.42, 0.30, 0.17 ), r6bh.g * 0.8 );
	diffuseColor.rgb *= 1.0 - 0.4 * smoothstep( 0.65, 1.0, r6bh.g );
`;

/**
 * Hole styles: `wood` (barricades: RG mask, splintered raw wood rim) and `metal` (reinforcements: RGBA mask,
 * R = through-hole, G = scorched rim, B = rim of cuts made by a hot breach, glowing by `r6BHHeat`).
 */
export type HoleStyle = 'wood' | 'metal';

const METAL_HEAD = /* glsl */ `
uniform sampler2D r6BHMask;
uniform float r6BHHeat;
varying vec2 vR6BH;
`;
const METAL_TEST = /* glsl */ `
	vec4 r6bh = texture2D( r6BHMask, vR6BH );
	if ( r6bh.r > 0.5 ) discard;
`;
/** Scorched, blackened steel around a cut (estimated look; the game's breach rim shader is not decoded). */
const METAL_COLOR = /* glsl */ `
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.035, 0.03, 0.028 ), r6bh.g * 0.85 );
	// molten edge: albedo too, so it shows on lighting paths that skip the emissive anchor
	diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 1.0, 0.42, 0.08 ), r6BHHeat * smoothstep( 0.35, 1.0, r6bh.b ) );
`;
/** Molten edge of a fresh thermal cut, cooling with `r6BHHeat` (1 → 0). */
const METAL_GLOW = /* glsl */ `
	totalEmissiveRadiance += vec3( 1.0, 0.3, 0.05 ) * ( 8.0 * r6BHHeat * r6BHHeat ) * smoothstep( 0.35, 1.0, r6bh.b );
`;

const MAIN_RE = /void\s+main\s*\(\s*\)\s*\{/;

/** Patch a standard three.js shader; false when an anchor is missing (the material then stays as is). */
export function patchBarricadeShader(
  shader: { vertexShader: string; fragmentShader: string },
  style: HoleStyle = 'wood',
): boolean {
  const v = shader.vertexShader;
  const f = shader.fragmentShader;
  if (!MAIN_RE.test(v) || !MAIN_RE.test(f)) return false;
  if (!v.includes('#include <project_vertex>') || !f.includes('#include <clipping_planes_fragment>'))
    return false;
  const metal = style === 'metal';
  shader.vertexShader = v
    .replace(MAIN_RE, (m) => `${VERTEX_HEAD}\n${m}`)
    .replace('#include <project_vertex>', `${VERTEX_BODY}\n#include <project_vertex>`);
  let ff = f
    .replace(MAIN_RE, (m) => `${metal ? METAL_HEAD : FRAGMENT_HEAD}\n${m}`)
    .replace(
      '#include <clipping_planes_fragment>',
      `#include <clipping_planes_fragment>\n${metal ? METAL_TEST : FRAGMENT_TEST}`,
    );
  if (ff.includes('#include <color_fragment>'))
    ff = ff.replace(
      '#include <color_fragment>',
      `#include <color_fragment>\n${metal ? METAL_COLOR : FRAGMENT_COLOR}`,
    );
  if (metal && ff.includes('#include <emissivemap_fragment>'))
    ff = ff.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${METAL_GLOW}`);
  shader.fragmentShader = ff;
  return true;
}

interface Patched {
  mesh: THREE.Mesh;
  original: THREE.Material | THREE.Material[];
  clones: THREE.Material[];
}

interface Entry {
  entityId: string;
  holes: BarricadeHole[];
  object: THREE.Object3D | null;
  frame: PanelFrame | null;
  /** Hole positions in panel metres (u, v), same order as `holes`. */
  uv: { u: number; v: number; r: number }[];
  data: Uint8Array | null;
  tex: THREE.DataTexture | null;
  patched: Patched[];
  /** Holes painted (the first `applied` of `holes`); -1 = never painted. */
  applied: number;
}

const _inv = new THREE.Matrix4();
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();

/** Per-round barricade holes (see the file comment). */
export class BarricadeHoles {
  private entries: Entry[] = [];

  constructor(private readonly world: THREE.Object3D) {}

  /** Holes per barricade entity for the bound round; restores every model patched for the previous one. */
  bind(holes: Map<string, BarricadeHole[]>): void {
    this.clear();
    for (const [entityId, list] of holes)
      this.entries.push({
        entityId,
        holes: list,
        object: null,
        frame: null,
        uv: [],
        data: null,
        tex: null,
        patched: [],
        applied: -1,
      });
  }

  /** Holes shown now, per entity (test summary). */
  shown(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const e of this.entries) if (e.applied > 0) out[e.entityId] = e.applied;
    return out;
  }

  update(now: number): void {
    for (const e of this.entries) {
      const n = countUpTo(e.holes, now);
      const b = barricades.get(e.entityId);
      const obj = b?.object ?? null;
      if (obj !== e.object) {
        this.unpatch(e);
        e.object = obj;
      }
      if (!obj || !b?.visible) continue;
      if (!e.patched.length) {
        if (n === 0) continue; // nothing to cut yet: keep the shared material
        if (!this.patch(e, obj)) continue;
      }
      if (n !== e.applied && e.frame && e.data && e.tex) {
        paintMask(e.data, e.frame, e.uv.slice(0, n));
        e.tex.needsUpdate = true;
        e.applied = n;
      }
    }
  }

  private patch(e: Entry, obj: THREE.Object3D): boolean {
    const model = obj.getObjectByName('model') ?? obj;
    const { box } = localBounds(model, obj);
    if (box.isEmpty()) return false;
    const f = panelFrame(box);
    e.frame = f;
    // replay frame → barricade-local
    obj.updateWorldMatrix(true, true);
    this.world.updateWorldMatrix(true, false);
    _inv.copy(obj.matrixWorld).invert();
    _m.multiplyMatrices(_inv, this.world.matrixWorld);
    e.uv = e.holes.map((h) => {
      _p.set(h.pos[0], h.pos[1], h.pos[2]).applyMatrix4(_m);
      return {
        u: _p.getComponent(f.a) - f.min.getComponent(f.a),
        v: _p.getComponent(f.b) - f.min.getComponent(f.b),
        r: h.radius,
      };
    });
    e.data = new Uint8Array(f.w * f.h * 2);
    const tex = new THREE.DataTexture(e.data, f.w, f.h, THREE.RGFormat, THREE.UnsignedByteType);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    e.tex = tex;
    const axis = (k: number, len: number, min: number) => {
      const a = new THREE.Vector4(0, 0, 0, -min / len);
      a.setComponent(k, 1 / len);
      return a;
    };
    const U = axis(f.a, f.size.getComponent(f.a), f.min.getComponent(f.a));
    const V = axis(f.b, f.size.getComponent(f.b), f.min.getComponent(f.b));
    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || o.name === 'team-light') return;
      const toLocal = new THREE.Matrix4().multiplyMatrices(_inv, mesh.matrixWorld);
      const original = mesh.material;
      const clones = (Array.isArray(original) ? original : [original]).map((m) =>
        holedClone(m, tex, toLocal, U, V),
      );
      mesh.material = Array.isArray(original) ? clones : clones[0];
      e.patched.push({ mesh, original, clones });
    });
    e.applied = -1;
    return e.patched.length > 0;
  }

  private unpatch(e: Entry): void {
    for (const p of e.patched) {
      p.mesh.material = p.original;
      for (const c of p.clones) c.dispose();
    }
    e.patched = [];
    e.tex?.dispose();
    e.tex = null;
    e.data = null;
    e.frame = null;
    e.applied = -1;
  }

  private clear(): void {
    for (const e of this.entries) this.unpatch(e);
    this.entries = [];
  }

  dispose(): void {
    this.clear();
  }
}

export function countUpTo(list: readonly { t: number }[], now: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t <= now) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Clone of a model material that cuts a panel's holes (base `onBeforeCompile` runs first). `heat` (metal
 * style) is the shared glow uniform of the panel.
 */
export function holedClone(
  base: THREE.Material,
  mask: THREE.Texture,
  toLocal: THREE.Matrix4,
  u: THREE.Vector4,
  v: THREE.Vector4,
  style: HoleStyle = 'wood',
  heat?: { value: number },
): THREE.Material {
  const mat = base.clone();
  mat.name = `${base.name}+holes`;
  const uniforms: Record<string, { value: unknown }> = {
    r6BHMask: { value: mask },
    r6BHToLocal: { value: toLocal },
    r6BHU: { value: u },
    r6BHV: { value: v },
  };
  if (style === 'metal') uniforms.r6BHHeat = heat ?? { value: 0 };
  const prev = Object.hasOwn(base, 'onBeforeCompile') ? base.onBeforeCompile : null;
  const prevKey = Object.hasOwn(base, 'customProgramCacheKey') ? base.customProgramCacheKey : null;
  mat.onBeforeCompile = function (shader, renderer) {
    prev?.call(this, shader, renderer);
    Object.assign(shader.uniforms, uniforms);
    if (!patchBarricadeShader(shader, style))
      console.warn(`[destruction] ${mat.name}: panel hole anchors missing`);
  };
  mat.customProgramCacheKey = function () {
    return `${prevKey ? prevKey.call(this) : ''}|${BARRICADE_HOLES_VERSION}${style === 'metal' ? '-metal' : ''}`;
  };
  return mat;
}
