/**
 * Program-key derivations (unit 121). three re-derives a material's program (`getParameters`, the cache-key
 * string, the lighting patch's key) whenever `setProgram` sees something that may select another program: a
 * `material.version` bump, a lights-state version change, an object kind the material's current program was
 * not built for (instancing, skinning, batching), a different clipping-plane count, fog / env map, vertex
 * colours or tangents, morph targets; and every `renderer.compile` of the material. Each one allocates
 * (unit 104: ~1.4 MB a frame at its worst) and costs CPU, even when the program it finds is the same.
 *
 * Every derivation calls the material's `customProgramCacheKey`, so that is where they are counted: the base
 * method on `THREE.Material.prototype` is wrapped once (every material that does not override it: three's
 * own, shader materials, variants of them), and the lighting hook and `countKeysOf` wrap the overrides
 * (`guarded`: a nested call through an override's `prevKey` counts once).
 *
 * With `startKeyDiag` (`engine.profile`), each derivation also records a reason, read from the material's
 * renderer state before three updates it, and from the draw being prepared (`renderBufferDirect`, wrapped
 * for the run): `new` (first program), `version` (material.version bumped), `inst` / `skin` / `batch` (object
 * kind), `clip` (clipping-plane count), `fog`, `env`, `out` (output colour space / tone mapping: a variant
 * three caches after its first use), `lights?` (by elimination: the lights state version, which three keeps
 * private), and `compile` (a `renderer.compile` / `compileAsync`, outside any draw).
 */
import * as THREE from 'three';

export const programKeyCalls = {
  n: 0,
  /** Per `name|id|variant|reason` while `engine.profile` runs, else null. */
  names: null as Map<string, number> | null,
};

/** A key call nested in another one (an override calling the method it wrapped) is not a second derivation. */
let depth = 0;
const COUNTED = Symbol('r6KeyCounted');

/** Wrap a `customProgramCacheKey` implementation with the counter (nested calls count once). */
export function guarded(fn: (this: THREE.Material) => string): (this: THREE.Material) => string {
  const g = function (this: THREE.Material): string {
    if (depth === 0) countKey(this);
    depth++;
    try {
      return fn.call(this);
    } finally {
      depth--;
    }
  };
  (g as { [COUNTED]?: true })[COUNTED] = true;
  return g;
}

/** Read `m`'s program key without counting it as a derivation (an inspection, not a program lookup: unit 151). */
export function uncountedKey(m: THREE.Material): string {
  depth++;
  try {
    return m.customProgramCacheKey();
  } finally {
    depth--;
  }
}

// every material without an override of its own (the hooked ones reach it through their prevKey)
{
  const proto = THREE.Material.prototype as THREE.Material & { [COUNTED]?: true };
  if (!(proto.customProgramCacheKey as { [COUNTED]?: true })[COUNTED])
    proto.customProgramCacheKey = guarded(proto.customProgramCacheKey);
}

/** Count `m`'s own `customProgramCacheKey` override too (diagnostics: unlit materials that override it). */
export function countKeysOf(m: THREE.Material): void {
  if (!Object.hasOwn(m, 'customProgramCacheKey')) return;
  const fn = m.customProgramCacheKey as ((this: THREE.Material) => string) & { [COUNTED]?: true };
  if (fn[COUNTED]) return;
  m.customProgramCacheKey = guarded(fn);
}

interface Diag {
  renderer: THREE.WebGLRenderer;
  /** The draw `renderBufferDirect` is preparing (null between draws: a compile). */
  material: THREE.Material | null;
  object: THREE.Object3D | null;
  scene: THREE.Scene | null;
  versions: WeakMap<THREE.Material, number>;
  restore: () => void;
}

let diag: Diag | null = null;

type Props = {
  programs?: Map<string, unknown>;
  numClippingPlanes?: number;
  instancing?: boolean;
  skinning?: boolean;
  batching?: boolean;
  fog?: unknown;
  envMap?: unknown;
  environment?: unknown;
  outputColorSpace?: string;
  toneMapping?: number;
  needsLights?: boolean;
};

/** `m` is `drawn` or a variant of it (up to two levels: a variant of a variant). */
function drawnAs(drawn: THREE.Material | null, m: THREE.Material): boolean {
  if (!drawn) return false;
  let p: unknown = m;
  for (let i = 0; i < 3 && p; i++, p = Object.getPrototypeOf(p)) if (p === drawn) return true;
  return false;
}

