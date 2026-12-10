/**
 * Array uniforms sent only when they change (unit 106, switch `lightUniformCache`).
 *
 * three keeps a per-program cache for every single-value uniform (`setValueV4f` and friends compare with the
 * value last sent to that program and skip the GL call), but not for arrays: `setValueV4fArray`,
 * `setValueM4Array` and the other pure-array setters call `gl.uniform*v` every time the material's uniforms
 * are uploaded, which is on every material switch (`refreshMaterial` in `setProgram`). Every hooked lit
 * program carries the effect-light slots (`r6FxLights`, 32 vec4, lightingShader.ts) and, with the sun
 * shadow, three's `directionalShadowMatrix`: each upload is a WebGL call that crosses into ANGLE with
 * 128–144 floats, a few hundred times a frame on real maps although the values change at most once per
 * render.
 *
 * This gives the pure-array uniforms of every program the same per-program cache three's single uniforms
 * have: the values are compared with the last ones sent to that program and the GL call is skipped when
 * they are equal. GL keeps uniform values per program, and three builds one uniform object per program and
 * name, so a cache on that object is exact: the program holds the same values either way.
 *
 * Programs are caught as three creates them (`renderer.info.programs` is three's program list: its `push`
 * is wrapped), and their uniforms are patched on their first `getUniforms()` (three's first draw, after
 * the link), so nothing here waits for a link. Sampler arrays are left alone (three caches their units).
 */
import type * as THREE from 'three';

/** three's `PureArrayUniform` (renderers/webgl/WebGLUniforms.js). */
interface ArrayUniformLike {
  id: string | number;
  type: number;
  size: number;
  cache: number[];
  setValue: (gl: WebGL2RenderingContext, v: unknown, textures?: unknown) => void;
  /** Set here: the original setter and whether the cached one is installed. */
  r6Set?: (gl: WebGL2RenderingContext, v: unknown, textures?: unknown) => void;
}

interface UniformsLike {
  seq: (ArrayUniformLike | UniformsLike)[];
}

interface ProgramLike {
  getUniforms: () => UniformsLike;
}

/** Element floats per array element, by GL type (float / int / uint vectors and float matrices). */
const BLOCK: Record<number, number> = {
  5126: 1, // FLOAT
  35664: 2, // FLOAT_VEC2
  35665: 3, // FLOAT_VEC3
  35666: 4, // FLOAT_VEC4
  35674: 4, // FLOAT_MAT2
  35675: 9, // FLOAT_MAT3
  35676: 16, // FLOAT_MAT4
  5124: 1, // INT
  35667: 2, // INT_VEC2
  35668: 3, // INT_VEC3
  35669: 4, // INT_VEC4
  35670: 1, // BOOL
  35671: 2, // BOOL_VEC2
  35672: 3, // BOOL_VEC3
  35673: 4, // BOOL_VEC4
  5125: 1, // UNSIGNED_INT
  36294: 2, // UNSIGNED_INT_VEC2
  36295: 3, // UNSIGNED_INT_VEC3
  36296: 4, // UNSIGNED_INT_VEC4
};

export interface UniformCacheStats {
  /** Programs seen / whose uniforms were patched. */
  programs: number;
  patched: number;
  /** Array uniforms with the cached setter. */
  arrays: number;
  /** Array uploads skipped (equal to what the program holds) / sent, since the last `resetCounts`. */
  skipped: number;
  sent: number;
}

export const LIGHT_UNIFORM_CACHE_DEFAULT = true;

/** Shared switch (the setters read it on every call: off = three's own behaviour, every upload sent). */
export const uniformCacheFlags = { on: LIGHT_UNIFORM_CACHE_DEFAULT };

const stats: UniformCacheStats = { programs: 0, patched: 0, arrays: 0, skipped: 0, sent: 0 };

/**
 * Compare `v` (a flat numeric array, or an array of vectors / matrices with `toArray`) with `cache` (the
 * floats last sent) and copy it over when different. Returns true when the value changed.
 */
