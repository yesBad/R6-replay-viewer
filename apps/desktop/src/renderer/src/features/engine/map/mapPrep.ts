/**
 * Map worker job (unit 98), shared by the worker entry (mapPrep.worker.ts) and the in-process equivalence
 * tests: fetch the geometry buffers (streamed, byte progress), prepare the geometry (prepare.ts), build every
 * raycast BLAS ahead (serialized MeshBVHs: each mesh's own arrays, transferred, never copied) and the instance
 * TLAS.
 *
 * Output goes out in two messages, so the main thread deserializes it in two tasks: `geometry` (with the
 * fetched buffers, which the instanced meshes' attribute views point into) and `raycast`.
 */
import type { MapBuffer, MapSceneManifest } from '@r6/shared';
import { blasGeometry, type PreparedGeometry, type PrepInput, prepareGeometry, rayMeshes } from './prepare';
import { type BlasData, buildBlasData, buildTlas, type TlasData } from './raycast';

export interface MapPrepRequest {
  id: number;
  /** Manifest to fetch and parse here (the main thread's copy is not posted: cloning it costs ~70 ms there). */
  manifestUrl?: string;
  /** Given instead of `manifestUrl` (in-memory scenes: tests, the stress scene). */
  manifest?: PrepInput['manifest'];
  /** `manifestFingerprint` of the main thread's manifest: a fetched manifest must match it. */
  fingerprint?: string;
  baseUrl: string;
  buffers: MapBuffer[];
  /** Given instead of fetching `buffers` (in-memory scenes). */
  bufferData?: ArrayBuffer[];
  input: Omit<PrepInput, 'manifest'>;
  /** Build every BLAS here (default true). */
  blas?: boolean;
}

export type MapPrepMessage =
  | { id: number; progress: { phase: 'buffers' | 'merge' | 'raycast'; done: number; total: number } }
  | { id: number; geometry: PreparedGeometry; buffers: ArrayBuffer[] }
  | { id: number; raycast: { tlas: TlasData; blas: BlasData[] | null; phases: Record<string, number> } }
  /** `fallback`: an expected one (PrepFallback: manifest changed…), otherwise a failure in the worker. */
  | { id: number; error: string; fallback?: boolean };

/** Cheap identity of a manifest (a rebuilt scene changes it). */
export function manifestFingerprint(
  m: Pick<MapSceneManifest, 'builtAt' | 'source' | 'buffers' | 'meshes' | 'placements'>,
): string {
  return JSON.stringify([
    m.builtAt,
    m.source?.stamp,
    (m.buffers ?? []).map((b) => [b.uri, b.byteLength]),
    m.meshes?.length,
    m.placements?.length,
  ]);
}

/** Thrown for problems the main thread should answer by loading on its own thread instead. */
export class PrepFallback extends Error {}

/** Fetch `url` into one buffer of `size` bytes (size from the manifest), reporting bytes as they arrive. */
export async function fetchStreamed(
  url: string,
  size: number,
  onBytes: (n: number) => void,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
  const len = Number(res.headers.get('content-length'));
  const total = Number.isFinite(len) && len > 0 ? len : size;
  if (!res.body || !(total > 0)) {
    const b = await res.arrayBuffer();
    onBytes(b.byteLength);
    return b;
  }
  // one allocation; chunks are copied into place and dropped (res.arrayBuffer() holds the chunks and the
  // joined copy at once)
  let out = new Uint8Array(total);
  let at = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.byteLength > out.length) {
      const grown = new Uint8Array(Math.max(out.length * 2, at + value.byteLength));
      grown.set(out.subarray(0, at));
      out = grown;
    }
    out.set(value, at);
    at += value.byteLength;
    onBytes(value.byteLength);
  }
  return at === out.length ? out.buffer : out.buffer.slice(0, at);
}

/** Every ArrayBuffer a value holds (typed array views included), each once. */
export function transferables(
  v: unknown,
  out = new Set<ArrayBuffer>(),
  seen = new Set<object>(),
): ArrayBuffer[] {
  if (v && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    if (v instanceof ArrayBuffer) out.add(v);
    else if (ArrayBuffer.isView(v)) {
      if (v.buffer instanceof ArrayBuffer) out.add(v.buffer);
    } else if (v instanceof Map) for (const x of v.values()) transferables(x, out, seen);
    else if (v instanceof Set) {
      /* sets hold ids only */
    } else if (Array.isArray(v)) for (const x of v) transferables(x, out, seen);
    else for (const x of Object.values(v)) transferables(x, out, seen);
  }
  return [...out];
}

