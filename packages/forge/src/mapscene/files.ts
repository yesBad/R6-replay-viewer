/**
 * Access to a written MapScene (in-memory record or directory) and decoders for its buffers, mirroring
 * how the renderer's mapLoader reads them (typed arrays at view offsets, f16 → f32, snorm8 → f32).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  type BufferView,
  fromHalf,
  type MapMesh,
  type MapPlacementGroup,
  type MapSceneManifest,
  type VertexAttribute,
} from '@r6/shared';

export interface SceneFiles {
  /** Byte size of a manifest-relative file, undefined when missing. */
  size(uri: string): number | undefined;
  /** Bytes of a manifest-relative file, undefined when missing. */
  read(uri: string): Uint8Array | undefined;
}

export function filesFromRecord(files: Record<string, Uint8Array>): SceneFiles {
  return {
    size: (uri) => files[uri]?.length,
    read: (uri) => files[uri],
  };
}

export function safeUri(uri: string): boolean {
  return (
    typeof uri === 'string' &&
    uri.length > 0 &&
    !uri.includes('\\') &&
    !uri.startsWith('/') &&
    !/^[a-z]+:/i.test(uri) &&
    !uri.split('/').some((s) => s === '..' || s === '.' || s === '')
  );
}

export function filesFromDir(dir: string): SceneFiles {
  const resolve = (uri: string) => (safeUri(uri) ? path.join(dir, ...uri.split('/')) : undefined);
  return {
    size: (uri) => {
      const f = resolve(uri);
      if (!f) return undefined;
      try {
        const st = fs.statSync(f);
        return st.isFile() ? st.size : undefined;
      } catch {
        return undefined;
      }
    },
    read: (uri) => {
      const f = resolve(uri);
      if (!f) return undefined;
      try {
        // a Buffer is a Uint8Array; readers honour byteOffset (DataView / copying viewBytes)
        return fs.readFileSync(f);
      } catch {
        return undefined;
      }
    },
  };
}

/** Memoise `read` for files read several times (validator + GLB + previews in one CLI run). */
export function cachedFiles(files: SceneFiles): SceneFiles {
  const memo = new Map<string, Uint8Array | undefined>();
  return {
    size: (uri) => files.size(uri),
    read: (uri) => {
      if (!memo.has(uri)) memo.set(uri, files.read(uri));
      return memo.get(uri);
    },
  };
}

export function readManifest(dir: string): MapSceneManifest | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as MapSceneManifest;
  } catch {
    return undefined;
  }
}

/** Load every manifest buffer (undefined for missing ones). */
export function loadBuffers(manifest: MapSceneManifest, files: SceneFiles): (Uint8Array | undefined)[] {
  return manifest.buffers.map((b) => files.read(b.uri));
}

/** Copy of a view's bytes into a fresh, 0-aligned ArrayBuffer. */
export function viewBytes(buffers: (Uint8Array | undefined)[], v: BufferView): Uint8Array<ArrayBuffer> {
  const b = buffers[v.buffer];
  if (!b) throw new Error(`buffer ${v.buffer} missing`);
  if (v.byteOffset < 0 || v.byteOffset + v.byteLength > b.length)
    throw new Error(`view ${v.byteOffset}+${v.byteLength} outside buffer ${v.buffer} (${b.length} B)`);
  return new Uint8Array(b.subarray(v.byteOffset, v.byteOffset + v.byteLength));
}

export const FORMAT_INFO: Record<
  VertexAttribute['format'],
  { bytes: number; align: number; components: number }
> = {
  f32x3: { bytes: 12, align: 4, components: 3 },
  f32x2: { bytes: 8, align: 4, components: 2 },
  f16x2: { bytes: 4, align: 2, components: 2 },
  snorm8x4: { bytes: 4, align: 1, components: 4 },
  unorm8x4: { bytes: 4, align: 1, components: 4 },
  u8x4: { bytes: 4, align: 1, components: 4 },
  u16x4: { bytes: 8, align: 2, components: 4 },
};

/** Decode an attribute to floats (snorm → [-1,1] xyz only like the loader, unorm → [0,1]). */
export function decodeAttribute(
  buffers: (Uint8Array | undefined)[],
  a: VertexAttribute,
  count: number,
): { array: Float32Array<ArrayBuffer>; itemSize: number } {
  const bytes = viewBytes(buffers, a.view);
  const ab = bytes.buffer;
  switch (a.format) {
    case 'f32x3':
      return { array: new Float32Array(ab, 0, count * 3), itemSize: 3 };
    case 'f32x2':
      return { array: new Float32Array(ab, 0, count * 2), itemSize: 2 };
    case 'f16x2': {
      const src = new Uint16Array(ab, 0, count * 2);
      const out = new Float32Array(count * 2);
      for (let i = 0; i < out.length; i++) out[i] = fromHalf(src[i]);
      return { array: out, itemSize: 2 };
    }
    case 'snorm8x4': {
      const src = new Int8Array(ab, 0, count * 4);
      const out = new Float32Array(count * 3);
      for (let i = 0; i < count; i++)
        for (let c = 0; c < 3; c++) out[i * 3 + c] = Math.max(-1, src[i * 4 + c] / 127);
      return { array: out, itemSize: 3 };
    }
    case 'unorm8x4':
    case 'u8x4': {
      const src = new Uint8Array(ab, 0, count * 4);
      const out = new Float32Array(count * 4);
      const k = a.format === 'unorm8x4' ? 1 / 255 : 1;
      for (let i = 0; i < out.length; i++) out[i] = src[i] * k;
      return { array: out, itemSize: 4 };
    }
    case 'u16x4':
      return { array: Float32Array.from(new Uint16Array(ab, 0, count * 4)), itemSize: 4 };
  }
}

export function decodeIndices(buffers: (Uint8Array | undefined)[], m: MapMesh): Uint16Array | Uint32Array {
  const bytes = viewBytes(buffers, m.index.view);
  return m.index.type === 'u16'
    ? new Uint16Array(bytes.buffer, 0, bytes.length >> 1)
    : new Uint32Array(bytes.buffer, 0, bytes.length >> 2);
}

/** LOD `lod` (clamped) indices of a mesh, all submeshes concatenated. */
export function lodIndices(indices: Uint16Array | Uint32Array, m: MapMesh, lod = 0): Uint32Array {
  const l = m.lods[Math.min(lod, m.lods.length - 1)];
  const subs = l?.submeshes ?? [{ start: 0, count: indices.length, slot: 0 }];
  const out = new Uint32Array(subs.reduce((s, x) => s + x.count, 0));
  let at = 0;
  for (const s of subs) {
    out.set(indices.subarray(s.start, s.start + s.count), at);
    at += s.count;
  }
  return out;
}

export function decodeInstances(buffers: (Uint8Array | undefined)[], p: MapPlacementGroup): Float32Array {
  const bytes = viewBytes(buffers, { ...p.instances, byteLength: p.count * 64 });
  return new Float32Array(bytes.buffer, 0, p.count * 16);
}
