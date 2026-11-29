/**
 * Unit 69: measures the scene-referred materials' emission in the scene's own GI bake (emissiveBake.ts)
 * and expresses it per unit of what the renderer multiplies: linear emissive colour × emissive texture
 * (× the glow mask), averaged over the material's UV-mapped area. Builder-side glue: it reads the packed
 * geometry through `bytes` and decoded texture mips through `texture`.
 */
import type { BufferView, MapLighting, MapMaterial, MapMesh, MapPlacementGroup } from '@r6/shared';
import { decodeTextureRgba, type TexturePayload } from '../core/texture';
import { halfToFloat } from '../lighting/bc6h';
import {
  type BakedEmission,
  type BakeEmitter,
  type BakeOptions,
  giProbeField,
  measureBakedEmission,
  type ProbeField,
} from './emissiveBake';
import type { SanitizedTexture } from './textures';

export interface DecodedMip {
  /** 8-bit RGBA, first row = texture v 0. */
  rgba: Uint8Array;
  width: number;
  height: number;
  srgb: boolean;
}

export interface SceneBakeInput {
  materials: MapMaterial[];
  meshes: MapMesh[];
  placements: MapPlacementGroup[];
  /** Bytes of a packed buffer view (undefined = not available). */
  bytes(v: BufferView): Uint8Array | undefined;
  /** A small decoded mip of texture `id` (texture means only). */
  texture(id: number): Promise<DecodedMip | undefined>;
  field: ProbeField;
  options?: BakeOptions;
}

export interface SceneBakeEntry {
  /** Baked radiance (GI units) per unit of luminance of colour × mean texture; ≤ 0 → 0. */
  scene: number;
  emission: BakedEmission;
  /** Luminance of linear emissive colour × area-mean emissive texture. */
  colourTex: number;
}

export interface SceneBakeResult {
  /** Keyed by material uid (tinted variants share it). */
  byUid: Map<string, SceneBakeEntry>;
  /** Scene-referred materials (by uid) looked for. */
  candidates: number;
}

const keyOf = (m: MapMaterial) => m.uid ?? `#${m.id}`;
const isEmitter = (m: MapMaterial | undefined) => !!m && (m.emissiveStrength ?? 0) > 0 && !!m.emissiveColor;
const lum = (c: ArrayLike<number>) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

