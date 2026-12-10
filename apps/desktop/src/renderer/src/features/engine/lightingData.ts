/**
 * Map lighting data (unit 38): loads `lighting.json` + `lighting-gi.bin` next to a MapScene manifest,
 * packs every DDGI volume into shared GPU atlases and keeps a CPU-side probe summary for exposure and
 * for the ambient light of objects that do not run the GI shader.
 *
 * Atlases are built in "probe tiles": volume v owns a rectangle of counts[0] × counts[1]·counts[2] tiles
 * (shelf packed). The irradiance atlas (BC6H, 8×8 texels per tile) uploads as one compressed texture
 * when EXT_texture_compression_bptc is available (GI is skipped otherwise). The distance atlas (RG16F)
 * is uploaded at 16×16 per tile or resampled to 8×8 (quality), the probe data (RGBA16F) at 1 texel.
 * The sky panorama (lighting v3, unit 53: BC6H 4096×2048, its own file) is fetched alongside the GI
 * binary and uploaded as one compressed texture (skipped without BPTC: the analytic sky stays).
 */
import type {
  MapEnvironment,
  MapGiVolume,
  MapLight,
  MapLighting,
  MapSkyEstimate,
  MapSkyPanorama,
  Vec3,
} from '@r6/shared';
import * as THREE from 'three';
import { recordFallback } from '../diagnostics/fallbacks';
import type { LoadedMap } from './context';
import { MAX_GI_VOLUMES } from './lightingShader';
import { releaseAfterUpload } from './map/textures';
import { memoryFlags } from './memoryFlags';
import { tagTexture } from './memoryStats';

export const LIGHTING_FORMAT = 'r6-lighting';
export const SUPPORTED_LIGHTING_VERSION = 4;

export interface GiGpu {
  irr: THREE.CompressedTexture;
  dist: THREE.DataTexture | null;
  probe: THREE.DataTexture;
  vol: THREE.DataTexture;
  count: number;
  irrSize: [number, number];
  distSize: [number, number];
  distTexels: number;
  bytes: number;
  dispose(): void;
}

export interface ProbeSummary {
  up: Vec3;
  down: Vec3;
  side: Vec3;
}

export interface CpuVolume {
  v: MapGiVolume;
  /** replay → local rotation (transpose of v.rotation), row-major. */
  inv: number[];
  probes: Uint16Array;
  summary: Uint16Array | null;
}

export interface MapLightingState {
  data: MapLighting;
  lights: MapLight[];
  sky?: MapSkyEstimate;
  /** The map's sun / sky / tone / grading settings (lighting v2, unit 47). */
  environment?: MapEnvironment;
  /** Grading LUT strip, RGBA8 256×16 (copied out of the binary). */
  lut?: Uint8Array;
  /** Sky panorama on the GPU (BC6H, lat-long upper hemisphere) and its settings (lighting v3). */
  skyPano?: { tex: THREE.CompressedTexture; pano: MapSkyPanorama };
  gpu: GiGpu | null;
  /** Why GI is not on the GPU (stats). */
  giSkipped?: string;
  /** GI summary at a replay-frame point (finest covering volume, trilinear over active probes). */
  sample(p: Readonly<Vec3>): ProbeSummary | null;
  loadMs: number;
  /** Load phases (ms): json, bin, cpu, gpu. */
  timings: Record<string, number>;
  dispose(): void;
}

const half = THREE.DataUtils.fromHalfFloat;
const toHalf = THREE.DataUtils.toHalfFloat;

/** Shelf-pack rectangles (w × h tiles) into a strip `width` tiles wide; returns origins and height. */
export function packTiles(
  rects: { w: number; h: number }[],
  width: number,
): { at: [number, number][]; height: number } {
  const order = rects.map((_, i) => i).sort((a, b) => rects[b].h - rects[a].h || rects[b].w - rects[a].w);
  const at: [number, number][] = rects.map(() => [0, 0]);
  let x = 0;
  let y = 0;
  let shelf = 0;
  for (const i of order) {
    const r = rects[i];
    if (r.w > width) throw new Error(`tile rect ${r.w} wider than atlas ${width}`);
    if (x + r.w > width) {
      y += shelf;
      x = 0;
      shelf = 0;
    }
    at[i] = [x, y];
    x += r.w;
    shelf = Math.max(shelf, r.h);
  }
  return { at, height: y + shelf };
}

