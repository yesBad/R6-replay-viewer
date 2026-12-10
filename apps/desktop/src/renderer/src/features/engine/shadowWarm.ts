/**
 * Unit 114: shadow-pass programs compiled ahead (docs/units/114-midround-programs.md).
 *
 * The sun's shadow map is static (lighting.ts): it is drawn again whenever something that casts changes (a
 * break, a device that appears). three draws every caster there with its `customDepthMaterial` or with its own
 * shared depth material, which takes the caster's `map`, `alphaMap`, `alphaTest`, `displacementMap` and side
 * for each draw (WebGLShadowMap `getDepthMaterial`). So the shadow pass has programs of its own, keyed on those
 * inputs and on the caster's kind (instanced, skinned, morphs, attributes), and nothing compiled them ahead: the
 * scene sweep and the program gate compile the main view's and the clipped views' keys only. A caster with a
 * new combination built its depth program in the shadow refresh that first drew it (real Chalet R04: one in a
 * 116 ms frame in play, 48 ms of it in shader calls).
 *
 * `compileShadowPrograms` compiles, for each caster among some objects, the program the shadow pass will ask
 * for: the caster's own custom depth material, or a stand-in `MeshDepthMaterial` with the inputs three copies
 * (placeholder textures with the same uv channel: a program depends on a map's presence and channel only), drawn
 * the way the shadow pass draws (into a render target, no fog, no clipping planes), by swapping each object's
 * material for the depth material during one `renderer.compile`. three finds a program by its cache key, so the
 * shadow pass then reuses it. The stand-ins stay alive (one per input combination, a handful per map): disposing
 * one would release its programs.
 *
 * Called by the engine next to every main-view compile (Engine `compileKeys`): the scene sweep, the program
 * gate and every `compilePrograms` warm-up (equipment, gadget templates, decals). Switch: `warmFlags.midround`
 * (`engine.experiment({ midroundWarm })`).
 */
import * as THREE from 'three';
import { batchRoot, kindBits, type LinkingProgram } from './EngineProgramGate';

/** The side three's shadow pass draws a material with (WebGLShadowMap `shadowSide`), unless it sets `shadowSide`. */
const SHADOW_SIDE: Record<number, THREE.Side> = {
  [THREE.FrontSide]: THREE.BackSide,
  [THREE.BackSide]: THREE.FrontSide,
  [THREE.DoubleSide]: THREE.DoubleSide,
};

/** What the shadow pass's depth material copies from a caster's material, as far as its program goes. */
export interface DepthInputs {
  /** uv channel of the map / alpha map / displacement map; -1: none. */
  map: number;
  alphaMap: number;
  displacementMap: number;
  alphaTest: boolean;
  side: THREE.Side;
}

const channel = (t: THREE.Texture | null | undefined): number => (t ? (t.channel ?? 0) : -1);

/** Depth inputs of `m` as three's shadow pass of `type` sets them (WebGLShadowMap `getDepthMaterial`). */
export function depthInputs(m: THREE.Material, type: THREE.ShadowMapType): DepthInputs {
  const s = m as THREE.Material & {
    map?: THREE.Texture | null;
    alphaMap?: THREE.Texture | null;
    displacementMap?: THREE.Texture | null;
  };
  const side =
    m.shadowSide !== null && m.shadowSide !== undefined
      ? m.shadowSide
      : type === THREE.VSMShadowMap
        ? m.side
        : (SHADOW_SIDE[m.side] ?? THREE.BackSide);
  return {
    map: channel(s.map),
    alphaMap: channel(s.alphaMap),
    displacementMap: channel(s.displacementMap),
    alphaTest: (m.alphaToCoverage ? 0.5 : m.alphaTest) > 0,
    side,
  };
}

export const depthInputsKey = (d: DepthInputs): string =>
  `${d.map}|${d.alphaMap}|${d.displacementMap}|${d.alphaTest ? 1 : 0}|${d.side}`;

/** Does three's shadow pass of `type` draw `o`? (WebGLShadowMap `renderObject`, without the frustum test.) */
export function castsInto(o: THREE.Object3D, type: THREE.ShadowMapType): boolean {
  const m = o as THREE.Mesh;
  if (!(m.isMesh || (o as THREE.Line).isLine || (o as THREE.Points).isPoints) || !m.material) return false;
  return o.castShadow || (o.receiveShadow && type === THREE.VSMShadowMap);
}

/** Placeholder textures by uv channel (never uploaded: a compile reads only their presence and channel). */
const placeholders = new Map<number, THREE.Texture>();
function placeholder(ch: number): THREE.Texture | null {
  if (ch < 0) return null;
  let t = placeholders.get(ch);
  if (!t) {
    t = new THREE.Texture();
    t.channel = ch;
    placeholders.set(ch, t);
  }
  return t;
}

export class ShadowWarm {
  /** Stand-in depth materials by input key (kept: their programs are what the shadow pass reuses). */
  private readonly standIns = new Map<string, THREE.MeshDepthMaterial>();
  private target: THREE.WebGLRenderTarget | null = null;
  /** Stats: compile calls, objects compiled (one per distinct program input), programs created. */
  readonly stats = { calls: 0, objects: 0, programs: 0 };

  constructor(private readonly renderer: THREE.WebGLRenderer) {}

