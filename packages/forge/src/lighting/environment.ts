/**
 * Map environment (unit 47): sun, sky ambient, haze colour, tone curve and colour-grading LUT, read from
 * the two settings resources the world's GI manager entity names (docs/research/lighting.md §environment).
 *
 *   GI manager entity (0x3ADFCF6C): u32 tag 0x9B40740A, u64 post settings, u64 sky settings
 *   sky settings (kind 0xC0B4A68F), offsets from the payload start (= the kind):
 *     @4 f32 sun compass azimuth (deg; replay azimuth = 90° − az), @8 f32 sun elevation (deg),
 *     @12 f32×3 sun colour at the ground (reddened with low elevation), @48 f32×3 sun colour above the
 *     atmosphere (same red), unknown @24 @28 @32 @60 @64 @68;
 *     component 0xAA44A2BA: sky-ambient SH, 27 f32 (Unity packing SHAr/g/b, SHBr/g/b, SHC.rgb);
 *     component 0x3EDFDB99 (haze): 3 bytes, then f32s; the colour (8-bit picks / 255) is f32 #29..31.
 *     component 0x49C8DC5F (sky dome, unit 53): u64 dome binding (shared sphere mesh), u64 material
 *     (kind 0x505A2021): material @142 TextureMapSpec → TextureMap → tier: the BC6H sky panorama
 *     (4096×2048, upper hemisphere); material f32 @162 = compass azimuth of the panorama centre (the sun
 *     column), @166 = radiance multiplier.
 *   post settings (kind 0x06D0D040):
 *     component 0x2F050A23 (tone): u8, u32 operator (6 on PvP maps), f32 500, 1, then Hable A–F and W;
 *     component 0xDD20F8A5 (grading): u32 0x3B9A54D9, 8 bytes, u64 TextureMapSpec → TextureMap →
 *     tier: 256×16 BGRA8, a 16³ LUT (column r + 16·g, row b), absent on maps without grading.
 */
import type {
  MapColorLut,
  MapEnvironment,
  MapExposure,
  MapSkyPanorama,
  MapSun,
  MapToneCurve,
  Vec3,
} from '@r6/shared';
import { parseTexturePayload, swapRedBlue } from '../core/texture';
import { findComponent } from './lights';

export const ENV_LINK_TAG = 0x9b40740a;
export const SKY_SETTINGS_KIND = 0xc0b4a68f;
export const POST_SETTINGS_KIND = 0x06d0d040;
export const SKY_SH_COMPONENT = 0xaa44a2ba;
export const HAZE_COMPONENT = 0x3edfdb99;
export const TONE_COMPONENT = 0x2f050a23;
export const GRADING_COMPONENT = 0xdd20f8a5;
export const LUT_SELECTOR = 0x3b9a54d9;
export const TEXTURE_SPEC_KIND = 0x87ce3d94;
export const TEXTURE_MAP_KIND = 0x07ca0c90;
export const SKY_DOME_COMPONENT = 0x49c8dc5f;
export const MATERIAL_KIND = 0x505a2021;

const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const finite = (v: number) => Number.isFinite(v);
const round = (v: number, k = 1e6) => Math.round(v * k) / k;

/** Settings resources named by one entity. */
export interface EnvLink {
  entity: bigint;
  post: bigint;
  sky: bigint;
}

/** `(post, sky)` pairs an entity payload names (tag, post uid, sky uid). */
export function parseEnvLinks(entity: bigint, payload: Uint8Array): EnvLink[] {
  const d = dv(payload);
  const out: EnvLink[] = [];
  for (let o = 0; o + 20 <= payload.length; o++) {
    if (d.getUint32(o, true) !== ENV_LINK_TAG) continue;
    const post = d.getBigUint64(o + 4, true);
    const sky = d.getBigUint64(o + 12, true);
    if (post !== 0n && sky !== 0n) out.push({ entity, post, sky });
  }
  return out;
}

/** A link with what the picker weighs. */
export interface EnvCandidate extends EnvLink {
  /** GI links on the same entity (the GI manager names the map's own settings). */
  giLinks: number;
  /** Both resources exist with the expected kinds. */
  valid: boolean;
  /** The sky settings live in the world's own forge (not the shared defaults). */
  local: boolean;
}

/**
 * The world's settings: valid links only; settings in the world's own forge first (other entities name
 * shared defaults in datapc64 / menuworld, e.g. 2919996110, 2757717776 — on Plane and Tower even a GI
 * manager does), then the GI manager entity (most GI links), then the lowest entity uid. Every PvP map
 * names 3–6 sets; Chalet has two local GI managers (the lower uid is the original map).
 */