/**
 * Run one job. `post` receives the messages in order (progress…, geometry, raycast); the caller adds the
 * transfer lists (worker) or passes them through `structuredClone` (tests).
 */
export async function runMapPrep(
  req: MapPrepRequest,
  post: (m: MapPrepMessage, transfer: ArrayBuffer[]) => void,
): Promise<void> {
  const { id } = req;
  const t0 = performance.now();
  // epoch ms (performance.now() clocks differ between threads): the client turns it into the start delay
  const phases: Record<string, number> = { workerStartedAt: performance.timeOrigin + t0 };
  let manifest: PrepInput['manifest'] | undefined = req.manifest;
  req.manifest = undefined;
  if (!manifest) {
    if (!req.manifestUrl) throw new PrepFallback('no manifest');
    const res = await fetch(req.manifestUrl).catch((e) => {
      throw new PrepFallback(`manifest fetch: ${e instanceof Error ? e.message : e}`);
    });
    if (!res.ok) throw new PrepFallback(`manifest ${res.status}`);
    // a file being rewritten (a rebuild by another instance) reads short or garbled: the main thread's copy is good
    const m = (await res.json().catch((e) => {
      throw new PrepFallback(`manifest parse: ${e instanceof Error ? e.message : e}`);
    })) as MapSceneManifest;
    if (req.fingerprint && manifestFingerprint(m) !== req.fingerprint)
      throw new PrepFallback('manifest changed since the main thread read it');
    // only what the geometry needs stays in this heap (materials and textures are the main thread's)
    manifest = {
      meshes: m.meshes,
      placements: m.placements,
      cells: m.cells,
      bounds: m.bounds,
      breakables: (m as { breakables?: PrepInput['manifest']['breakables'] }).breakables,
    };
    phases.workerManifest = Math.round(performance.now() - t0);
  }
  // ── buffers ──
  let t = performance.now();
  let buffers: ArrayBuffer[];
  if (req.bufferData) buffers = req.bufferData;
  else {
    const total = req.buffers.reduce((a, b) => a + (b.byteLength || 0), 0);
    let got = 0;
    let last = 0;
    const onBytes = (n: number) => {
      got += n;
      const now = performance.now();
      if (now - last < 30 && got < total) return;
      last = now;
      post({ id, progress: { phase: 'buffers', done: got, total: Math.max(total, got) } }, []);
    };
    buffers = await Promise.all(
      req.buffers.map((b) =>
        fetchStreamed(req.baseUrl + b.uri, b.byteLength, onBytes).catch((e) => {
          throw new PrepFallback(`buffer ${b.uri}: ${e instanceof Error ? e.message : e}`);
        }),
      ),
    );
  }
  phases.workerBuffers = Math.round(performance.now() - t);
  // ── geometry ──
  t = performance.now();
  let lastMerge = 0;
  const prepared = await prepareGeometry({ ...req.input, manifest }, buffers, {
    onProgress: (phase, done, total) => {
      const now = performance.now();
      if (now - lastMerge < 30 && done < total) return;
      lastMerge = now;
      post({ id, progress: { phase, done, total } }, []);
    },
  });
  const { geometry } = prepared;
  // the BVH stage holds the heap's peak: let the manifest go (the meshes it needs are in `state`)
  manifest = undefined;
  phases.workerPrepare = Math.round(performance.now() - t);
  // ── raycast: TLAS + every BLAS (before the buffers leave with the geometry message) ──
  t = performance.now();
  const tlas = buildTlas(geometry.ray.boxes, geometry.ray.items.mesh.length);
  let blas: BlasData[] | null = null;
  if (req.blas !== false) {
    const meshes = rayMeshes(geometry.ray.items);
    const built: BlasData[] = [];
    const st = prepared.state;
    let last = 0;
    for (let i = 0; i < meshes.length; i++) {
      const b = buildBlasData(meshes[i], blasGeometry(st, meshes[i]));
      if (b) built.push(b);
      const now = performance.now();
      if (now - last >= 30 || i === meshes.length - 1) {
        last = now;
        post({ id, progress: { phase: 'raycast', done: i + 1, total: meshes.length } }, []);
      }
    }
    blas = built.length ? built : null;
  }
  (prepared as { state: unknown }).state = null; // the decoded meshes, not needed past the BVHs
  phases.workerRaycast = Math.round(performance.now() - t);
  phases.workerTotal = Math.round(performance.now() - t0);
  phases.workerPostedAt = performance.timeOrigin + performance.now();
  post({ id, geometry, buffers }, transferables([geometry, buffers]));
  const raycast = { tlas, blas, phases };
  post({ id, raycast }, transferables(raycast));
}