/** Octahedral encode (standard map, +Z centre). */
function octEncode(x: number, y: number, z: number): [number, number] {
  const l = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let u = x / l;
  let v = y / l;
  if (z < 0) {
    const uu = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1);
    const vv = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
    u = uu;
    v = vv;
  }
  return [u, v];
}
function octDecode(u: number, v: number): [number, number, number] {
  let x = u;
  let y = v;
  const z = 1 - Math.abs(u) - Math.abs(v);
  if (z < 0) {
    x = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1);
    y = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
  }
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

/** Half → float lookup (65536 entries, built on first use). */
let HALF_LUT: Float32Array | null = null;
function halfLut(): Float32Array {
  if (!HALF_LUT) {
    HALF_LUT = new Float32Array(65536);
    for (let i = 0; i < 65536; i++) HALF_LUT[i] = half(i);
  }
  return HALF_LUT;
}

/**
 * Resampler for RG16F octahedral tiles: `src` texels (incl. the 1-texel RTXGI border) → `dst` texels.
 * Bilinear in the source interior along the same direction; borders mirror the opposite interior edge
 * (RTXGI border update). The direction mapping is the same for every probe, so it is tabulated once.
 * Returned function: (src, srcOffset, srcRowStride, dst, dstOffset, dstRowStride) in RG pairs (u16).
 */
export function octResampler(
  srcTexels: number,
  dstTexels: number,
): (src: Uint16Array, so: number, sStride: number, dst: Uint16Array, dOff: number, dStride: number) => void {
  const si = srcTexels - 2;
  const di = dstTexels - 2;
  const n = dstTexels - 1;
  // interior: 4 source texel offsets (in texels, incl. border) + weights per dst interior texel
  const idx = new Int32Array(di * di * 4 * 2);
  const wts = new Float32Array(di * di * 4);
  for (let ty = 0; ty < di; ty++)
    for (let tx = 0; tx < di; tx++) {
      const [dx, dy, dz] = octDecode(((tx + 0.5) / di) * 2 - 1, ((ty + 0.5) / di) * 2 - 1);
      const [u, v] = octEncode(dx, dy, dz);
      const fx = Math.min(si - 1, Math.max(0, ((u + 1) / 2) * si - 0.5));
      const fy = Math.min(si - 1, Math.max(0, ((v + 1) / 2) * si - 0.5));
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = Math.min(si - 1, x0 + 1);
      const y1 = Math.min(si - 1, y0 + 1);
      const ax = fx - x0;
      const ay = fy - y0;
      const k = ty * di + tx;
      const pts = [
        [x0, y0, (1 - ax) * (1 - ay)],
        [x1, y0, ax * (1 - ay)],
        [x0, y1, (1 - ax) * ay],
        [x1, y1, ax * ay],
      ];
      pts.forEach(([x, y, w], j) => {
        idx[(k * 4 + j) * 2] = x + 1;
        idx[(k * 4 + j) * 2 + 1] = y + 1;
        wts[k * 4 + j] = w;
      });
    }
  // border texel → interior texel it copies
  const border: [number, number, number, number][] = [];
  for (let i = 1; i < n; i++) {
    border.push([i, 0, n - i, 1], [i, n, n - i, n - 1], [0, i, 1, n - i], [n, i, n - 1, n - i]);
  }
  border.push([0, 0, n - 1, n - 1], [n, 0, 1, n - 1], [0, n, n - 1, 1], [n, n, 1, 1]);
  const lut = halfLut();
  return (src, so, sStride, dst, dOff, dStride) => {
    for (let ty = 0; ty < di; ty++)
      for (let tx = 0; tx < di; tx++) {
        const k = ty * di + tx;
        let r = 0;
        let g = 0;
        for (let j = 0; j < 4; j++) {
          const w = wts[k * 4 + j];
          if (w === 0) continue;
          const o = so + (idx[(k * 4 + j) * 2 + 1] * sStride + idx[(k * 4 + j) * 2]) * 2;
          r += w * lut[src[o]];
          g += w * lut[src[o + 1]];
        }
        const d = dOff + ((ty + 1) * dStride + tx + 1) * 2;
        dst[d] = toHalf(r);
        dst[d + 1] = toHalf(g);
      }
    for (const [bx, by, ix, iy] of border) {
      const d = dOff + (by * dStride + bx) * 2;
      const s2 = dOff + (iy * dStride + ix) * 2;
      dst[d] = dst[s2];
      dst[d + 1] = dst[s2 + 1];
    }
  };
}