export function pickEnvLink(links: EnvCandidate[]): EnvLink | undefined {
  return [...links]
    .filter((l) => l.valid)
    .sort(
      (a, b) =>
        Number(b.local) - Number(a.local) ||
        b.giLinks - a.giLinks ||
        (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0),
    )[0];
}

/** Unit vector towards the sun (replay frame, Z up) from the stored compass azimuth / elevation. */
export function sunDirectionFromCompass(azimuthDeg: number, elevationDeg: number): Vec3 {
  const az = ((90 - azimuthDeg) * Math.PI) / 180;
  const el = (elevationDeg * Math.PI) / 180;
  return [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)];
}

function vec3(d: DataView, at: number): Vec3 | undefined {
  if (at + 12 > d.byteLength) return undefined;
  const v: Vec3 = [d.getFloat32(at, true), d.getFloat32(at + 4, true), d.getFloat32(at + 8, true)];
  return v.every((x) => finite(x) && x >= 0 && x < 1e4) ? v : undefined;
}

/** Sun, sky SH and haze colour from a sky-settings payload (starting with the kind). */
export function parseSkySettings(payload: Uint8Array): Pick<MapEnvironment, 'sun' | 'skySH' | 'haze'> {
  const d = dv(payload);
  const out: Pick<MapEnvironment, 'sun' | 'skySH' | 'haze'> = {};
  if (payload.length >= 72 && d.getUint32(0, true) === SKY_SETTINGS_KIND) {
    const az = d.getFloat32(4, true);
    const el = d.getFloat32(8, true);
    const color = vec3(d, 12);
    if (finite(az) && finite(el) && el >= -90 && el <= 90 && color) {
      const sun: MapSun = {
        azimuthDeg: round(az, 1e4),
        elevationDeg: round(el, 1e4),
        direction: sunDirectionFromCompass(az, el).map((x) => round(x)) as Vec3,
        color: color.map((x) => round(x)) as Vec3,
        raw: [24, 28, 32, 60, 64, 68].map((o) => round(d.getFloat32(o, true))),
      };
      const base = vec3(d, 48);
      if (base) sun.baseColor = base.map((x) => round(x)) as Vec3;
      out.sun = sun;
    }
  }
  const sh = findComponent(payload, SKY_SH_COMPONENT, 0);
  if (sh >= 0 && sh + 27 * 4 <= payload.length) {
    const c = Array.from({ length: 27 }, (_, i) => d.getFloat32(sh + i * 4, true));
    if (c.every((x) => finite(x) && Math.abs(x) < 1e3)) out.skySH = c.map((x) => round(x, 1e9));
  }
  const hz = findComponent(payload, HAZE_COMPONENT, 0);
  if (hz >= 0 && hz + 3 + 34 * 4 <= payload.length) {
    const f = (i: number) => d.getFloat32(hz + 3 + i * 4, true);
    const color: Vec3 = [f(29), f(30), f(31)];
    if (color.every((x) => finite(x) && x >= 0 && x <= 1.5)) {
      const raw = Array.from({ length: 29 }, (_, i) => f(i)).map((x) => (finite(x) ? round(x) : 0));
      out.haze = { color: color.map((x) => round(x)) as Vec3, raw };
    }
  }
  return out;
}

/** Tone curve and the grading TextureMapSpec uid from a post-settings payload. */
/** Offset of the exposure block after the tone component's data start: u8, u32 operator, 18 floats. */
export const EXPOSURE_BLOCK = 1 + 4 + 18 * 4;
/** Compensation entries the exposure shader reads (whole EV100 −10 … 21). */
export const EXPOSURE_BINS = 32;

/**
 * The auto-exposure block that follows the tone curve (unit 57): u8 flag, f32 lead, f32 × 32 compensation
 * (EV −10 … 21), f32 min EV, f32 max EV, f32 (unknown), f32 × 2 adaptation times, f32 (unknown). The
 * meaning comes from the game's exposure shader (docs/research/lighting.md § Auto-exposure); undefined when
 * the block is short or out of range.
 */
export function parseExposure(payload: Uint8Array, t: number): MapExposure | undefined {
  const d = dv(payload);
  const s = t + EXPOSURE_BLOCK;
  const n = 1 + EXPOSURE_BINS + 6;
  if (t < 0 || s + 1 + n * 4 > payload.length) return undefined;
  const v = Array.from({ length: n }, (_, i) => d.getFloat32(s + 1 + i * 4, true));
  if (!v.every((x) => finite(x) && Math.abs(x) < 100)) return undefined;
  const comp = v.slice(1, 1 + EXPOSURE_BINS);
  const [minEv, maxEv, third, up, down, last] = v.slice(1 + EXPOSURE_BINS);
  if (!(minEv < maxEv) || up < 0 || down < 0 || up > 30 || down > 30 || !(last > 0)) return undefined;
  return {
    compensation: comp.map((x) => round(x)),
    minEv: round(minEv),
    maxEv: round(maxEv),
    adaptTimes: [round(up), round(down)],
    key: round(last),
    raw: [payload[s], v[0], third].map((x) => round(x)),
  };
}

