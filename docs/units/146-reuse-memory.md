# Unit 146: engine reuse across builds, and memory over re-opens

[Unit 99](99-engine-reuse.md) left two known gaps:

- With **Keep 3D view loaded** Off, memory grew over re-opens of real rounds: the renderer 1.7 → 3.0 GB and the
  JS heap 149 → 242 MB over five opens. It was not traced.
- An open of another game build dropped the weapon attachment models (`optics/index.ts`) without freeing their
  GPU buffers and textures.

Both are fixed. Every disposed engine stayed reachable, and every round opened in a session stayed cached.

## What was found

Heap snapshots (CDP `HeapProfiler.takeHeapSnapshot`, spec 99 `R6_99_SNAPSHOT=1`) in the library after each open,
with the setting Off. A new probe counts disposed engines that are still reachable after a forced GC
(`EngineHost` keeps a `WeakRef` to each disposed engine and its canvas; `engineHost` hook → `disposedAlive`).

1. **Every disposed engine stayed alive.** In mock, `disposedAlive` was 2, 4, 6, 8, 10 after the five opens:
   each engine and its canvas. The retainer path was always the same:

   ```
   module-level material (plankMat, the minimap tiles material, a table of shared MeshBasicMaterials, …)
     ._listeners.dispose[i] → onMaterialDispose (closure of the WebGLRenderer)
       → WebGLRenderer → its compileAsync wrapper → Engine → scene, map, operators, canvas
   ```

   three's `WebGLRenderer` adds a `dispose` listener to every material, geometry, texture and render target it
   uploads (`onMaterialDispose`, `onGeometryDispose`, `onTextureDispose`, `onRenderTargetDispose`, the shadow
   map's and the environments' own). `renderer.dispose()` removes none of them. Most objects die with the scene;
   the ones that outlive it (module-level shared materials and geometries, cached textures) kept a closure over
   the old renderer, and through it the whole engine. The engine's draw-time caches (instancing, shadow and side
   variants) add `dispose` listeners to those same shared materials, with closures over the engine.

2. **Every opened round stayed cached.** The data layer caches each round request's promise for the session
   (`promiseCache`, `round:<key>`). Unit 97 releases pending requests nobody shows, but a finished request was
   kept forever. Each kept `RoundData` holds every player's track typed arrays, plus whatever WeakMap caches are
   keyed by it (`ViewSampler`s, scene indexes, slots, markers).

3. **Weapon attachments of an earlier build.** `OpticsLibrary` loads attachment GLBs through the characters'
   `gltfCache` (`loadPart`), but never held them in the cache's ref-count (`glbRefs`). A build switch dropped its
   map of loaded parts, and the GLBs stayed in `gltfCache` until the characters system was disposed (with the
   engine). Reticle masks stayed in their URL cache the same way.

## What was built

- **`engine/disposeLedger.ts`** (new): `trackDisposeListeners(renderer)` wraps the renderer's upload paths
  (`render`, `compile`, `compileAsync`, `setRenderTarget`, `initTexture`, `initRenderTarget`, the copy and read
  methods, `clear`: `LEDGER_METHODS`). While one runs, a one-time patch of
  `EventDispatcher.prototype.addEventListener` notes every `dispose` listener added, per object (`WeakRef` list
  plus a `WeakMap` of the listeners each object got). `release()` removes those listeners from the objects still
  alive. Getters, setters and the per-draw `renderBufferDirect` are not wrapped, so a frame pays a few wrapper
  calls and nothing per draw. The list of objects is pruned (dead ones, or ones whose listeners three already
  removed on dispose) each time it doubles past 4096.
  - `ledger.run(fn)`: engine code whose listeners belong to this renderer too. The engine runs its instancing
    variants (`InstancingVariants.apply`) under it; the shadow and side variants run inside `render` already.
  - `untracked(fn)`: listeners that belong to the object, not to the renderer drawing it. Map textures
    (`map/textures.ts` `releaseAfterUpload`) add their version reset this way, from inside an upload, so it stays
    when the engine goes.
- **`Engine.ts`**: builds the ledger right after the renderer, before anything else wraps its methods, and
  releases it after `renderer.dispose()`.
