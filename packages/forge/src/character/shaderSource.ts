/**
 * Custom character shaders as the game ships them (unit 48).
 *
 * A material's ShaderDefines record (0xD01611C7, header u64 at payload offset 4) carries, after its
 * binary header, the HLSL `#define`s of a custom shader: `#define ScleraColorWhite UM_CustomParamVector0`
 * etc. Custom shaders with their own code also reference a **code record** (kind 0xD8F8C3E5, u64 in the
 * ShaderDefines header, payload offset 79 on every one measured) that holds:
 *   - one entry per parameter, in declaration order: `u16 index, u16 0xFBF8, u32 0, u32 typeHash,
 *     u32 1, u32 len, char name[len], u8 0, u32 type (0 float, 1 vector, 2 texture), u32 crc32(name),
 *     default value…`;
 *   - the HLSL itself (helper functions, then the pixel body, then a vertex snippet), as plain text.
 * The material lists its values (layers.ts `parseShaderParams`) in the same order as those names, under
 * hashes that are not crc32(name) but are stable per name (`DepthScale` = 0x2FB94CE9 in two shaders).
 *
 * Measured on the nine operators of the Outback round (Y11): the eye shader 0x557005948D, the eye film
 * 0x2B188360D9 and the layered gear shader 0x1397A32F38 each have a code record; the class-15 legacy
 * shaders (0x841DC11F9, 0x99E2C947), skin (class 3) and hair (class 17) only carry `#define`s (their code
 * is built into the engine and not in the data).
 */
import { crc32 } from '@r6/shared';
import type { Forge } from '../core/forge';
import { kindOf, readSub } from './forgeRead';
import { parseShaderParams, type ShaderParam } from './layers';

export const KIND_SHADER_DEFINES = 0xd01611c7;
export const KIND_SHADER_CODE = 0xd8f8c3e5;

const dv = (p: Uint8Array) => new DataView(p.buffer, p.byteOffset, p.byteLength);
const latin1 = (p: Uint8Array) => {
  let s = '';
  for (let i = 0; i < p.length; i++) s += String.fromCharCode(p[i]);
  return s;
};

export interface ShaderDefinesInfo {
  /** `#define <name> <value>` lines of the custom shader (name → value, e.g. `UM_CustomParamVector4.x`). */
  defines: Map<string, string>;
  /** Code record uid (0xD8F8C3E5), when the header references one. */
  code?: bigint;
}

/** `#define` lines of a ShaderDefines payload (any position; CRLF or LF). */
export function parseDefines(p: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  const re = /#define[ \t]+([A-Za-z_]\w*)[ \t]+([^\r\n]*)/g;
  for (const m of latin1(p).matchAll(re)) if (!out.has(m[1])) out.set(m[1], m[2].trim());
  return out;
}

/**
 * Parameter names of a shader code record, in declaration order. Each name is validated by the
 * crc32 the record stores after it, so stray text never counts.
 */
export function parseShaderParamNames(p: Uint8Array): { name: string; type: number }[] {
  const d = dv(p);
  const out: { name: string; type: number }[] = [];
  for (let o = 0; o + 4 < p.length; o++) {
    const len = d.getUint32(o, true);
    if (len < 2 || len > 64) continue;
    const end = o + 4 + len;
    if (end + 9 > p.length) continue;
    let ok = true;
    for (let i = o + 4; i < end && ok; i++) {
      const c = p[i];
      ok = c === 95 || (c >= 48 && c <= 57 && i > o + 4) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    }
    if (!ok) continue;
    const name = latin1(p.subarray(o + 4, end));
    const type = d.getUint32(end + 1, true);
    if (type > 2 || d.getUint32(end + 5, true) !== crc32(name) >>> 0) continue;
    out.push({ name, type });
    o = end + 8;
  }
  return out;
}