export function parsePostSettings(payload: Uint8Array): {
  tone?: MapToneCurve;
  exposure?: MapExposure;
  lutSpec?: bigint;
} {
  const d = dv(payload);
  const out: { tone?: MapToneCurve; exposure?: MapExposure; lutSpec?: bigint } = {};
  const t = findComponent(payload, TONE_COMPONENT, 0);
  if (t >= 0 && t + 5 + 20 * 4 <= payload.length) {
    const type = d.getUint32(t + 1, true);
    const f = (i: number) => d.getFloat32(t + 5 + i * 4, true);
    const [a, b, c, dd, e, ff, w] = [2, 3, 4, 5, 6, 7, 8].map(f);
    const hable = { a, b, c, d: dd, e, f: ff, w };
    const ok =
      type < 64 &&
      [a, b, c, dd, e, ff, w].every((x) => finite(x) && x >= 0 && x < 1e4) &&
      b > 0 &&
      ff > 0 &&
      w > 0;
    if (ok)
      out.tone = {
        type,
        hable: Object.fromEntries(
          Object.entries(hable).map(([k, v]) => [k, round(v)]),
        ) as MapToneCurve['hable'],
        raw: [0, 1, ...Array.from({ length: 9 }, (_, i) => 9 + i)].map((i) =>
          finite(f(i)) ? round(f(i)) : 0,
        ),
      };
  }
  if (t >= 0) {
    const x = parseExposure(payload, t);
    if (x) out.exposure = x;
  }
  const g = findComponent(payload, GRADING_COMPONENT, 0);
  if (g >= 0) {
    for (let o = g; o + 20 <= Math.min(payload.length, g + 64); o++) {
      if (d.getUint32(o, true) !== LUT_SELECTOR) continue;
      const spec = d.getBigUint64(o + 12, true);
      if (spec !== 0n) out.lutSpec = spec;
      break;
    }
  }
  return out;
}

export interface EnvResourceReader {
  read(uid: bigint): { kind: number; payload: Uint8Array; forge: string } | undefined;
}

/** TextureMapSpec → TextureMap (uid @11) → first tier (uid @105) → texture; undefined if a link is missing. */
function readSpecTexture(reader: EnvResourceReader, spec: bigint, forges?: Set<string>) {
  const s = reader.read(spec);
  if (!s || s.kind !== TEXTURE_SPEC_KIND || s.payload.length < 19) return undefined;
  const mapUid = dv(s.payload).getBigUint64(11, true);
  const m = reader.read(mapUid);
  if (!m || m.kind !== TEXTURE_MAP_KIND || m.payload.length < 113) return undefined;
  const tier = dv(m.payload).getBigUint64(105, true);
  const t = tier ? reader.read(tier) : undefined;
  const tex = t ? parseTexturePayload(t.payload) : undefined;
  if (!t || !tex?.mips[0]) return undefined;
  for (const r of [s, m, t]) forges?.add(r.forge);
  return { mapUid, tex };
}

/**
 * The sky panorama of a sky-settings payload (unit 53): dome component → material (u64 at +8) →
 * TextureMapSpec @142 → BC6H texture; rotation and intensity from the material. Undefined when a link
 * is missing or the texture is not a single BC6H mip.
 */
export function readSkyPanorama(
  reader: EnvResourceReader,
  skyPayload: Uint8Array,
  forges?: Set<string>,
): { sky: Omit<MapSkyPanorama, 'data'> & { width: number; height: number }; bc6h: Uint8Array } | undefined {
  const c = findComponent(skyPayload, SKY_DOME_COMPONENT, 0);
  if (c < 0 || c + 16 > skyPayload.length) return undefined;
  const matUid = dv(skyPayload).getBigUint64(c + 8, true);
  const mat = reader.read(matUid);
  if (!mat || mat.kind !== MATERIAL_KIND || mat.payload.length < 178) return undefined;
  const md = dv(mat.payload);
  const rotation = md.getFloat32(162, true);
  const intensity = md.getFloat32(166, true);
  if (!finite(rotation) || !(intensity > 0 && intensity < 1e4)) return undefined;
  const read = new Set<string>([mat.forge]);
  const st = readSpecTexture(reader, md.getBigUint64(142, true), read);
  const tex = st?.tex;
  if (!st || !tex || tex.format !== 'bc6h' || tex.width < 8 || tex.height < 4) return undefined;
  for (const f of read) forges?.add(f);
  const mip = tex.mips[0];
  return {
    sky: {
      uid: st.mapUid.toString(),
      material: matUid.toString(),
      rotationDeg: round(rotation, 1e4),
      intensity: round(intensity, 1e7),
      raw: [170, 174].map((o) => round(md.getFloat32(o, true))),
      width: tex.width,
      height: tex.height,
    },
    bc6h: tex.data.slice(mip.offset, mip.offset + mip.byteLength),
  };
}