- **`EngineHost.ts`**: the leak probe (`disposedAlive` in the host state, read after a forced GC).
- **`data/roundHolds.ts`, `data/index.ts`**: a finished round no view holds becomes idle. The last `keepIdle`
  (2) idle rounds stay cached (re-opening the round just closed, the next round the destruction warm-up fetched);
  older ones are evicted (`evicted(key, promise)`: the promise cache and the round's load signal forget it, and
  the next open parses it afresh). Eviction runs `graceMs` after a round becomes idle, so a view that moves to an
  idle round in one React commit (old round's cleanup first) holds it before anything is evicted.
- **`optics/index.ts`**: attachment GLBs are held like a character's (`characters/assets.ts` `holdGlb`,
  `releaseGlbs`, the per-key loop of `releaseCharacter` moved there). On a build switch the previous build's holds
  and reticle masks (`reticle.ts` `releaseReticleTextures`) are set aside and released once the new build's
  weapons are composed. Loads of a build left meanwhile, or of a disposed library, drop their result and release
  their hold at once (before, a late result could land in the new build's map). `optics` hook: `held`, `freed`.

Why the optics release waits for the new build's compose: the characters system's `setRound` disposes the old
round's views and the viewmodel's kept weapon builds synchronously, and `OpticsLibrary.weapon()` only returns the
current build's composed weapons. Every holder picks its weapon again in the frame update before it draws, so by
the time the new build is composed (many frames later) nothing draws an old build's part. The equipment warm-up's
old groups may still reference them until its own release; they are compiled, never drawn.

## Switches and defaults

- `engine.experiment({ memory: { releaseRendererListeners: false } })` (or `R6_EXPERIMENT`): the disposed
  renderer's listeners stay, as before (A/B). Read when an engine is disposed. On by default: it only acts on
  objects after their engine is gone, so it cannot change an image (the next engine uploads them again either
  way). The two app listeners on objects that outlive the engine (the map texture version reset, the shared
  character textures' bookkeeping) are not touched.
- `RoundHolds` `keepIdle`: 2.

## Measurements

**Real rounds, setting Off** (spec 99 `-g real`, `R6_99_VARIANTS=off`), 2026-12-11. Six opens in one app:
Chalet R04 (Y11S3), the same round again, R05 (same map), Clubhouse R02 (other map), a Y11S4 round (other game
build, the downloaded 10050079 build) and R04 again. The runs were interleaved: master, branch, branch, master. The
GPU was shared with other workers, so the timings swing; memory doesn't depend on load. In the library after each
open, after a forced GC. "Renderer" is the renderer process's working set (`app.getAppMetrics()`), and the JS heap
is CDP `Runtime.getHeapUsage`.

| Library after | JS heap, master | JS heap, branch | Renderer, master | Renderer, branch |
| ------------- | --------------- | --------------- | ---------------- | ---------------- |
| first         | 48.1, 48.1 MB   | 22.9, 23.4 MB   | 1069, 1046 MB    | 822, 844 MB      |
| same round    | 68.0, 67.9      | 25.2, 25.2      | 1273, 1313       | 874, 816         |
| same map      | 88.9, 88.9      | 27.9, 27.9      | 1623, 1571       | 953, 961         |
| other map     | 118.7, 118.9    | 30.2, 30.2      | 2063, 2023       | 1003, 1069       |
| other build   | 150.6, 150.8    | 32.3, 32.4      | 2533, 2494       | 1120, 1081       |

In the player, at each open (the renderer's peak grows with the leak):

| Open        | JS heap, master | JS heap, branch | Renderer, master | Renderer, branch |
| ----------- | --------------- | --------------- | ---------------- | ---------------- |
| first       | 136.8, 136.5 MB | 137.6, 137.3 MB | 1667, 1670 MB    | 1657, 1679 MB    |
| same round  | 162.6, 162.3    | 145.6, 145.6    | 1998, 1951       | 1787, 1767       |
| same map    | 189.4, 188.7    | 155.1, 155.1    | 2198, 2243       | 1778, 1792       |
| other map   | 213.9, 214.1    | 155.4, 155.3    | 2706, 2699       | 2101, 2103       |
| other build | 248.2, 247.7    | 161.7, 161.6    | 2998, 2988       | 2024, 2024       |
| first again | 262.5, 262.3    | 146.8, 146.7    | 3360, 3403       | 2032, 2077       |

- On master, every open adds about 20–30 MB of JS heap and 250–450 MB of renderer memory for the session. This
  is unit 99's "1.7 → 3.0 GB, 149 → 242 MB".
- On the branch, the library goes back to 0.8–1.1 GB and 23–32 MB. The rest is the two idle cached rounds, the
  library's DOM and compiled code.
- `disposedAlive` was 0 after every open.
- The GPU process is the same on both (450–630 MB in the library): the context is lost on dispose either way.
- Open-to-ready times are the same within noise (61.8–75.7 s on the branch, 62.4–82.4 s on master).

The second build's open (Y11S4) composed 20 weapons on both. With Off, every open gets a new optics library, so
`freed` stays 0 there; a build switch inside one library happens with the engine kept (below).

**Real rounds, engine kept** (`R6_99_VARIANTS=on`, one run each, branch then master, same six opens). The optics
library holds 75 GLBs for R04, then 142 and 217 as the same map and the other map add their weapons (one build,
nothing freed). The Y11S4 open frees all 217 holds of the Y11S3 build and 29 reticle masks once its 20 weapons are
composed, and holds 80 of its own. R04 again frees those 80 and 15 masks. GL objects in the player:

| Open        | Textures, master | Textures, branch | Geometries, master | Geometries, branch | Renderer, master | Renderer, branch |
| ----------- | ---------------- | ---------------- | ------------------ | ------------------ | ---------------- | ---------------- |
| other map   | 2204             | 2204             | 2118               | 2118               | 2134 MB          | 2132 MB          |
| other build | 2312             | 2223             | 1951               | 1859               | 2194             | 2054             |
| first again | 2068             | 1990             | 1735               | 1639               | 2097             | 1994             |

The kept engine itself never leaked (one engine, the JS heap in the library 99 → 137 MB on master and 100 → 134
MB on the branch over the run, as unit 99 measured). Open times match (first 70.2 / 70.1 s, same round 6.2 / 6.5
s).

**Single open** (spec 83, Chalet R04, `R6_83_VARIANTS=base`, no views), master and then branch: ready 67.6 s and
67.6 s, JS heap 141.4 and 142.0 MB, renderer 3733 and 3738 MB, GL textures 2049 and 2049 (1.99 GB), buffers 7286
and 7286 (467 MB). So the ledger costs nothing measurable on one open.

Both real spec 99 runs end with one console error, `Failed to load resource: … 404`. It shows on master too,
from one of the six opens, and it isn't this unit's; the spec now writes its measurements before it checks the
console.

## E2E evidence

- `99-engine-reuse.spec.ts` **(g)** (new, mock): the setting Off, five opens over two matches. After each, in
  the library, forced GC: `disposedAlive` must be 0, and the JS heap must stay within 15 % + 6 MB of the second
  open. Before this unit: 2, 4, 6, 8, 10 alive. After: 0 every time; heap 14.8, 15.8, 16.6, 16.9, 17.4 MB (the
  rest is compiled code and the library's DOM).
- Spec 99 (a)–(f) pass unchanged (mock; the kept engine).
- Spec 99 `real` takes `R6_99_OTHER_BUILD` (a round of another game build, opened after the other map) and records
  the optics holds per open and `disposedAlive` per library visit. `R6_99_SNAPSHOT=1` writes a heap snapshot in
  the library after every open (mock (g) and real; never commit them, real ones hold player names).
- Unit tests: `disposeLedger.test.ts` (listeners removed only for the renderer's calls, nested calls, `run`,
  `untracked`, pruning, throw safety, only the upload paths wrapped), `roundHolds.test.ts` (idle LRU, re-hold,
  same-commit move, failed and released requests), `optics/build.test.ts` (holds per part, release after the next
  build composes, a build left before composing, nothing held after dispose).

## Known gaps

- The ledger relies on three adding its `dispose` listeners only inside the wrapped methods (true for r187:
  `compileAsync`'s continuation only polls program status). A three upgrade that uploads from elsewhere would show
  up as `disposedAlive` > 0 in spec 99 (g).
- Listeners an engine-scoped cache adds outside the renderer and outside `ledger.run` still keep that engine. None
  is left (spec 99 (g) and the real run read 0), but new code that does so needs `ledger.run` or its own removal.
- The idle-round cache keeps 2 rounds whatever their size (part of the 0.8–1.1 GB the library keeps above).
- The real spec 99 run fails on master and the branch alike on a `404` console error from one of its opens (not
  traced here).