/** Why three is deriving `m`'s program now (see the file comment). */
function reasonOf(d: Diag, m: THREE.Material): string {
  const r = d.renderer;
  const p = (r.properties as unknown as { get(o: object): Props }).get(m);
  const seen = d.versions.get(m);
  d.versions.set(m, m.version);
  if (p.programs === undefined) return 'new';
  // a variant drawn in place of the draw's material (side, instancing or shadow-kind variants, or a variant of one)
  // is that draw's
  if (!drawnAs(d.material, m)) return 'compile';
  if (seen !== undefined && seen !== m.version) return 'version';
  const o = d.object as (THREE.Object3D & { isBatchedMesh?: boolean }) | null;
  if (o) {
    if (p.batching !== undefined && !!o.isBatchedMesh !== p.batching) return 'batch';
    if (p.instancing !== undefined && !!(o as THREE.InstancedMesh).isInstancedMesh !== p.instancing)
      return 'inst';
    if (p.skinning !== undefined && !!(o as THREE.SkinnedMesh).isSkinnedMesh !== p.skinning) return 'skin';
  }
  const planes =
    (r.clippingPlanes?.length ?? 0) + (r.localClippingEnabled ? (m.clippingPlanes?.length ?? 0) : 0);
  if (p.numClippingPlanes !== undefined && p.numClippingPlanes !== planes) return 'clip';
  if ((m as { fog?: boolean }).fog && d.scene && p.fog !== undefined && p.fog !== d.scene.fog) return 'fog';
  const t = r.getRenderTarget();
  const cs = t === null ? r.outputColorSpace : THREE.ColorManagement.workingColorSpace;
  const tm = m.toneMapped && t === null ? r.toneMapping : THREE.NoToneMapping;
  if (p.outputColorSpace !== cs || p.toneMapping !== tm) return 'out';
  if (p.needsLights) return 'lights?';
  return 'other';
}

function countKey(m: THREE.Material): void {
  programKeyCalls.n++;
  const names = programKeyCalls.names;
  if (!names) return;
  const variant = (Object.getPrototypeOf(m) as THREE.Material | null)?.isMaterial ? 'variant' : '';
  const why = diag ? reasonOf(diag, m) : '';
  // the drawing render's scene (name or type; `-` for a shadow pass) and clipping-plane count
  const at =
    diag && why !== 'compile'
      ? `@${diag.scene ? diag.scene.name || diag.scene.type : '-'}/${diag.renderer.clippingPlanes?.length ?? 0}`
      : '';
  const k = `${m.name || m.type}|${m.id}|${variant}|${why}${at}`;
  names.set(k, (names.get(k) ?? 0) + 1);
}

/**
 * Start recording reasons (`engine.profile`): wraps `renderer.renderBufferDirect` to know the draw being
 * prepared, and counts the overrides of every material under `scene` (`countKeysOf`). Stop with `stopKeyDiag`.
 */
export function startKeyDiag(renderer: THREE.WebGLRenderer, scene: THREE.Object3D): void {
  stopKeyDiag();
  scene.traverse((o) => {
    const ms = (o as THREE.Mesh).material;
    if (!ms) return;
    for (const m of Array.isArray(ms) ? ms : [ms]) if (m) countKeysOf(m);
  });
  const own = Object.hasOwn(renderer, 'renderBufferDirect');
  const rbd = renderer.renderBufferDirect;
  const d: Diag = {
    renderer,
    material: null,
    object: null,
    scene: null,
    versions: new WeakMap(),
    restore: () => {
      if (own) renderer.renderBufferDirect = rbd;
      else delete (renderer as { renderBufferDirect?: unknown }).renderBufferDirect;
    },
  };
  renderer.renderBufferDirect = function (camera, scn, geometry, material, object, group) {
    d.material = material;
    d.object = object;
    d.scene = scn as THREE.Scene | null;
    try {
      rbd.call(this, camera, scn, geometry, material, object, group);
    } finally {
      d.material = null;
      d.object = null;
      d.scene = null;
    }
  };
  diag = d;
}

export function stopKeyDiag(): void {
  diag?.restore();
  diag = null;
}