/**
 * The grading LUT behind a TextureMapSpec: spec (TextureMap uid @11) → TextureMap (first tier uid @105)
 * → 256×16 BGRA8 texture, returned as RGBA8. Undefined when any link is missing or the texture is not
 * a 16³ strip.
 */
export function readGradingLut(
  reader: EnvResourceReader,
  spec: bigint,
  forges?: Set<string>,
): { uid: bigint; rgba: Uint8Array } | undefined {
  const read = new Set<string>();
  const st = readSpecTexture(reader, spec, read);
  const tex = st?.tex;
  if (!st || !tex || tex.format !== 'bgra8' || tex.width !== 256 || tex.height !== 16) return undefined;
  for (const f of read) forges?.add(f);
  const mip = tex.mips[0];
  return { uid: st.mapUid, rgba: swapRedBlue(tex.data.slice(mip.offset, mip.offset + mip.byteLength)) };
}

export interface EnvironmentBuild {
  environment: Omit<MapEnvironment, 'lut' | 'sky'> & {
    lut?: Omit<MapColorLut, 'data'>;
    sky?: Omit<MapSkyPanorama, 'data'> & { width: number; height: number };
  };
  /** RGBA8 LUT bytes (256×16) to place in the lighting binary. */
  lutBytes?: Uint8Array;
  /** BC6H sky panorama blocks (their own file). */
  skyBytes?: Uint8Array;
  notes: string[];
}

/**
 * Environment of a world from its entity payloads (with each entity's GI link count). `worldForge`
 * (the World resource's forge) prefers the map's own settings over the shared defaults.
 */
export function extractEnvironment(
  entities: Iterable<[bigint, Uint8Array, number]>,
  reader: EnvResourceReader,
  forges?: Set<string>,
  worldForge?: string,
): EnvironmentBuild | undefined {
  const links: EnvCandidate[] = [];
  for (const [uid, payload, giLinks] of entities)
    for (const l of parseEnvLinks(uid, payload)) {
      const s = reader.read(l.sky);
      const p = reader.read(l.post);
      const valid = s?.kind === SKY_SETTINGS_KIND && p?.kind === POST_SETTINGS_KIND;
      links.push({ ...l, giLinks, valid, local: !!worldForge && s?.forge === worldForge });
    }
  const link = pickEnvLink(links);
  if (!link) return undefined;
  const notes: string[] = [];
  const valid = links.filter((l) => l.valid).length;
  if (valid > 1)
    notes.push(`${valid} environment settings in the world; using the set on entity ${link.entity}`);
  const sky = reader.read(link.sky);
  const post = reader.read(link.post);
  const environment: EnvironmentBuild['environment'] = {
    entity: link.entity.toString(),
    skySettings: link.sky.toString(),
    postSettings: link.post.toString(),
  };
  let lutBytes: Uint8Array | undefined;
  let skyBytes: Uint8Array | undefined;
  if (sky?.kind === SKY_SETTINGS_KIND) {
    forges?.add(sky.forge);
    Object.assign(environment, parseSkySettings(sky.payload));
    const pano = readSkyPanorama(reader, sky.payload, forges);
    if (pano) {
      environment.sky = pano.sky;
      skyBytes = pano.bc6h;
    } else if (findComponent(sky.payload, SKY_DOME_COMPONENT, 0) >= 0)
      notes.push(`sky panorama of ${link.sky}: unreadable`);
  } else notes.push(`sky settings ${link.sky}: unreadable`);
  if (post?.kind === POST_SETTINGS_KIND) {
    forges?.add(post.forge);
    const p = parsePostSettings(post.payload);
    if (p.tone) environment.tone = p.tone;
    if (p.exposure) environment.exposure = p.exposure;
    if (p.lutSpec) {
      const lut = readGradingLut(reader, p.lutSpec, forges);
      if (lut) {
        environment.lut = { uid: lut.uid.toString(), size: 16 };
        lutBytes = lut.rgba;
      } else notes.push(`grading LUT ${p.lutSpec}: unreadable`);
    }
  } else notes.push(`post settings ${link.post}: unreadable`);
  return { environment, lutBytes, skyBytes, notes };
}