const SRGB = Float32Array.from({ length: 256 }, (_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const LINEAR = Float32Array.from({ length: 256 }, (_, i) => i / 255);

function sampler(t: DecodedMip) {
  const lut = t.srgb ? SRGB : LINEAR;
  return (u: number, v: number, out: number[]) => {
    const x = Math.min(t.width - 1, Math.floor((u - Math.floor(u)) * t.width));
    const y = Math.min(t.height - 1, Math.floor((v - Math.floor(v)) * t.height));
    const i = (y * t.width + x) * 4;
    out[0] = lut[t.rgba[i]];
    out[1] = lut[t.rgba[i + 1]];
    out[2] = lut[t.rgba[i + 2]];
  };
}

/** Barycentric sample points of a triangle's texture mean. */
const BARY: [number, number][] = [
  [1 / 3, 1 / 3],
  [2 / 3, 1 / 6],
  [1 / 6, 2 / 3],
  [1 / 6, 1 / 6],
  [0.45, 0.45],
  [0.1, 0.45],
];

/** Hints the renderer reads the albedo as the glow texture for (map/materials.ts `hintHas`). */
const glowFromAlbedo = (m: MapMaterial) => {
  const h = (m.hint ?? '').toLowerCase();
  return h.includes('emissive') || h.includes('light');
};

export async function bakeSceneEmission(input: SceneBakeInput): Promise<SceneBakeResult> {
  const { materials } = input;
  const candidates = new Set<string>();
  for (const m of materials) if (isEmitter(m) && (m.emissiveSceneStrength ?? 0) > 0) candidates.add(keyOf(m));
  const byUid = new Map<string, SceneBakeEntry>();
  if (!candidates.size) return { byUid, candidates: 0 };

  const meshById = new Map(input.meshes.map((m) => [m.id, m]));
  const tris = new Map<string, number[]>();
  const texSum = new Map<string, { r: number; g: number; b: number; area: number }>();
  const decoded = new Map<number, Promise<DecodedMip | undefined>>();
  const tex = (id: number | undefined) => {
    if (id === undefined) return Promise.resolve(undefined);
    const hit = decoded.get(id);
    if (hit) return hit;
    const p = input.texture(id);
    decoded.set(id, p);
    return p;
  };
  const px = [0, 0, 0];
  const mk = [0, 0, 0];

  for (const pg of input.placements) {
    const slots = pg.materials.map((id, s) => (isEmitter(materials[id]) ? s : -1)).filter((s) => s >= 0);
    if (!slots.length) continue;
    const mesh = meshById.get(pg.mesh);
    if (mesh?.attributes.position.format !== 'f32x3') continue;
    const posB = input.bytes(mesh.attributes.position.view);
    const idxB = input.bytes(mesh.index.view);
    const instB = input.bytes(pg.instances);
    if (!posB || !idxB || !instB) continue;
    const pos = new DataView(posB.buffer, posB.byteOffset, posB.byteLength);
    const idx = new DataView(idxB.buffer, idxB.byteOffset, idxB.byteLength);
    const inst = new DataView(instB.buffer, instB.byteOffset, instB.byteLength);
    const uvA = mesh.attributes.uv0;
    const uvB = uvA ? input.bytes(uvA.view) : undefined;
    const uvD = uvB ? new DataView(uvB.buffer, uvB.byteOffset, uvB.byteLength) : undefined;
    const u32 = mesh.index.type === 'u32';
    const I = (k: number) => (u32 ? idx.getUint32(k * 4, true) : idx.getUint16(k * 2, true));
    const P = (i: number, c: number) => pos.getFloat32(i * 12 + c * 4, true);
    const UV = (i: number, c: number) => {
      if (!uvD || !uvA) return 0.5;
      return uvA.format === 'f32x2'
        ? uvD.getFloat32(i * 8 + c * 4, true)
        : halfToFloat(uvD.getUint16(i * 4 + c * 2, true));
    };
    const perInstance = pg.instances.byteLength >= pg.count * 64 ? 64 : 0;
    for (const slot of slots) {
      const m = materials[pg.materials[slot]];
      const key = keyOf(m);
      const measure = candidates.has(key);
      // local triangles (and, for measured materials, each triangle's texture mean)
      const local: number[] = [];
      const means: number[] = [];
      const emap = measure ? await tex(m.emissive ?? (glowFromAlbedo(m) ? m.albedo : undefined)) : undefined;
      const mask = emap && m.emissiveMask !== undefined ? await tex(m.emissiveMask) : undefined;
      const se = emap && sampler(emap);
      const sm = mask && sampler(mask);
      const sc = m.uv?.scale ?? [1, 1];
      const of = m.uv?.offset ?? [0, 0];
      for (const s of mesh.lods[0]?.submeshes ?? []) {
        if (s.slot !== slot) continue;
        for (let k = s.start; k + 2 < s.start + s.count; k += 3) {
          const v = [I(k), I(k + 1), I(k + 2)];
          for (const i of v) local.push(P(i, 0), P(i, 1), P(i, 2));
          if (!measure) continue;
          if (!se) {
            means.push(1, 1, 1);
            continue;
          }
          let r = 0;
          let g = 0;
          let b = 0;
          for (const [b1, b2] of BARY) {
            const b0 = 1 - b1 - b2;
            const u = (b0 * UV(v[0], 0) + b1 * UV(v[1], 0) + b2 * UV(v[2], 0)) * sc[0] + of[0];
            const w = (b0 * UV(v[0], 1) + b1 * UV(v[1], 1) + b2 * UV(v[2], 1)) * sc[1] + of[1];
            se(u, w, px);
            let f = 1;
            if (sm) {
              sm(u, w, mk);
              f = mk[0];
            }
            r += px[0] * f;
            g += px[1] * f;
            b += px[2] * f;
          }
          means.push(r / BARY.length, g / BARY.length, b / BARY.length);
        }
      }
      if (!local.length) continue;
      const list = tris.get(key) ?? [];
      if (!list.length) tris.set(key, list);
      const acc = texSum.get(key) ?? { r: 0, g: 0, b: 0, area: 0 };
      for (let n = 0; n < pg.count; n++) {
        const M = (c: number) =>
          perInstance ? inst.getFloat32((n * 16 + c) * 4, true) : c % 5 === 0 ? 1 : 0;
        const m0 = [M(0), M(1), M(2), M(4), M(5), M(6), M(8), M(9), M(10), M(12), M(13), M(14)];
        for (let t = 0; t < local.length; t += 9) {
          const w: number[] = [];
          for (let q = 0; q < 9; q += 3) {
            const x = local[t + q];
            const y = local[t + q + 1];
            const z = local[t + q + 2];
            w.push(
              m0[0] * x + m0[3] * y + m0[6] * z + m0[9],
              m0[1] * x + m0[4] * y + m0[7] * z + m0[10],
              m0[2] * x + m0[5] * y + m0[8] * z + m0[11],
            );
          }
          list.push(...w);
          if (!measure) continue;
          const ax = w[3] - w[0];
          const ay = w[4] - w[1];
          const az = w[5] - w[2];
          const bx = w[6] - w[0];
          const by = w[7] - w[1];
          const bz = w[8] - w[2];
          const area = Math.hypot(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx) / 2;
          const mi = (t / 9) * 3;
          acc.r += means[mi] * area;
          acc.g += means[mi + 1] * area;
          acc.b += means[mi + 2] * area;
          acc.area += area;
        }
      }
      if (measure) texSum.set(key, acc);
    }
  }

  const emitters: BakeEmitter[] = [...tris].map(([key, t]) => ({
    key,
    tris: Float32Array.from(t),
    measure: candidates.has(key),
  }));
  const measured = measureBakedEmission(emitters, input.field, input.options);
  for (const [key, emission] of measured) {
    const m = materials.find((x) => keyOf(x) === key && isEmitter(x));
    const t = texSum.get(key);
    if (!m?.emissiveColor || !t || !(t.area > 0)) continue;
    const c = m.emissiveColor;
    const colourTex = lum([(c[0] * t.r) / t.area, (c[1] * t.g) / t.area, (c[2] * t.b) / t.area]);
    if (!(colourTex > 1e-4)) continue;
    byUid.set(key, { scene: Math.max(0, emission.radiance) / colourTex, emission, colourTex });
  }
  return { byUid, candidates: candidates.size };
}

// ─────────────── builder glue ───────────────

/** `bytes` over the builder's packed buffers (each pushed view is one chunk at its offset). */
export function packedBytes(buffers: { chunks: Uint8Array[] }[]): (v: BufferView) => Uint8Array | undefined {
  const starts = new Map<number, Map<number, Uint8Array>>();
  return (v) => {
    let s = starts.get(v.buffer);
    if (!s) {
      s = new Map();
      let o = 0;
      for (const c of buffers[v.buffer]?.chunks ?? []) {
        s.set(o, c);
        o += c.length;
      }
      starts.set(v.buffer, s);
    }
    const c = s.get(v.byteOffset);
    return c && c.length >= v.byteLength ? c.subarray(0, v.byteLength) : undefined;
  };
}

const concat = (chunks: Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
};

/** The GI probe field of the lighting files the builder wrote (lighting.json + its GI buffer). */
export function lightingProbeField(
  files: Map<string, Uint8Array[]>,
  jsonUri: string,
): ProbeField | undefined {
  const json = files.get(jsonUri);
  if (!json) return undefined;
  const lighting = JSON.parse(new TextDecoder().decode(concat(json))) as MapLighting;
  const gi = lighting.gi ?? [];
  if (!gi.length) return undefined;
  const uri = lighting.buffers?.[gi[0].irradiance.buffer]?.uri;
  const bin = uri ? files.get(uri) : undefined;
  if (!bin) return undefined;
  const volumes = gi.filter((v) =>
    [v.irradiance, v.distance, v.probes].every((x) => x.buffer === gi[0].irradiance.buffer),
  );
  return giProbeField(volumes, concat(bin));
}

/** The first mip of at most 256 × 256 texels, decoded to 8-bit RGBA (texture means only). */
export async function decodeSmallMip(t: SanitizedTexture | undefined): Promise<DecodedMip | undefined> {
  if (!t?.mips.length) return undefined;
  const mi = Math.max(
    0,
    t.mips.findIndex((m) => m.width <= 256 && m.height <= 256),
  );
  const mip = t.mips[mi];
  if (t.format === 'rgba8')
    return {
      rgba: t.data.subarray(mip.byteOffset, mip.byteOffset + mip.byteLength),
      width: mip.width,
      height: mip.height,
      srgb: t.srgb,
    };
  const payload: TexturePayload = {
    format: t.format,
    formatCode: 0,
    rawWidth: t.width,
    rawHeight: t.height,
    mipShift: 0,
    width: t.width,
    height: t.height,
    texType: 0,
    data: t.data,
    mips: t.mips.map((m) => ({
      offset: m.byteOffset,
      byteLength: m.byteLength,
      width: m.width,
      height: m.height,
    })),
  };
  try {
    const d = await decodeTextureRgba(payload, mi);
    return d && { ...d, srgb: t.srgb };
  } catch {
    return undefined;
  }
}

/**
 * Writes `emissiveSceneBaked` on every scene-referred material (all tinted variants of a uid):
 * - measured: the bake's value;
 * - not seen by the probes: scene strength × the median of (baked / scene strength) over the map's measured
 *   materials. Judgement (unit 69): on five maps the bake put 15 of 16 nonzero materials 1.9 to 12 EV below
 *   unit 66's scene strength × C_scene, so the map's own median is the closer guess. A map with no
 *   measured material keeps unit 66's estimate (no field).
 */
export function applyBakedEmission(
  materials: MapMaterial[],
  res: SceneBakeResult,
): { measured: number; inferred: number; ratio?: number } {
  const ss = (m: MapMaterial) => m.emissiveSceneStrength ?? 0;
  const ratios: number[] = [];
  const seen = new Set<string>();
  for (const m of materials) {
    const e = ss(m) > 0 && m.uid !== undefined ? res.byUid.get(m.uid) : undefined;
    if (!e || seen.has(m.uid as string)) continue;
    seen.add(m.uid as string);
    ratios.push(e.scene / ss(m));
  }
  ratios.sort((a, b) => a - b);
  const n = ratios.length;
  const ratio = n ? (n % 2 ? ratios[(n - 1) / 2] : (ratios[n / 2 - 1] + ratios[n / 2]) / 2) : undefined;
  const inferredUids = new Set<string>();
  for (const m of materials) {
    if (!(ss(m) > 0)) continue;
    const e = m.uid !== undefined ? res.byUid.get(m.uid) : undefined;
    if (e) m.emissiveSceneBaked = Number(e.scene.toPrecision(4));
    else if (ratio !== undefined) {
      m.emissiveSceneBaked = Number((ss(m) * ratio).toPrecision(4));
      inferredUids.add(m.uid ?? `#${m.id}`);
    }
  }
  return { measured: n, inferred: inferredUids.size, ratio };
}