/** HLSL text of a code record (everything printable after the parameter table), for documentation. */
export function shaderCodeText(p: Uint8Array): string {
  const s = latin1(p);
  const at = s.search(/(float|half|int|#define|\/\/)[\w ]/);
  return at < 0 ? '' : s.slice(at).replace(/[^\t\n\r\x20-\x7e]+/g, '\n');
}

/** Read a ShaderDefines record: its defines and the code record it references (if any). */
export function readShaderDefines(forge: Forge, shader: bigint): ShaderDefinesInfo | undefined {
  const s = readSub(forge, shader);
  if (!s || s.kind !== KIND_SHADER_DEFINES) return undefined;
  const p = s.payload;
  const d = dv(p);
  let code: bigint | undefined;
  for (let o = 60; o + 8 <= Math.min(p.length, 120) && code === undefined; o++) {
    const v = d.getBigUint64(o, true);
    if (v > 0xffffn && forge.index.has(v) && kindOf(forge, v) === KIND_SHADER_CODE) code = v;
  }
  return { defines: parseDefines(p), code };
}

/** Which decoded custom shader a material uses. */
export type CustomShaderKind = 'eye' | 'eyeFilm' | 'layered';

export interface CustomShader {
  kind?: CustomShaderKind;
  defines: Map<string, string>;
  /** Material values by parameter name (present when the code record's names match the material's list). */
  params: Map<string, ShaderParam>;
}

/** Shader kind from its `#define`s (the names the decoded HLSL reads). */
export function customShaderKind(defines: ReadonlyMap<string, string>): CustomShaderKind | undefined {
  if (defines.has('ScleraColorWhite') && defines.has('IrisColorWhite')) return 'eye';
  if (defines.has('FresnelExponent') && defines.has('SecondaryEnv')) return 'eyeFilm';
  if (defines.has('MaskRed_Color') && defines.has('HasColorMask')) return 'layered';
  return undefined;
}

/** Zip a material's parameter list with the code record's names (undefined when the counts differ). */
export function nameParams(
  params: readonly ShaderParam[],
  names: readonly { name: string; type: number }[],
): Map<string, ShaderParam> | undefined {
  if (!names.length || params.length !== names.length) return undefined;
  const typeOf = { float: 0, color: 1, texture: 2 } as const;
  const out = new Map<string, ShaderParam>();
  for (let i = 0; i < params.length; i++) {
    if (typeOf[params[i].type] !== names[i].type) return undefined;
    out.set(names[i].name, params[i]);
  }
  return out;
}

const shaderCache = new WeakMap<
  Forge,
  Map<bigint, ShaderDefinesInfo & { names: { name: string; type: number }[] }>
>();

/** The custom shader of a material: kind, defines and named values (undefined for non-materials). */
export function readCustomShader(forge: Forge, material: bigint): CustomShader | undefined {
  const m = readSub(forge, material);
  if (m?.kind !== 0x505a2021 || m.payload.length < 12) return undefined;
  const shader = dv(m.payload).getBigUint64(4, true);
  let cache = shaderCache.get(forge);
  if (!cache) {
    cache = new Map();
    shaderCache.set(forge, cache);
  }
  let info = cache.get(shader);
  if (!info) {
    const sd = readShaderDefines(forge, shader);
    if (!sd) return { defines: new Map(), params: new Map() };
    const code = sd.code ? readSub(forge, sd.code) : undefined;
    info = { ...sd, names: code ? parseShaderParamNames(code.payload) : [] };
    cache.set(shader, info);
  }
  const params = nameParams(parseShaderParams(m.payload), info.names) ?? new Map<string, ShaderParam>();
  return { kind: customShaderKind(info.defines), defines: info.defines, params };
}

// ─────────────── typed views of the decoded shaders ───────────────

const num = (p: ShaderParam | undefined, d: number) => (p?.type === 'float' ? (p.value as number) : d);
const col = (p: ShaderParam | undefined, d: [number, number, number, number]) =>
  p?.type === 'color' ? (p.value as [number, number, number, number]) : d;
const tex = (p: ShaderParam | undefined) =>
  p?.type === 'texture' && p.value ? (p.value as bigint) : undefined;

/** Eye shader 0x557005948D parameters (names from its code record; defaults from the record). */
export interface EyeParams {
  scleraWhite: [number, number, number, number];
  scleraBlack: [number, number, number, number];
  irisWhite: [number, number, number, number];
  irisBlack: [number, number, number, number];
  irisGloss: number;
  scleraGloss: number;
  depthScale: number;
  irisUvRadius: number;
  limbusDarkScale: number;
  limbusPow: number;
  /** TextureMapSpec uids: matcap ("SecondaryEnv") and iris mid-plane displacement. */
  secondaryEnv?: bigint;
  midPlane?: bigint;
}

export function eyeParams(params: ReadonlyMap<string, ShaderParam>): EyeParams {
  const g = (n: string) => params.get(n);
  return {
    scleraWhite: col(g('ScleraColorWhite'), [1, 1, 1, 1]),
    scleraBlack: col(g('ScleraColorBlack'), [1, 0, 0, 0]),
    irisWhite: col(g('IrisColorWhite'), [0, 0, 0, 0]),
    irisBlack: col(g('IrisColorBlack'), [0, 0, 0, 0]),
    irisGloss: num(g('IrisGlossiness'), 0),
    scleraGloss: num(g('ScleraGlossiness'), 0),
    depthScale: num(g('DepthScale'), 1.2),
    irisUvRadius: num(g('IrisUVRadius'), 0.2),
    limbusDarkScale: num(g('LimbusDarkScale'), 2.15),
    limbusPow: num(g('LimbusPow'), 9.2),
    secondaryEnv: tex(g('SecondaryEnv')),
    midPlane: tex(g('EyeMidPlaneDisplacement')),
  };
}

/** Eye film shader 0x2B188360D9 parameters. */
export interface EyeFilmParams {
  depthScale: number;
  fresnelExponent: number;
  secondaryEnv?: bigint;
}

export function eyeFilmParams(params: ReadonlyMap<string, ShaderParam>): EyeFilmParams {
  return {
    depthScale: num(params.get('DepthScale'), 0),
    fresnelExponent: num(params.get('FresnelExponent'), 1),
    secondaryEnv: tex(params.get('SecondaryEnv')),
  };
}