export function syncArrayCache(cache: number[], v: unknown, size: number, block: number): boolean {
  const a = v as ArrayLike<unknown>;
  if (!a || typeof a.length !== 'number') return true;
  if (typeof a[0] === 'number') {
    const f = a as ArrayLike<number>;
    const n = f.length;
    let same = cache.length === n;
    if (same) {
      for (let i = 0; i < n; i++) {
        if (cache[i] !== f[i]) {
          same = false;
          break;
        }
      }
    }
    if (same) return false;
    cache.length = n;
    for (let i = 0; i < n; i++) cache[i] = f[i];
    return true;
  }
  // array of THREE.Vector* / Matrix*: three flattens `size` elements of `block` floats
  const n = size * block;
  let changed = cache.length !== n;
  if (changed) cache.length = n;
  const tmp = scratch(block);
  for (let e = 0; e < size; e++) {
    const x = a[e] as { toArray?: (out: number[], o: number) => unknown } | undefined;
    if (!x?.toArray) {
      // three would read past the end (undefined): never cache what it cannot flatten
      cache.length = 0;
      return true;
    }
    x.toArray(tmp, 0);
    const o = e * block;
    for (let k = 0; k < block; k++) {
      if (cache[o + k] !== tmp[k]) {
        cache[o + k] = tmp[k];
        changed = true;
      }
    }
  }
  return changed;
}

const scratches: number[][] = [];
function scratch(n: number): number[] {
  let s = scratches[n];
  if (!s) {
    s = new Array<number>(n).fill(0);
    scratches[n] = s;
  }
  return s;
}

function cachedSetter(u: ArrayUniformLike, block: number) {
  const orig = u.setValue;
  u.r6Set = orig;
  return function (this: ArrayUniformLike, gl: WebGL2RenderingContext, v: unknown, textures?: unknown) {
    if (!uniformCacheFlags.on) {
      this.cache.length = 0; // the program's values may change behind the cache meanwhile
      stats.sent++;
      orig.call(this, gl, v, textures);
      return;
    }
    if (!syncArrayCache(this.cache, v, this.size, block)) {
      stats.skipped++;
      return;
    }
    stats.sent++;
    orig.call(this, gl, v, textures);
  };
}

/** Patch the pure-array uniforms of one program's uniform tree (structured uniforms recurse). */
export function patchUniformTree(u: UniformsLike): number {
  let n = 0;
  for (const x of u.seq) {
    if ('seq' in x && Array.isArray(x.seq)) {
      n += patchUniformTree(x as UniformsLike);
      continue;
    }
    const a = x as ArrayUniformLike;
    if (a.r6Set || !Array.isArray(a.cache) || typeof a.size !== 'number') continue;
    const block = BLOCK[a.type];
    if (!block) continue; // samplers (three caches their units), anything unknown
    a.cache.length = 0;
    a.setValue = cachedSetter(a, block);
    n++;
  }
  return n;
}

function patchProgram(p: ProgramLike): void {
  stats.programs++;
  const own = Object.hasOwn(p, 'getUniforms');
  const get = p.getUniforms;
  if (typeof get !== 'function') return;
  // three's first getUniforms() builds the uniform objects (after the link): patch them then, and put the
  // original function back so later draws pay nothing
  p.getUniforms = function (this: ProgramLike) {
    const u = get.call(this);
    if (own) this.getUniforms = get;
    else delete (this as Partial<ProgramLike>).getUniforms;
    stats.arrays += patchUniformTree(u);
    stats.patched++;
    return u;
  };
}

/**
 * Hook `renderer`'s program list: every program three creates from now on gets cached array uniforms.
 * Idempotent per renderer.
 */
export function installUniformCache(renderer: THREE.WebGLRenderer): boolean {
  const list = renderer.info.programs as unknown as (ProgramLike[] & { r6Hooked?: boolean }) | null;
  if (!list || !Array.isArray(list)) return false;
  if (list.r6Hooked) return true;
  // programs created before the hook: their uniforms exist already when they were drawn, or come with the
  // first draw; a program not linked yet must not be asked for them here (a blocking link wait)
  for (const p of list) patchProgram(p);
  const push = list.push;
  Object.defineProperty(list, 'push', {
    configurable: true,
    writable: true,
    value: function (this: ProgramLike[], ...items: ProgramLike[]) {
      for (const p of items) patchProgram(p);
      return push.apply(this, items);
    },
  });
  Object.defineProperty(list, 'r6Hooked', { value: true });
  return true;
}

/** The counters; with `frames`, `skipped` / `sent` per frame (since the last `resetUniformCacheCounts`). */
export function uniformCacheStats(frames = 1): UniformCacheStats {
  const f = Math.max(1, frames);
  return {
    ...stats,
    skipped: Math.round((stats.skipped / f) * 10) / 10,
    sent: Math.round((stats.sent / f) * 10) / 10,
  };
}

export function resetUniformCacheCounts(): void {
  stats.skipped = 0;
  stats.sent = 0;
}