/**
 * Unit 60: a volume's probe ray length (m), the largest mean distance its distance atlas stores. The bake
 * ends every ray there (the game's probe update traces to the volume's `probeMaxRayDistance` and gives a
 * miss the sky), so texels at the cap are misses: 2.598 m for the 1 m volumes and 10.39 m for the 4 m ones
 * on every corpus map checked (1.5 · √3 · spacing). A sparse scan is enough: 30–80 % of texels sit at the cap.
 * Positive half floats order like their bit patterns, so the scan compares raw values.
 */
export function maxRayDistance(v: MapGiVolume, dv: DataView): number {
  const n = Math.floor(v.distance.byteLength / 4);
  const step = Math.max(1, Math.floor(n / 65536)) | 1;
  let max = 0;
  for (let i = 0; i < n; i += step) {
    const h = dv.getUint16(v.distance.byteOffset + i * 4, true);
    if (h < 0x7c00 && h > max) max = h;
  }
  const d = 2 * half(max);
  return d > 0 ? d : 1.5 * Math.sqrt(3) * Math.max(...v.spacing);
}

export interface BuildGiOptions {
  /** 0 = skip the distance atlas, 8 = resample, 16 = native. */
  distTexels: 0 | 8 | 16;
  maxTextureSize: number;
  bptc: boolean;
}

