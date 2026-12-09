# Unit 98: faster map load with continuous progress

Branch `batch/98-map-load`. Owned paths: `features/engine/mapLoader.ts`, `features/engine/map/raycast.ts`, the map
load in `features/engine/mapSystem.ts`, the `loadMapScene` memo in `data/index.ts`, new files under
`features/engine/map/`.

A warm map load used to do everything except the texture fetches on the renderer's main thread:

- one `arrayBuffer()` per geometry buffer (geometry.bin is 136 MB on Chalet), with no progress until the first texture
  finished. The map stage sat at 0 % ("Fetching map scene") for the first seconds (unit 32's known gap);
- the merge of the static chunks, sliced into 12 ms steps between the texture uploads;
- the raycast BVHs, built after the reveal, 3 ms per frame, for the first seconds of play. Camera collision, the aim
  indicator and sound occlusion missed every mesh whose BVH was not built yet.

The master baseline on the three reference rounds (warm, spec 90; the measurements are below) spent 7–15 s in
`fetchBuffers` and 4–15 s in `merge` on the main thread.

## What changed

### Map worker (`map/mapPrep.worker.ts`, `map/mapPrep.ts`, `map/mapPrepClient.ts`)

The CPU part of the old loader body is now a pure function, `prepareGeometry` (`map/prepare.ts`). It keeps the same
order: meshes → placements → breakables → batching plan → cells → instanced groups → merged chunks (grid cells
appended) → piece chunks → ray items and core bounds. It returns plain objects and typed arrays.

`prepareGeometry` runs in a dedicated worker, which also does the following:

- **Manifest.** It fetches and parses the manifest itself from its URL. It checks the fingerprint (build stamp,
  buffer sizes, mesh and placement counts) against the copy the renderer parsed, and falls back to the main thread
  when the fingerprints differ.
- **Buffers.** It fetches the geometry buffers, streamed into one preallocated array each, and posts byte progress.
- **BVHs.** It builds the TLAS and every mesh's BLAS: the same three-mesh-bvh options, serialized with
  `cloneBuffers: false`.

Every typed array goes back to the main thread by transfer, with no copies.

The main thread meanwhile fetches and uploads the textures. When the geometry arrives, it builds the materials (in
the same canonical order) and the three.js objects from the prepared data. The raycaster gets the prebuilt BVHs. Each
BLAS is deserialized on its first hit, which costs microseconds. So `raycaster.ready` is true when the map is shown,
and the per-frame `prebuild(3)` slice in `mapSystem` does nothing during play.

- **Prewarm.** The worker is started when the map load begins (`prewarmMapWorker`), so its module loads while the
  manifest loads. Under load, `workerStartDelay` fell from 2.4–7.9 s to 2 ms.
- **One job per worker.** The worker is terminated after each job, so its heap (the parsed manifest) does not
  outlive the load. An abort terminates it.
- **Fallback.** The load takes the main-thread path, unchanged from before, in these cases:
  - `Worker` is missing;
  - anything fails in the worker: its script (an error raised while prewarmed is kept for the job), the
    manifest read (fetch, parse or a changed fingerprint), a buffer fetch, or posting or receiving the result.

  The load then sets `phases.workerFallback = 1` and logs a console warning. If the data itself is bad, the
  main-thread path reports its own error.
- **Scenes given as bytes.** A scene with a `fetchBytes` source (the stress scene, unit tests) sends its buffers to
  the worker instead of a URL. The buffers are transferred, so `fetchBytes` returns a new `ArrayBuffer` per call.
- **Phases** (`engine.map`): `workerManifest`, `workerBuffers`, `workerPrepare`, `workerRaycast`, `workerTotal`,
  `workerStartDelay`, `workerDeliveryDelay` (posted → received), `workerReceiveMs` and `worker` (the whole wait). The
  main-thread build phases are `buildInstanced` and `buildChunks`.

### Progress from the first byte

The map stage's `textures` share counts **bytes**: the geometry buffers and the texture files, as the bytes arrive.
The detail reads "Map data 40 / 940 MB" at first, then "Textures 312 / 1486 · 410 / 940 MB". The `merge` share then
counts the build, in thousandths:

| Path        | Merge | Collision BVHs           | Placing map objects |
| ----------- | ----- | ------------------------ | ------------------- |
| Worker      | 0.55  | 0.30                     | 0.15                |
| Main thread | 0.80  | (after the reveal, lazy) | 0.20                |

The detail names the step: "Building geometry", "Building collision", "Placing map objects".

- `MapLoadSignal.detail` (additive) carries the text. `stages.ts` uses it when it is set.
- Events are throttled to one per 50 ms, and the last one of each phase is always sent. Each event recomputes the
  loading session and re-renders the overlay; an unthrottled load sent about 1700 of them.
- The progress is monotonic on both paths. The build share keeps its high-water mark: after a worker failure
  mid-build, the bar holds until the main thread's merge passes it (unit test, which fails without the mark).

### Manifest kept for the session (`data/index.ts`)

The parsed manifest (10 MB of JSON on Chalet) is kept, one entry. Loading the same map again reads the file's
first 512 bytes (a `Range` request). The parsed copy is reused when that prefix and the total size match. The
prefix holds `builtAt` and the source stamp, so any rebuild invalidates the copy, including one by another
instance that shares the cache.

- A finished `mapScene` job drops the copy.
- The copy is held through a `WeakRef`: the open round keeps it alive, and a closed one lets it go.
- A server that ignores `Range` answers with the whole file, which is then parsed.

### Texture path: profiled, left as it is

A CPU profile of a warm Chalet load (spec 90, `R6_ML_CPUPROF=1`, on the worker path) shows the following:

- **Decode.** All 1486 textures (Clubhouse: 1597) take the GPU path. They are BC1/3/4/5/7 uploaded as they are
  stored, with no CPU decode. The CPU fallback (`bcDecode`) runs only on a GPU without the s3tc, rgtc or bptc
  extensions. Moving decode into a worker would change nothing here.
- **Fetch.** `fetch` and the body reads cost about 1.4 s of self time in total (profiler on), under 1 % of the
  texture phase. A worker for texture fetches is not worth its complexity.
- **Upload.** The main-thread cost is the synchronous upload: `compressedTexSubImage2D` inside `renderer.initTexture`
  took about 50 s (profiler on, machine shared with 12 other app instances). It waits for the GPU process, so it
  scales with GPU contention, not with the number of textures in flight.
- **Copies.** The mips are views into the fetched `ArrayBuffer`, and three releases them after upload
  (`releaseAfterUpload`). The only copy is the `rgba16f` path's alignment slice, which this map scene does not use.

The concurrency is now a tuning field (`mapLoad.textureConcurrency`, default 12, as before). It overlaps fetch
latency; the uploads are serialized on the main thread whatever its value. Each texture in flight holds its
payload until it is uploaded, so a higher value raises the peak memory without making the uploads faster.

The same profile puts the rest of the main thread's sync GL time in the first frames after the reveal. Those
belong to other units: geometry `bufferData` on first draw, shader links, the lighting's `meanAlbedo`
`readPixels`, and read-back polls.

## Same output

- **Unit tests** (`map/mapPrep.test.ts`). The worker and main-thread loads of the mock scene, and of a stress scene
  (3000 instances, 400 meshes, 40 materials, 200 breakables with 11 pieces, per-item LODs, s3tc), give equal
  snapshots of:
  - every object: name, type, parent, flags, render order, matrix, `userData`;
  - every material: type, flags, texture ids;
  - every geometry: attribute and index bytes, draw range, bounds;
  - instance counts and matrices;
  - the culler's groups, chunks and cells;
  - the destruction data and the stats.

  The BLAS sets and `builtTris` are equal, and 400–600 random rays hit the same placement at the same distance. The
  snapshot is sensitive: another merge budget and a one-vertex change both change it.
- **Real data.** `engine.experiment({ mapLoad: { digest: true } })` adds `stats.digest` (`map/mapDigest.ts`). It is
  a hash of the scene graph in draw order, of every geometry's bytes, of the materials in first-use order, and of
  4096 seeded rays through the raycaster. Spec 90 records it (`R6_ML_EARLY_EXP`). The digests of the worker and
  main-thread loads are equal on all three reference rounds (below).

## Measurements

MEASUREMENTS

## Switches

| Switch                                                   | Default | What                                                                               |
| -------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `engine.experiment({ mapLoad: { worker } })`             | on      | Geometry, merge and BVHs in the map worker; off = the main-thread path, lazy BVHs. |
| `engine.experiment({ mapLoad: { textureConcurrency } })` | 12      | Textures fetched and built at once.                                                |
| `engine.experiment({ mapLoad: { digest } })`             | off     | `stats.digest`, a hash of the built map (test aid; costs a few hundred ms).        |

The worker path does not change the image (identical digests and snapshots), so it is on by default.

## Tests

- `map/mapPrep.test.ts` (new): worker ≡ main thread (mock and stress scenes), the URL route with byte progress and a
  stale manifest, `fetchStreamed` with right, short and missing `Content-Length`, packed BVHs and transfer lists, the
  digest.
- `data/manifestMemo.test.ts` (new): `GET` then `HEAD` on a reload, a new size fetched again, a `mapScene` job
  dropping the copy.
- `loading/stages.test.ts`: the map stage shows the loader's detail text.
- e2e: specs 32 (loading), 24 (engine), 34 (destruction map) and 35 (destruction render) on the mock data; spec 90
  and 32 on real rounds.

## Known gaps

- **Textures are the critical path.** The upload is synchronous WebGL on the main thread and waits for the GPU
  process. Under GPU contention the texture phase grows, and so does the delivery of the worker's result
  (`workerDeliveryDelay`): the message waits behind upload tasks. On a quiet machine the worker finishes first and
  the load waits for the textures (`texturesWait`).
- **Tab peak memory.** The worker parses its own copy of the manifest, and holds the buffers and the BVH arrays
  until it transfers them. That raises the renderer's peak during the load (below); the worker's heap is freed when
  it is terminated.
- **The first frames.** The cost of the first frames after the reveal (geometry upload on first draw, shader links)
  is not in this unit.