  /** The stand-in depth material for these inputs. */
  standIn(d: DepthInputs): THREE.MeshDepthMaterial {
    const key = depthInputsKey(d);
    let m = this.standIns.get(key);
    if (!m) {
      m = new THREE.MeshDepthMaterial();
      m.name = '';
      m.map = placeholder(d.map);
      m.alphaMap = placeholder(d.alphaMap);
      m.displacementMap = placeholder(d.displacementMap);
      m.alphaTest = d.alphaTest ? 0.5 : 0;
      m.side = d.side;
      this.standIns.set(key, m);
    }
    return m;
  }

  /**
   * Compile the shadow-pass programs of the casters among `root`'s traversal (a `batchRoot` of representatives,
   * or a tree), lit by `scene`'s lights. Returns the programs it built or found, to wait for their link; [] when
   * shadows are off, nothing casts or the compile failed (never throws).
   *
   * A caster with a `customDepthMaterial` (the destruction chunks') is drawn with that material, but three
   * writes the caster material's side and maps onto it before each draw: it is compiled once per such input
   * combination, with those inputs set on it for the compile (and put back after).
   */
  compile(root: THREE.Object3D, camera: THREE.Camera, scene: THREE.Scene): LinkingProgram[] {
    const r = this.renderer;
    if (!r.shadowMap.enabled) return [];
    const type = r.shadowMap.type;
    const seen = new Set<string>();
    const visited = new Set<THREE.Object3D>();
    const swaps: { o: THREE.Mesh; material: THREE.Material | THREE.Material[] }[] = [];
    const customs: { o: THREE.Mesh; custom: THREE.Material; d: DepthInputs }[] = [];
    const depth = new Set<THREE.Material>();
    root.traverse((o) => {
      if (visited.has(o) || !castsInto(o, type)) return;
      visited.add(o);
      const mesh = o as THREE.Mesh;
      const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).filter((m) => m.visible);
      if (!mats.length) return;
      const shape = `${kindBits(o)}|${Object.keys(mesh.geometry?.attributes ?? {}).join(',')}`;
      const custom = mesh.customDepthMaterial;
      if (custom) {
        for (const m of mats) {
          const d = depthInputs(m, type);
          const key = `c${custom.id}|${depthInputsKey(d)}|${shape}`;
          if (seen.has(key)) continue;
          seen.add(key);
          customs.push({ o: mesh, custom, d });
        }
        return;
      }
      const per = mats.map((m) => this.standIn(depthInputs(m, type)));
      const fresh = per.filter((m) => !seen.has(`${m.id}|${shape}`));
      if (!fresh.length) return;
      for (const m of fresh) {
        seen.add(`${m.id}|${shape}`);
        depth.add(m);
      }
      // one draw per depth material (three draws each group with its own; the slots do not matter to a program)
      swaps.push({ o: mesh, material: mesh.material });
      mesh.material = fresh.length === 1 ? fresh[0] : fresh;
    });
    if (!swaps.length && !customs.length) return [];
    this.stats.calls++;
    this.stats.objects += swaps.length + customs.length;
    const programs = r.info.programs as unknown as LinkingProgram[] | null;
    const before = programs?.length ?? 0;
    const wait = new Set<LinkingProgram>();
    const current = (m: THREE.Material) => {
      const p = (r.properties.get(m) as { currentProgram?: LinkingProgram }).currentProgram;
      if (p) wait.add(p);
    };
    const prevTarget = r.getRenderTarget();
    const prevClip = r.clippingPlanes;
    const fog = scene.fog;
    try {
      // the shadow pass: into a render target (linear output, no tone mapping), no fog, no clipping planes
      this.target ??= new THREE.WebGLRenderTarget(1, 1);
      r.setRenderTarget(this.target);
      r.clippingPlanes = [];
      scene.fog = null;
      const make = () => new THREE.Object3D();
      if (swaps.length)
        r.compile(
          batchRoot(
            swaps.map((s) => s.o),
            make,
          ),
          camera,
          scene,
        );
      for (const { o, custom, d } of customs) {
        const c = custom as THREE.Material & {
          map: THREE.Texture | null;
          alphaMap: THREE.Texture | null;
          displacementMap: THREE.Texture | null;
        };
        const saved = {
          side: c.side,
          map: c.map,
          alphaMap: c.alphaMap,
          alphaTest: c.alphaTest,
          dm: c.displacementMap,
        };
        const material = o.material;
        try {
          c.side = d.side;
          c.map = placeholder(d.map);
          c.alphaMap = placeholder(d.alphaMap);
          c.displacementMap = placeholder(d.displacementMap);
          c.alphaTest = d.alphaTest ? 0.5 : 0;
          o.material = c;
          r.compile(batchRoot([o], make), camera, scene);
          current(c);
        } finally {
          o.material = material;
          c.side = saved.side;
          c.map = saved.map;
          c.alphaMap = saved.alphaMap;
          c.alphaTest = saved.alphaTest;
          c.displacementMap = saved.dm;
        }
      }
    } catch (e) {
      // best effort: the shadow pass still builds what is missing, as before
      console.warn('[shadowWarm] compile', e instanceof Error ? e.message : e);
      return [];
    } finally {
      scene.fog = fog;
      r.clippingPlanes = prevClip;
      r.setRenderTarget(prevTarget);
      for (const s of swaps) s.o.material = s.material;
    }
    const fresh = programs?.slice(before) ?? [];
    this.stats.programs += fresh.length;
    for (const p of fresh) wait.add(p);
    for (const m of depth) current(m);
    return [...wait];
  }

  dispose(): void {
    for (const m of this.standIns.values()) m.dispose();
    this.standIns.clear();
    this.target?.dispose();
    this.target = null;
  }
}