/** Build GPU atlases for (up to MAX_GI_VOLUMES) volumes. */
export function buildGiGpu(vols: MapGiVolume[], bin: Uint8Array, o: BuildGiOptions): GiGpu {
  const use = vols.slice(0, MAX_GI_VOLUMES);
  const IT = use[0]?.irradiance.probeTexels ?? 8;
  const DT0 = use[0]?.distance.probeTexels ?? 16;
  const DT = o.distTexels === 16 ? DT0 : o.distTexels;
  const rects = use.map((v) => ({ w: v.counts[0], h: v.counts[1] * v.counts[2] }));
  const total = rects.reduce((s, r) => s + r.w * r.h, 0);
  const maxW = Math.floor(o.maxTextureSize / Math.max(IT, DT || 1));
  let width = Math.min(maxW, Math.max(...rects.map((r) => r.w), Math.ceil(Math.sqrt(total) * 1.2)));
  width = Math.ceil(width / 2) * 2; // whole BC6H blocks for odd tile counts are fine; keep even anyway
  const { at, height } = packTiles(rects, width);
  if (height * Math.max(IT, DT || 1) > o.maxTextureSize)
    throw new Error(`GI atlas too tall (${height} tiles)`);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  // irradiance: copy BC6H block rows (IT/4 blocks per tile side)
  const bpt = IT / 4;
  const irrW = width * IT;
  const irrH = height * IT;
  const irrBlocksW = width * bpt;
  const irr = new Uint8Array(irrBlocksW * height * bpt * 16);
  // probe data
  const probe = new Uint16Array(width * height * 4);
  for (let p = 3; p < probe.length; p += 4) probe[p] = toHalf(1); // empty tiles = inactive
  // distance
  const distW = width * DT;
  const distH = height * DT;
  const dist = DT ? new Uint16Array(distW * distH * 2) : null;
  const volTable = new Float32Array(6 * MAX_GI_VOLUMES * 4);
  use.forEach((v, i) => {
    const [ox, oy] = at[i];
    const [nx, ny, nz] = v.counts;
    const rows = ny * nz;
    // BC6H rows
    const srcBlocksW = nx * bpt;
    for (let r = 0; r < rows * bpt; r++) {
      const src = v.irradiance.byteOffset + r * srcBlocksW * 16;
      const dst = ((oy * bpt + r) * irrBlocksW + ox * bpt) * 16;
      irr.set(bin.subarray(src, src + srcBlocksW * 16), dst);
    }
    // probe data
    for (let r = 0; r < rows; r++)
      for (let x = 0; x < nx; x++) {
        const s = v.probes.byteOffset + (r * nx + x) * 8;
        const d = ((oy + r) * width + ox + x) * 4;
        for (let c = 0; c < 4; c++) probe[d + c] = dv.getUint16(s + c * 2, true);
      }
    // distance
    if (dist) {
      const SW = v.distance.width;
      const ST = v.distance.probeTexels;
      if (DT === ST) {
        for (let y = 0; y < rows * ST; y++) {
          const s = v.distance.byteOffset + y * SW * 4;
          const d = ((oy * DT + y) * distW + ox * DT) * 2;
          dist.set(new Uint16Array(bin.buffer.slice(bin.byteOffset + s, bin.byteOffset + s + SW * 4)), d);
        }
      } else {
        const resample = octResampler(ST, DT);
        const src = new Uint16Array(
          bin.buffer.slice(
            bin.byteOffset + v.distance.byteOffset,
            bin.byteOffset + v.distance.byteOffset + v.distance.byteLength,
          ),
        );
        for (let r = 0; r < rows; r++)
          for (let x = 0; x < nx; x++)
            resample(
              src,
              (r * ST * SW + x * ST) * 2,
              SW,
              dist,
              ((oy + r) * DT * distW + (ox + x) * DT) * 2,
              distW,
            );
      }
    }
    // volume table: origin+gamma, replay→local rows + spacing, counts + normal bias, tile origin + reach +
    // view bias
    const R = v.rotation;
    const row = i * 6 * 4;
    const put = (k: number, a: number, b: number, c: number, d: number) => {
      const o4 = row + k * 4;
      volTable[o4] = a;
      volTable[o4 + 1] = b;
      volTable[o4 + 2] = c;
      volTable[o4 + 3] = d;
    };
    put(0, v.origin[0], v.origin[1], v.origin[2], v.params.irradianceGamma);
    // replay → local = transpose(local → replay); row k of the inverse = column k of R
    put(1, R[0], R[3], R[6], v.spacing[0]);
    put(2, R[1], R[4], R[7], v.spacing[1]);
    put(3, R[2], R[5], R[8], v.spacing[2]);
    // unit 70: the volume's own probe biases (RTXGI probeNormalBias / probeViewBias, metres); the game's
    // GI resolve offsets the lookup point by N · normal bias − camera forward · view bias
    put(4, nx, ny, nz, v.params.normalBias);
    // unit 60: the bake's ray length (the largest stored distance; rays that end there missed)
    put(5, ox, oy, maxRayDistance(v, dv), v.params.viewBias);
  });
  const irrTex = new THREE.CompressedTexture(
    [{ data: irr, width: irrW, height: irrH }],
    irrW,
    irrH,
    THREE.RGB_BPTC_UNSIGNED_Format,
  );
  irrTex.minFilter = THREE.LinearFilter;
  irrTex.magFilter = THREE.LinearFilter;
  irrTex.generateMipmaps = false;
  irrTex.colorSpace = THREE.NoColorSpace;
  irrTex.needsUpdate = true;
  const mk = (
    data: ArrayBufferView,
    w: number,
    h: number,
    format: THREE.PixelFormat,
    type: THREE.TextureDataType,
    filter: THREE.MagnificationTextureFilter,
  ) => {
    const t = new THREE.DataTexture(data as never, w, h, format, type);
    t.minFilter = filter;
    t.magFilter = filter;
    t.generateMipmaps = false;
    t.colorSpace = THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const probeTex = mk(probe, width, height, THREE.RGBAFormat, THREE.HalfFloatType, THREE.NearestFilter);
  const distTex = dist
    ? mk(dist, distW, distH, THREE.RGFormat, THREE.HalfFloatType, THREE.LinearFilter)
    : null;
  const volTex = mk(volTable, 6, MAX_GI_VOLUMES, THREE.RGBAFormat, THREE.FloatType, THREE.NearestFilter);
  tagGiTextures(irrTex, distTex, probeTex, volTex);
  return giGpu(irrTex, distTex, probeTex, volTex, {
    count: use.length,
    irrSize: [irrW, irrH],
    distSize: [distW, distH],
    distTexels: DT,
    bytes: irr.length + probe.byteLength + (dist?.byteLength ?? 0) + volTable.byteLength,
  });
}

/**
 * Memory unit: the GiGpu object is built outside `buildGiGpu` so its `dispose` closure does not share that
 * function's scope: the scope holds the whole GI binary (`bin`, ~140 MB on Chalet) and the irradiance
 * blocks, which a closure created there would keep alive for the life of the map.
 */
function giGpu(
  irr: THREE.CompressedTexture,
  dist: THREE.DataTexture | null,
  probe: THREE.DataTexture,
  vol: THREE.DataTexture,
  o: Pick<GiGpu, 'count' | 'irrSize' | 'distSize' | 'distTexels' | 'bytes'>,
): GiGpu {
  return {
    irr,
    dist,
    probe,
    vol,
    ...o,
    dispose() {
      irr.dispose();
      dist?.dispose();
      probe.dispose();
      vol.dispose();
    },
  };
}

export function cpuVolumes(vols: MapGiVolume[], bin: Uint8Array): CpuVolume[] {
  const u16 = (view: { byteOffset: number; byteLength: number }) =>
    new Uint16Array(
      bin.buffer.slice(bin.byteOffset + view.byteOffset, bin.byteOffset + view.byteOffset + view.byteLength),
    );
  return vols.map((v) => {
    const R = v.rotation;
    return {
      v,
      inv: [R[0], R[3], R[6], R[1], R[4], R[7], R[2], R[5], R[8]],
      probes: u16(v.probes),
      summary: v.summary ? u16(v.summary) : null,
    };
  });
}

/** Trilinear GI summary at p from the first (finest) covering volume with a summary. */
export function sampleSummary(vols: CpuVolume[], p: Readonly<Vec3>): ProbeSummary | null {
  for (const c of vols) {
    if (!c.summary) continue;
    const v = c.v;
    const d = [p[0] - v.origin[0], p[1] - v.origin[1], p[2] - v.origin[2]];
    const g = [0, 1, 2].map(
      (k) =>
        (c.inv[k * 3] * d[0] + c.inv[k * 3 + 1] * d[1] + c.inv[k * 3 + 2] * d[2]) / v.spacing[k] +
        (v.counts[k] - 1) / 2,
    );
    if (g.some((x, k) => x < -0.5 || x > v.counts[k] - 0.5)) continue;
    const base = g.map((x, k) => Math.max(0, Math.min(v.counts[k] - 1, Math.floor(x))));
    const a = g.map((x, k) => Math.max(0, Math.min(1, x - base[k])));
    const acc = { up: [0, 0, 0], down: [0, 0, 0], side: [0, 0, 0] };
    let wsum = 0;
    for (let i = 0; i < 8; i++) {
      const off = [i & 1, (i >> 1) & 1, (i >> 2) & 1];
      const pc = base.map((b, k) => Math.min(v.counts[k] - 1, b + off[k]));
      const idx = (pc[2] * v.counts[1] + pc[1]) * v.counts[0] + pc[0];
      if (half(c.probes[idx * 4 + 3]) > 0.5) continue;
      const w = off.reduce((s, o, k) => s * (o ? a[k] : 1 - a[k]), 1);
      if (w <= 0) continue;
      wsum += w;
      for (let k = 0; k < 3; k++) {
        acc.up[k] += w * half(c.summary[idx * 12 + k]);
        acc.down[k] += w * half(c.summary[idx * 12 + 4 + k]);
        acc.side[k] += w * half(c.summary[idx * 12 + 8 + k]);
      }
    }
    if (wsum <= 1e-4) continue;
    const f = (x: number[]) => x.map((y) => y / wsum) as Vec3;
    return { up: f(acc.up), down: f(acc.down), side: f(acc.side) };
  }
  return null;
}

export interface LoadLightingOptions extends Omit<BuildGiOptions, 'maxTextureSize' | 'bptc'> {
  renderer: THREE.WebGLRenderer;
  signal?: AbortSignal;
  /** Skip GPU GI entirely (low quality without GI). */
  gi: boolean;
}

interface LightingFiles {
  data: MapLighting;
  bin: Uint8Array;
  /** Sky panorama blocks (null: none, or the fetch failed: the sky stays analytic). */
  sky: Uint8Array | null;
}

async function fetchLightingFiles(
  baseUrl: string,
  uri: string,
  signal?: AbortSignal,
): Promise<LightingFiles> {
  const get = async (u: string) => {
    const r = await fetch(baseUrl + u, { signal, priority: 'high' });
    if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
    return r;
  };
  const data = (await (await get(uri)).json()) as MapLighting;
  if (data.format !== LIGHTING_FORMAT || data.version > SUPPORTED_LIGHTING_VERSION)
    throw new Error(`unsupported lighting ${data.format} v${data.version}`);
  const pano = data.environment?.sky;
  const skyBuf = pano ? data.buffers[pano.data.buffer] : undefined;
  // in parallel with the GI binary (which is the larger file): the sky adds no load time
  const skyP = skyBuf
    ? get(skyBuf.uri)
        .then(async (r) => new Uint8Array(await r.arrayBuffer()))
        .catch((e) => {
          if (signal?.aborted) throw e;
          console.warn('[lighting] sky panorama unavailable', e);
          recordFallback('lighting', 'sky panorama', 'estimated sky colour', e); // unit 124
          return null;
        })
    : Promise.resolve(null);
  let bin = new Uint8Array(0);
  if (data.buffers[0] && pano?.data.buffer !== 0 && (data.gi.length || data.environment?.lut))
    bin = new Uint8Array(await (await get(data.buffers[0].uri)).arrayBuffer());
  return { data, bin, sky: await skyP };
}

/** The one prefetch in flight (or done, not yet taken): scene url + lighting uri → files. */
let prefetch: { key: string; files: Promise<LightingFiles> } | null = null;

/**
 * Start fetching a scene's lighting files now, alongside its geometry and textures, so they do not queue
 * behind the texture stream on the asset protocol (they used to arrive 10–20 s after the map). The next
 * `loadMapLighting` of the same scene takes the result; another scene's prefetch replaces it.
 */
export function prefetchMapLighting(manifest: { lighting?: { uri?: string } }, baseUrl: string): void {
  const uri = manifest.lighting?.uri;
  if (!uri) return;
  const key = baseUrl + uri;
  if (prefetch?.key === key) return;
  const files = fetchLightingFiles(baseUrl, uri);
  files.catch(() => {
    if (prefetch?.files === files) prefetch = null; // loadMapLighting fetches again
  });
  prefetch = { key, files };
}

/** Fetch and prepare a map's lighting; null when the scene has none (old caches, mock scenes). */
export async function loadMapLighting(
  map: LoadedMap,
  o: LoadLightingOptions,
): Promise<MapLightingState | null> {
  const ref = map.manifest.lighting;
  if (!ref?.uri) return null;
  const t0 = performance.now();
  const timings: Record<string, number> = {};
  let tp = t0;
  const mark = (k: string) => {
    const now = performance.now();
    timings[k] = Math.round(now - tp);
    tp = now;
  };
  const key = map.baseUrl + ref.uri;
  let files: LightingFiles | null = null;
  if (prefetch?.key === key) {
    const pending = prefetch.files;
    prefetch = null; // taken: a later reload (quality change) fetches again, the bin is not kept around
    files = await pending.catch(() => null);
    timings.prefetched = 1;
  }
  files ??= await fetchLightingFiles(map.baseUrl, ref.uri, o.signal);
  const data = files.data;
  let bin = files.bin;
  let skyBytes = files.sky;
  files = null;
  o.signal?.throwIfAborted();
  mark('files');
  const vols = data.gi.filter((v) => v.irradiance.byteOffset + v.irradiance.byteLength <= bin.length);
  const cpu = cpuVolumes(vols, bin);
  const lutView = data.environment?.lut?.data;
  const lut =
    lutView && lutView.byteLength === 256 * 16 * 4 && lutView.byteOffset + lutView.byteLength <= bin.length
      ? bin.slice(lutView.byteOffset, lutView.byteOffset + lutView.byteLength)
      : undefined;
  mark('cpu');
  let gpu: GiGpu | null = null;
  let giSkipped: string | undefined;
  const gl = o.renderer.getContext();
  const bptc = !!gl.getExtension('EXT_texture_compression_bptc');
  if (!o.gi) giSkipped = 'off (quality)';
  else if (!vols.length) giSkipped = 'no GI volumes';
  else if (!bptc) giSkipped = 'EXT_texture_compression_bptc unavailable';
  else {
    try {
      gpu = buildGiGpu(vols, bin, {
        distTexels: o.distTexels,
        maxTextureSize: o.renderer.capabilities.maxTextureSize,
        bptc,
      });
    } catch (e) {
      giSkipped = (e as Error).message;
    }
  }
  bin = new Uint8Array(0);
  const pano = data.environment?.sky;
  const skyTex = bptc && pano && skyBytes ? skyPanoramaTexture(pano, skyBytes) : null;
  skyBytes = null;
  mark('gpu');
  return {
    data,
    lights: data.lights.filter((l) => !l.bakeOnly),
    sky: data.sky,
    environment: data.environment,
    lut,
    skyPano: skyTex && pano ? { tex: skyTex, pano } : undefined,
    gpu,
    giSkipped,
    sample: (p) => sampleSummary(cpu, p),
    loadMs: Math.round(performance.now() - t0),
    timings,
    dispose: () => {
      gpu?.dispose();
      skyTex?.dispose();
    },
  };
}

/**
 * The sky panorama as a GPU texture: one BC6H mip (sampled without mips: the visible sky is magnified,
 * 11 texels per degree), wrapping around in u, clamped in v (row 0 = horizon). Null when the view does
 * not hold a whole `width × height` block image.
 */
export function skyPanoramaTexture(pano: MapSkyPanorama, bytes: Uint8Array): THREE.CompressedTexture | null {
  const { width, height, byteOffset, byteLength } = pano.data;
  const need = Math.ceil(width / 4) * Math.ceil(height / 4) * 16;
  if (byteLength !== need || byteOffset + byteLength > bytes.length) return null;
  const tex = new THREE.CompressedTexture(
    [{ data: bytes.subarray(byteOffset, byteOffset + byteLength), width, height }],
    width,
    height,
    THREE.RGB_BPTC_UNSIGNED_Format,
  );
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.name = 'sky-panorama';
  tagTexture(tex, 'sky');
  if (memoryFlags.releaseGiCpu) releaseAfterUpload(tex);
  tex.needsUpdate = true;
  return tex;
}

/** Memory unit: GI textures under their own memory categories (`engine.memory`). */
function tagGiTextures(
  irr: THREE.Texture,
  dist: THREE.Texture | null,
  probe: THREE.Texture,
  vol: THREE.Texture,
): void {
  tagTexture(irr, 'gi:irradiance');
  // nothing reads the BC6H blocks back (fx occlusion reads the probe and distance data on the CPU)
  if (memoryFlags.releaseGiCpu) releaseAfterUpload(irr);
  if (dist) tagTexture(dist, 'gi:distance');
  tagTexture(probe, 'gi:probe');
  tagTexture(vol, 'gi:volumes');
}
