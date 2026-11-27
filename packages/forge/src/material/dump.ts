/**
 * Debug PNG dumps of a material's textures (Node: writes files). Per role `<uid>.<role>.png` (albedo
 * also as `.albedo-alpha.png` when it has non-opaque alpha) plus a contact sheet `<uid>.sheet.png`:
 * albedo | alpha, then one cell per *present* role in the order normal | spec | mask | emissive |
 * detail (dark cell = unresolved/undecodable or opaque alpha), each `cell` px; a colour swatch replaces
 * the albedo when the material has none. Never writes outside `outDir`.
 */
import path from 'node:path';
import type { MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { forgeSource } from './source';
import { decodeTextureData, mipForSize, resolveTextureMap } from './texture';

export interface MaterialDump {
  uid: bigint;
  files: string[];
  textures: {
    role: string;
    map: bigint;
    format: string;
    width: number;
    height: number;
    tier: number;
    mips: number;
  }[];
  missing: string[];
}

type Img = { rgba: Uint8Array; width: number; height: number };

function resize(img: Img, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const sy = Math.min(img.height - 1, Math.floor(((y + 0.5) * img.height) / size));
    for (let x = 0; x < size; x++) {
      const sx = Math.min(img.width - 1, Math.floor(((x + 0.5) * img.width) / size));
      const s = (sy * img.width + sx) * 4;
      out.set(img.rgba.subarray(s, s + 4), (y * size + x) * 4);
    }
  }
  return out;
}

function alphaView(img: Img): Img | undefined {
  const n = img.width * img.height;
  const rgba = new Uint8Array(n * 4);
  let transparent = 0;
  for (let i = 0; i < n; i++) {
    const a = img.rgba[i * 4 + 3];
    if (a < 250) transparent++;
    rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = a;
    rgba[i * 4 + 3] = 255;
  }
  return transparent ? { rgba, width: img.width, height: img.height } : undefined;
}

function opaque(img: Img): Img {
  const rgba = img.rgba.slice();
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  return { rgba, width: img.width, height: img.height };
}

/** Write PNGs for a resolved material. `tier` caps the texture tier (default 2 ≈ 512 px). */
export async function dumpMaterialPngs(
  forge: Forge,
  def: MaterialDef,
  outDir: string,
  opts: { tier?: number; maxSize?: number; cell?: number; sheet?: boolean } = {},
): Promise<MaterialDump> {
  const src = forgeSource(forge);
  const tier = opts.tier ?? 2;
  const maxSize = opts.maxSize ?? 1024;
  const cell = opts.cell ?? 256;
  const base = path.join(outDir, `${def.uid.toString(16).padStart(10, '0')}`);
  const dump: MaterialDump = { uid: def.uid, files: [], textures: [], missing: [] };
  const cells: (Img | undefined)[] = [];
  const roles: [string, bigint | undefined][] = [
    ['albedo', def.albedo],
    ['normal', def.normal],
    ['spec', def.spec],
    ['mask', def.mask],
    ['emissive', def.emissive === def.albedo ? undefined : def.emissive],
    ['detail', def.detail],
  ];
  for (const [role, map] of roles) {
    if (!map) {
      if (role === 'albedo') {
        // colour swatch
        const sw = new Uint8Array(16 * 16 * 4);
        for (let i = 0; i < 256; i++)
          sw.set(
            def.color.map((c, k) => (k === 3 ? 255 : Math.round(c * 255))),
            i * 4,
          );
        cells.push({ rgba: sw, width: 16, height: 16 }, undefined);
      }
      continue;
    }
    const t: TextureData | undefined = resolveTextureMap(src, map, tier, {
      role: role === 'albedo' ? 0 : -1,
    });
    if (!t) {
      dump.missing.push(`${role} 0x${map.toString(16)}`);
      if (role === 'albedo') cells.push(undefined, undefined);
      else cells.push(undefined);
      continue;
    }
    const mip = mipForSize(t, maxSize);
    const img = await decodeTextureData(t, mip);
    dump.textures.push({
      role,
      map,
      format: t.format,
      width: t.width,
      height: t.height,
      tier: t.tier,
      mips: t.mips.length,
    });
    if (!img) {
      dump.missing.push(`${role} decode`);
      if (role === 'albedo') cells.push(undefined, undefined);
      else cells.push(undefined);
      continue;
    }
    const file = `${base}.${role}.png`;
    const rgb = opaque(img);
    writePng(file, rgb.rgba, rgb.width, rgb.height);
    dump.files.push(file);
    cells.push(rgb);
    if (role === 'albedo') {
      const a = alphaView(img);
      if (a) {
        writePng(`${base}.albedo-alpha.png`, a.rgba, a.width, a.height);
        dump.files.push(`${base}.albedo-alpha.png`);
      }
      cells.push(a);
    }
  }
  if (opts.sheet !== false && cells.length) {
    const gap = 4;
    const W = cells.length * (cell + gap) - gap;
    const out = new Uint8Array(W * cell * 4);
    for (let i = 0; i < W * cell; i++) out.set([32, 32, 32, 255], i * 4);
    cells.forEach((c, i) => {
      if (!c) return;
      const r = resize(c, cell);
      for (let y = 0; y < cell; y++)
        out.set(r.subarray(y * cell * 4, (y + 1) * cell * 4), (y * W + i * (cell + gap)) * 4);
    });
    writePng(`${base}.sheet.png`, out, W, cell);
    dump.files.push(`${base}.sheet.png`);
  }
  return dump;
}
