/**
 * Sun / sky estimate from the baked GI (docs/research/lighting.md §sun). The map forges hold no sun,
 * sky or fog entity, but the DDGI probes saw the sky: the top probe layer of the coarsest volume looks
 * at open sky, and its low-elevation irradiance is brightest towards the sun (circumsolar sky, sunlit
 * walls). The azimuth is the circular mean of (irradiance − min) around the horizon.
 */
import type { MapGiVolume, MapSkyEstimate } from '@r6/shared';
import { decodeBc6hBlock, floatToHalf, halfToFloat } from './bc6h';

const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Standard octahedral map: unit direction → (u, v) in [−1, 1]². */
export function octEncode(d: readonly number[]): [number, number] {
  const l = Math.abs(d[0]) + Math.abs(d[1]) + Math.abs(d[2]) || 1;
  let u = d[0] / l;
  let v = d[1] / l;
  if (d[2] < 0) {
    const uu = (1 - Math.abs(v)) * (u >= 0 ? 1 : -1);
    const vv = (1 - Math.abs(u)) * (v >= 0 ? 1 : -1);
    u = uu;
    v = vv;
  }
  return [u, v];
}

/** Reads single irradiance texels of a volume (decodes BC6H blocks on demand, cached). */
export class IrradianceReader {
  private blocks = new Map<number, Uint16Array>();
  private readonly wb: number;
  constructor(
    private bin: Uint8Array,
    private vol: MapGiVolume,
  ) {
    this.wb = vol.irradiance.width / 4;
  }

  /** Drop decoded blocks (bounded memory on long sweeps). */
  clear(): void {
    this.blocks.clear();
  }

  /** Stored (gamma-encoded) RGB of atlas texel (x, y). */
  texel(x: number, y: number): [number, number, number] {
    const b = (y >> 2) * this.wb + (x >> 2);
    let px = this.blocks.get(b);
    if (!px) {
      px = new Uint16Array(48);
      decodeBc6hBlock(this.bin, this.vol.irradiance.byteOffset + b * 16, false, px);
      this.blocks.set(b, px);
    }
    const t = ((y & 3) * 4 + (x & 3)) * 3;
    return [halfToFloat(px[t]), halfToFloat(px[t + 1]), halfToFloat(px[t + 2])];
  }

  /** Decoded irradiance (GI units: 2π · stored^gamma) of probe `index` towards replay-frame `dir`. */
  irradiance(index: number, dir: readonly number[]): [number, number, number] {
    const v = this.vol;
    const R = v.rotation;
    const local = [0, 1, 2].map((c) => R[c] * dir[0] + R[3 + c] * dir[1] + R[6 + c] * dir[2]);
    const [u, w] = octEncode(local);
    const T = v.irradiance.probeTexels;
    const inner = T - 2;
    const fx = Math.min(inner - 1, Math.max(0, Math.floor(((u + 1) / 2) * inner)));
    const fy = Math.min(inner - 1, Math.max(0, Math.floor(((w + 1) / 2) * inner)));
    const nx = v.counts[0];
    const s = this.texel((index % nx) * T + 1 + fx, Math.floor(index / nx) * T + 1 + fy);
    const g = v.params.irradianceGamma;
    return s.map((x) => 2 * Math.PI * x ** g) as [number, number, number];
  }
}

/** Sky estimate from the coarsest (then largest) volume; undefined without GI. */
export function estimateSky(bin: Uint8Array, volumes: MapGiVolume[]): MapSkyEstimate | undefined {
  const vol = [...volumes].sort(
    (a, b) =>
      Math.min(...b.spacing) - Math.min(...a.spacing) ||
      b.counts[0] * b.counts[1] * b.counts[2] - a.counts[0] * a.counts[1] * a.counts[2],
  )[0];
  if (!vol) return undefined;
  const [nx, ny, nz] = vol.counts;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const top = nz - 1;
  const idx: number[] = [];
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++) {
      const k = (top * ny + j) * nx + i;
      if (halfToFloat(dv.getUint16(vol.probes.byteOffset + k * 8 + 6, true)) === 0) idx.push(k);
    }
  if (idx.length < 4) return undefined;
  const step = Math.max(1, Math.floor(idx.length / 400));
  const sample = idx.filter((_, n) => n % step === 0);
  const r = new IrradianceReader(bin, vol);
  const mean = (dir: number[]) => {
    const acc = [0, 0, 0];
    for (const k of sample) {
      const e = r.irradiance(k, dir);
      for (let c = 0; c < 3; c++) acc[c] += e[c] / sample.length;
    }
    return acc as [number, number, number];
  };
  const az: number[] = [];
  for (let a = 0; a < 24; a++) {
    const t = (a / 24) * 2 * Math.PI;
    const d = [Math.cos(t), Math.sin(t), 0.35];
    const l = Math.hypot(d[0], d[1], d[2]);
    az.push(lum(mean(d.map((x) => x / l))));
  }
  const mn = Math.min(...az);
  const mx = Math.max(...az);
  let cx = 0;
  let cy = 0;
  az.forEach((v, a) => {
    const t = (a / 24) * 2 * Math.PI;
    cx += (v - mn) * Math.cos(t);
    cy += (v - mn) * Math.sin(t);
  });
  const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
  return {
    sunAzimuth: r6(Math.atan2(cy, cx)),
    asymmetry: r6(mn > 0 ? mx / mn : 1),
    up: mean([0, 0, 1]).map(r6) as [number, number, number],
    down: mean([0, 0, -1]).map(r6) as [number, number, number],
    volume: vol.uid,
  };
}

const HORIZONTAL = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
];

/**
 * Per-probe summary (MapGiVolume.summary): RGBA16F x 3 per probe = E(+Z), E(-Z), mean horizontal E
 * (replay-frame directions, GI units). `irradiance` is the BC6H section of this volume alone.
 */
export function probeSummary(irradiance: Uint8Array, vol: MapGiVolume): Uint8Array {
  const r = new IrradianceReader(irradiance, { ...vol, irradiance: { ...vol.irradiance, byteOffset: 0 } });
  const n = vol.counts[0] * vol.counts[1] * vol.counts[2];
  const out = new Uint16Array(n * 12);
  const put = (o: number, c: number[]) => {
    for (let k = 0; k < 3; k++) out[o + k] = floatToHalf(c[k]);
    out[o + 3] = floatToHalf(1);
  };
  for (let p = 0; p < n; p++) {
    if (p % 512 === 0) r.clear();
    put(p * 12, r.irradiance(p, [0, 0, 1]));
    put(p * 12 + 4, r.irradiance(p, [0, 0, -1]));
    const side = [0, 0, 0];
    for (const d of HORIZONTAL) {
      const e = r.irradiance(p, d);
      for (let k = 0; k < 3; k++) side[k] += e[k] / 4;
    }
    put(p * 12 + 8, side);
  }
  return new Uint8Array(out.buffer);
}
