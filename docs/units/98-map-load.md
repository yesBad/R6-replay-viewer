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
  4096 seeded rays through the raycaster. Spec 90 records it (`R6_ML_EARLY_EXP`). On Chalet, the digests of the
  worker and main-thread loads are equal (Measurements below). Clubhouse and Outback were not compared this way.
- **Images.** Spec 83's canvas shots of Clubhouse (first and third person, two each) from the master build and this
  branch differ by at most 3 levels per channel, with no pixel off by more than 8 (mean 0.0006 levels). Two shots
  from the same run differ by up to 1 level.

## Measurements

Spec 90, warm cache, reference rounds Chalet R04, Clubhouse R02 and Outback R02. Columns:

- **ready**: the loading session's start to ready;
- **map**: the map stage;
- **gap**: the longest rAF interval during the load;
- **Tab / GPU**: each process's peak working set (`app.getAppMetrics()`).

Times are in seconds, memory in MB.

**The machine was shared.** Up to 13 instances of this app (other units' e2e runs) were loading maps on one GPU at
the same time. The same load varied by a factor of 2–10 between runs, for example Chalet's texture phase took
5.4–450 s. So only runs made back to back, or at the same time, are compared, and the phase breakdown says more
than the totals.

### Master baseline (early in the session, lighter load)

| Round     | Run | ready | map  | gap  | Tab  | GPU  | fetchBuffers | merge | textures |
| --------- | --- | ----- | ---- | ---- | ---- | ---- | ------------ | ----- | -------- |
| Chalet    | 1   | 49.3  | 30.8 | 7.6  | 2336 | 2593 | 8.5          | 3.9   | 5.4      |
| Chalet    | 2   | 70.0  | 42.1 | 9.3  | 2481 | 2770 | 12.6         | 4.7   | 7.5      |
| Clubhouse | 1   | 63.3  | 38.7 | 6.9  | 2527 | 1997 | 11.4         | 4.7   | 7.1      |
| Clubhouse | 2   | 92.2  | 58.3 | 11.0 | 2598 | 3212 | 14.9         | 14.7  | 7.1      |
| Outback   | 1   | 76.3  | 41.5 | 9.0  | 2655 | 2875 | 7.3          | 6.2   | 11.4     |
| Outback   | 2   | 103.6 | 58.7 | 22.7 | 2563 | 3390 | 11.2         | 11.4  | 15.9     |

On master, fetching the buffers and merging on the main thread took 12–30 s. That was longer than the texture phase
(5–16 s), so it was the critical path of the map stage.

### Worker on / off, back to back (heavy load)

| Run                  | ready | map   | gap  | Tab  | GPU  | buffers | merge | textures | worker (all) |
| -------------------- | ----- | ----- | ---- | ---- | ---- | ------- | ----- | -------- | ------------ |
| Chalet, on           | 76.5  | 44.2  | 8.7  | 2749 | 2846 | 0.5     | 3.3   | 25.4     | 13.7         |
| Chalet, off          | 162.1 | 119.9 | 26.5 | 2694 | 2684 | 18.6    | 21.4  | 59.7     | –            |
| Clubhouse, on        | 142.5 | 104.9 | 22.0 | 3241 | 3318 | 2.2     | 6.9   | 73.5     | 31.1         |
| Clubhouse, off       | 412.3 | 295.4 | 9.8  | 2719 | 3271 | 22.1    | 79.3  | 198.8    | –            |
| Chalet, on (digest)  | 751.0 | 535.6 | 24.7 | 2667 | 2962 | 0.8     | 12.5  | 450.0    | 31.2         |
| Chalet, off (digest) | 664.3 | 464.6 | 32.4 | 2585 | 2921 | 103.5   | 173.9 | 380.0    | –            |

- **On.** The buffers (in the worker) take 0.5–2.2 s, against 18–104 s on the main thread. The merge and every BVH
  are done before the textures finish.
- **Off.** The main thread spends 40–277 s in buffers and merge. Those are 12 ms slices between texture uploads, so
  the textures take longer as well.
- **Texture-bound runs.** When the texture uploads dominate (the last pair: 380–450 s of GPU-contended uploads),
  the totals are within the noise. The worker path then waits for the textures (`texturesWait`).
- **Prewarm.** `workerStartDelay` was 2.4 s and 7.9 s in the first two "on" runs (no prewarm in that build), and
  2 ms with the prewarm. `workerDeliveryDelay`, the time the result message waits behind upload tasks, was
  5.3–17.4 s, and 31.9 s in the Clubhouse trace (Memory below).
- **Memory.** The Tab peak with the worker was 55–520 MB higher in these pairs. Against master it is 290–770 MB
  higher (next table and Memory below). GPU peaks are the same within noise.

### Master and this branch, interleaved (heavy load)

The master build and this branch, one after the other per round (`ba98`, `ba98b`), and a third Clubhouse pair with
the memory trace (`R6_ML_MEMTRACE=1`). **buffers** and **merge** are the main thread's `fetchBuffers` and `merge`
on master, and the worker's `workerBuffers` and `merge` on the branch.

| Round     | Pair | Build  | ready | map   | gap  | Tab  | GPU  | textures | buffers | merge |
| --------- | ---- | ------ | ----- | ----- | ---- | ---- | ---- | -------- | ------- | ----- |
| Chalet    | 1    | master | 95.9  | 63.6  | 15.2 | 2537 | 2819 | 11.2     | 13.6    | 5.0   |
| Chalet    | 1    | branch | 60.4  | 34.9  | 7.9  | 2823 | 3051 | 15.5     | 0.4     | 2.7   |
| Chalet    | 2    | master | 198.9 | 163.8 | 22.5 | 2285 | 3447 | 81.2     | 43.9    | 3.3   |
| Chalet    | 2    | branch | 87.4  | 46.9  | 3.0  | 2772 | 3404 | 31.9     | 0.4     | 2.5   |
| Clubhouse | 1    | master | 80.8  | 48.4  | 11.2 | 2748 | 3147 | 9.8      | 15.0    | 7.4   |
| Clubhouse | 1    | branch | 228.7 | 102.9 | 9.5  | 3440 | 3653 | 68.1     | 0.7     | 4.5   |
| Clubhouse | 2    | master | 228.2 | 189.7 | 14.7 | 2476 | 3640 | 117.3    | 42.4    | 5.0   |
| Clubhouse | 2    | branch | 311.0 | 266.7 | 15.2 | 3111 | 3708 | 227.0    | 0.4     | 3.2   |
| Clubhouse | 3    | master | 106.6 | 70.4  | 30.7 | 2698 | 2777 | 8.6      | 16.3    | 9.6   |
| Clubhouse | 3    | branch | 155.9 | 101.8 | 11.6 | 3269 | 3741 | 59.2     | 1.3     | 6.2   |
| Outback   | 1    | master | 233.8 | 122.2 | 7.6  | 2433 | 3258 | 21.7     | 23.3    | 14.3  |
| Outback   | 1    | branch | 129.8 | 89.8  | 17.4 | 3106 | 3393 | 54.8     | 0.6     | 4.3   |
| Outback   | 2    | master | 221.4 | 147.1 | 29.3 | 2503 | 3729 | 61.4     | 35.2    | 6.3   |
| Outback   | 2    | branch | 99.4  | 55.8  | 33.8 | 3271 | –    | 31.9     | 0.7     | 5.0   |

(Outback pair 2, branch: the GPU process's peak read 122 MB, so it was probably restarted during the run.)

- **Chalet and Outback** were ready 37–56 % sooner on the branch, in all four pairs.
- **Clubhouse** was ready later on the branch in all three pairs (49–148 s later). Its texture phase took about 7
  times longer in pairs 1 and 3, while the worker's own job took 5–14 s. Memory below has the trace of pair 3. This is a
  known gap.
- **The longest frame gap** during the load was shorter on the branch in 4 of 7 pairs. Under this load it is
  dominated by the texture uploads either way.
- **Tab peak.** 290–770 MB higher on the branch in every pair.

### Memory

**Trace of Clubhouse pair 3** (`R6_ML_MEMTRACE=1`, a sample every 500 ms). The sampler waits for the renderer's
main thread, so a gap between samples means the main thread was busy or stalled.

- **Master.** The renderer's working set reaches 2.1 GB while the textures load (9–34 s). The 1597 textures are
  uploaded steadily in 25 s. The working set peaks at 2491 MB while the shaders compile, with 1.4 GB of
  ArrayBuffers on the main thread (the buffers and the merged geometry).
- **Branch.** No sample from 9.7 s to 30.1 s: the main thread did not answer while the worker did its 14 s job. The
  worker's progress messages and its result waited. `workerDeliveryDelay` was 31.9 s, and the worker was
  terminated about 60 s in. Between 30 s and 44 s the working set rose from 743 MB to its 3226 MB peak, with only
  36 textures uploaded. The main thread then held 845 MB of ArrayBuffers (the geometry it had received). The rest
  was outside its heap: the worker (its heap, uncollected garbage, the queued BVH message) and the texture
  uploads. The working set fell by 520 MB when the worker was terminated (3201 MB at 58.5 s, 2682 MB at 61.4 s).

**The worker's job on its own** (Clubhouse's scene in Node, live typed arrays after a forced GC, the 192 MB of
buffers aside):

- merge: 301 MB at most;
- BVHs: 497 MB;
- the posted result: 516 MB (merged chunks and BVHs).

The main-thread path builds the same arrays, except the BVHs, which master builds after the reveal. Dropping each
decoded mesh after its last merge group would lower only the merge figure, which is not the peak, so the cache is
left as it is. So the extra peak on the branch is mostly timing: the worker's heap and its garbage live until the
main thread takes the result, while the textures load. The BVHs add to it, since they now exist before the reveal.

### After ready (spec 83, Clubhouse)

Spec 83 measures memory once the map and the characters are ready (`R6_83_VARIANTS=mem`, the default flags). Master
build, then this branch, back to back:

| Build  | map ready (s) | Tab now | Tab peak | JS heap | ArrayBuffers | GL textures | GL buffers |
| ------ | ------------- | ------- | -------- | ------- | ------------ | ----------- | ---------- |
| master | 92.5          | 1816    | 2701     | 180     | 915          | 1590        | 751        |
| branch | 62.6          | 1831    | 3284     | 171     | 930          | 1590        | 751        |

After ready, memory is the same within 1 %. The load peak is 583 MB higher, as in spec 90. In this pair, Clubhouse
was ready 30 s sooner on the branch.

### Same map (digest)

| Round  | objects            | geometry           | materials          | rays (4096)        |
| ------ | ------------------ | ------------------ | ------------------ | ------------------ |
| Chalet | `980ff0ded5cb706a` | `51ea2e8659a54da3` | `da2c7b3ed997daa8` | `cc854f23abd256fc` |

Worker on and off give the same digest. The digest costs 1.2 s (on) and 2.6 s (off: its rays build lazy BVHs
first).

### After the reveal

With the worker, `raycaster.ready` is true when the map is shown, so `prebuild(3)` does nothing. Without it, the
BVHs of the whole map are built 3 ms per frame after the reveal. On Chalet that is the worker's 1.6–6 s of BVH
work, so it takes 500 or more frames.

## Switches

| Switch                                                   | Default | What                                                                               |
| -------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `engine.experiment({ mapLoad: { worker } })`             | on¹     | Geometry, merge and BVHs in the map worker; off = the main-thread path, lazy BVHs. |
| `engine.experiment({ mapLoad: { textureConcurrency } })` | 12      | Textures fetched and built at once.                                                |
| `engine.experiment({ mapLoad: { digest } })`             | off     | `stats.digest`, a hash of the built map (test aid; costs a few hundred ms).        |

The worker path does not change the image (identical digests and snapshots), so it is on by default.

¹ Off on memory-tight PCs since the integration batch: the hardware detection's low tier (unit 107) or 8 GB of RAM
or less (unit 99's threshold), `engine/memoryDefaults.ts`.

## Tests

- `map/mapPrep.test.ts` (new): worker ≡ main thread (mock and stress scenes), the URL route with byte progress and a
  stale manifest, `fetchStreamed` with right, short and missing `Content-Length`, BVHs and transfer lists, the
  digest.
- `map/mapPrep.test.ts` also covers a worker that fails mid-build: the main thread takes over and the progress stays
  monotonic.
- `map/mapPrepClient.test.ts` (new): the prewarmed worker is reused, or dropped after 31 s unused. A prewarmed
  worker whose script failed, an error message, a `messageerror` or a failed post all fall back. An abort rejects
  with `AbortError`.
- `data/manifestMemo.test.ts` (new): `GET`, then a 512-byte `Range` read on a reload. Also: a rebuild with the same
  size, a server without ranges, a new size, a `mapScene` job dropping the copy.
- `loading/stages.test.ts`: the map stage shows the loader's detail text.
- e2e: specs 32 (loading), 24 (engine), 34 (destruction map) and 35 (destruction render) on the mock data; spec 90
  and 32 on real rounds.

## Known gaps

- **Textures are the critical path.** The upload is synchronous WebGL on the main thread and waits for the GPU
  process. Under GPU contention the texture phase grows, and so does the delivery of the worker's result
  (`workerDeliveryDelay`): the message waits behind upload tasks. On a quiet machine the worker finishes first and
  the load waits for the textures (`texturesWait`).
- **Tab peak memory.** The renderer's peak during the load is 290–770 MB higher than on master (Measurements). The
  worker's heap and garbage last until the main thread takes its result and terminates it, and the BVHs (136 MB on
  Clubhouse) now exist before the reveal. Since the integration batch the worker starts off on memory-tight PCs
  (the low tier or 8 GB of RAM or less, `engine/memoryDefaults.ts`), which restores the old peak there. Ways to lower it, not tried yet: post the merged chunks in batches as they are built, and reuse the
  merge's scratch arrays so that less garbage waits for a GC.
- **Clubhouse under heavy load.** In the three spec 90 master/branch pairs, Clubhouse was ready 49–148 s later on
  the branch, while Chalet and Outback were ready sooner. In the spec 83 pair it was ready 30 s sooner. In the
  trace, the main thread did not answer for 20 s while the worker ran, and the texture uploads were slow
  afterwards. The cause is not established; memory pressure (13 app
  instances on one machine) is the likely one. The concurrent on/off pair on Clubhouse (142 s against 412 s)
  favoured the worker.
- **The first frames.** The cost of the first frames after the reveal (geometry upload on first draw, shader links)
  is not in this unit.
