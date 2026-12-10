# Unit 112 — static shadow refreshes while playing

Branch `batch/112-shadow-refresh`. Goal: the frame in which destruction refreshes the static sun shadow map (at most
once a second while walls break, once per seek) must not be a hitch, and a destruction refresh must never run the
sun-bounce relight.

## Where the time went (before)

The sun's shadow map is static (`shadowMap.autoUpdate = false`). Destruction marked a refresh through the same flag as
a map load (`rig.shadowPending`), so every destruction refresh was a full one:

1. the map system culled with `all: true` (every instance visible at LOD0, every chunk at its LOD0 index);
2. the shadow pass drew the whole scene into the 4096² PCF map;
3. **the main view drew that same `all` state**: the culler's state is shared by every view of the frame, so the
   refresh frame drew the whole map at LOD0 from the camera, frustum culling off for instanced groups;
4. the next frame re-culled for the camera from scratch (`invalidate()`, a full non-incremental pass);
5. every player was posed (characters/poseSkip.ts: another view draws them), and a pending sun-bounce relight ran in
   that frame (`lighting.ts`: the relight waited for any frame with `shadowMap.needsUpdate`).

Measured on real Chalet R04 (spec 46 `real round: hitches`, `play` flow, the whole round, profiler sections in
`engine.trace`; this unit adds the `shadow:render` section around three's shadow render):

| Refresh frames in the round                                | 60                                          |
| ---------------------------------------------------------- | ------------------------------------------- |
| `shadow:render` CPU (three's shadow pass)                  | 7–49 ms, typically 8–15 ms                  |
| `scene` CPU in those frames (main view on the `all` state) | 36–115 ms (18 ms mean over the whole round) |
| `cull` (the `all` pass itself)                             | < 2 ms                                      |
| refresh frames over 50 ms / 100 ms (rAF gap)               | 15 / 1                                      |
| the frame after a refresh                                  | 54–263 ms, mostly "outside tick" (GPU)      |

So the cost was not the shadow pass alone: the main view drawing the whole map at LOD0, and the GPU catching up in
the next frame, were most of it.

## What changed

### Static layer cache (`shadowCache`, `engine/shadowCache.ts`)

The map's shadow casters split into two layers when a map is bound (`splitShadowLayers`):

- **static**: every mesh of an instanced group without breakable elements, every merged chunk that is not one of
  the destruction system's chunks (`MapBreakables.chunks`, or carrying `r6Elem`);
- **everything else**: breakable instanced groups and chunks, anything else under the map root, and everything
  outside it (characters, devices).

A **full refresh** (map load, shadow fit or size, quality, breakables toggle, sun tune) still runs the `all` cull,
then draws in two steps inside three's shadow render: the static layer alone (three clears the map), its depth copied
to `base` (a `DEPTH_COMPONENT24` renderbuffer of the shadow map's size, `blitFramebuffer`), then everything else on
top without a clear.

A **destruction refresh** (`rig.shadowDestruction`, set by the destruction system's `RefreshSchedule`) needs no
`all` cull: the map stays culled for the camera, the next frame's cull is incremental as usual. Inside three's shadow
render the clear is replaced by a copy of `base` into the shadow map, and the scene is drawn with the static layer
hidden:

- breakable chunks as the `all` pass shows them (`chunkDrawnInAll`: not state-hidden, not toggled off), whatever
  the camera's cull said, and restored afterwards;
- breakable instanced groups through stand-ins (`InstancedMesh` on the LOD0 geometry and material, own instance
  buffer filled by `packAllInstances`, the same instances the `all` pass packs), kept out of the scene graph and drawn
  by a second shadow-render call that does not clear. The groups' own instance buffers and the camera's culled
  state are never touched, so three's once-per-frame upload of them is not disturbed;
- characters, devices and anything else as they are.

Depth is a minimum over the casters drawn (`LessEqual`) and the copy is exact, so the map equals a full refresh's:
the static layer is the same draws on the same placement data, and everything that can change is drawn again.
Breakable chunks never have per-item LODs (map/batching.ts); a map where one did would fall back to full refreshes.

The cache's static layer is valid for one shadow map texture (`validFor === shadow.map.depthTexture`); a new map
texture (size change), a new map, a context restore (the map loads again), a plain render, or the switch turning off
make the next destruction refresh a full one. A destruction refresh that finds no valid layer at render time draws
nothing and asks for a full refresh (`takeFailed`), so the map is never drawn from the camera's culled state. The
copies bind with raw GL (three's state cache does not follow the read binding through its own `FRAMEBUFFER` binds)
and leave the map bound as three left it.

### Relight only in full refreshes

`LightingRig.update` runs a pending sun-bounce relight only in a frame whose refresh is a full one
(`shadowPass !== 'partial'`): the relight draws the map from the sun with every instance visible, which only the
`all` cull gives. A quality preset change now asks for a full refresh itself (it used to leave the relight to
whichever refresh came next, often a destruction one).

### Plumbing

- `lighting.ts`: `shadowDestruction` (request), `shadowPass` (what the map system set `needsUpdate` for this frame:
  `full` after an `all` cull, `partial`, or null for someone else's), `shadowCache`, and three's
  `shadowMap.render` wrapped: routed through the cache, counted and profiled as `shadow:render`.
- `mapSystem.ts`: consumes `shadowDestruction` (overlay when the cache is ready, else a full refresh), binds the
  cache on map attach and unbinds on unload.
- `destruction/index.ts`: the schedule hook sets `shadowDestruction` instead of `shadowPending` (one line; the
  schedule itself is unchanged: at once on a seek or while paused, at most once a second while playing).
- Test hook `lighting.shadowRefresh('full' | 'destruction')` asks for a refresh and returns the cache's stats;
  `engine.experiment({})` reports them under `shadowCache`.

## Switches and defaults

| Switch        | Default | Off                                                                        |
| ------------- | ------- | -------------------------------------------------------------------------- |
| `shadowCache` | on      | Every destruction refresh is a full one (the `all` cull and every caster). |

On by default: the change is exact (see "Same look").

## Measurements

Real Chalet R04, spec 46 `real round: hitches`, flows `play` (the whole round at 1×, first person) and `seek`
(8 seeks), 1600×900 high, `R6_46_HEXP={"shadowCache": …}`, on a GPU shared with other workers (each run under the GPU
lock). Order: off (`base`, before the switch existed: the same code path), off1, on1, on2, off2. off1 overlapped a
mock e2e run of this unit on the same machine and is slower everywhere; it is listed but not used for the totals.
"Refresh frames" are the frames with a `shadow:render` section among the trace's long frames (tick or gap ≥ its
threshold); "refresh + next" adds the frame right after each, which pays the GPU work.

| `play` flow                      | base (off)  | off1 (loaded) | on1         | on2         | off2        |
| -------------------------------- | ----------- | ------------- | ----------- | ----------- | ----------- |
| frames                           | 8276        | 6975          | 8965        | 8657        | 9369        |
| gap p90 / p99 (ms)               | 37 / 110    | 55 / 132      | 37 / 91     | 37 / 91     | 37 / 91     |
| frames over 50 ms                | 534 (6.5 %) | 844 (12.1 %)  | 434 (4.8 %) | 449 (5.2 %) | 457 (4.9 %) |
| frames over 100 ms               | 103         | 169           | 49          | 49          | 58          |
| refresh frames among long frames | 60          | 60            | 36          | 35          | 59          |
| — tick median (ms)               | 100         | 114           | 73          | 79          | 71          |
| — `scene` median (ms)            | 53          | 54            | 25          | 24          | 46          |
| — `shadow:render` median (ms)    | 9           | 10            | 5           | 5           | 8           |
| refresh + next frame over 50 ms  | 75          | 81            | 42          | 41          | 70          |
| refresh + next frame over 100 ms | 29          | 39            | 6           | 9           | 17          |

| `seek` flow                         | off1 (loaded) | on1       | on2       | off2      |
| ----------------------------------- | ------------- | --------- | --------- | --------- |
| frames over 50 / 100 ms             | 76 / 16       | 62 / 9    | 56 / 7    | 55 / 12   |
| gap p99 / max (ms)                  | 164 / 292     | 109 / 309 | 109 / 307 | 128 / 327 |
| refresh frames: `scene` median (ms) | 83            | 45        | 57        | 68        |

- A destruction refresh frame no longer draws the whole map from the camera: the `scene` section in those frames
  halves (46–54 → 24–25 ms median), the shadow pass itself drops from 8–10 to 5 ms, and the frames over 100 ms
  caused by refreshes (the refresh frame and the GPU catch-up after it) go from 17–29 to 6–9 over a round.
- Over the whole `play` flow, frames over 100 ms: 58–103 off, 49 on. Frames over 50 ms move less (457–534 → 434–449):
  most of them are not refreshes (unit 46's steady scene cost).
- What is left in a refresh frame is mostly the minimap: its tiles re-render on the same destruction change
  (`minimap` 35–59 ms in most refresh frames, both ways), which is the remaining spike in those frames.
- The seek flow's long frames are mostly other seek work; the refresh frames' `scene` drops there too.

Mock (spec 112): a full refresh of the mock map 0.5 ms CPU, a destruction refresh 0.4 ms; real refreshes are in the
table above (`shadow:render`).

## Same look

The overlay draws the same depth as a full refresh by construction (a minimum over the same casters, an exact depth
copy). Spec 86 is no test of it: toggling the switch does not refresh the map, so its A/B shots would share one
shadow map. Spec 112 compares the two refreshes directly: at one pose and time, shots after an overlay refresh, a full
refresh, an overlay and a full again (`lighting.shadowRefresh`), against the repeat noise (full vs full, overlay vs
overlay).

- Mock (the mock round's soft-wall breach seen from above): the seek past the breach ran an overlay refresh and no
  full one; the second overlay / full pair is identical (no pixel over 8 levels apart, max 1). The first overlay shot
  differs from both full shots by 0.0012 % of pixels, exactly as much as from the second overlay shot (repeat noise).
  With the switch off the same seek runs a full refresh.
- Real Chalet R04 at 90 s, the overhead (the whole map's shadows from above) and first person: both overlay / full
  pairs identical (no pixel over 8 levels apart, max 1 level, the same as full vs full and overlay vs overlay). The
  shadow pass's CPU there: 3.9–4.5 ms for an overlay refresh, 7.4–7.6 ms for a full one (paused, so the main view's
  `all` state cost is not in these).
- Spec 84 (destruction parity, Chalet R03) passes with the cache on.

## Costs

- GPU memory: the static layer's depth copy, `size² × 4` bytes: 64 MB at the high / ultra 4096 map, 16 MB at 2048,
  4 MB at 1024. Dropped with the map.
- A full refresh draws the same casters as before in two shadow-render calls plus one depth copy.

## Known gaps

- The schedule is unchanged: while playing, the shadow map follows destruction at most once a second. With the
  refresh this cheap, a shorter interval is possible, but it changes when shadows update (a switch and a look check).
- Every player is still posed in a refresh frame (the shadow map holds their poses; unit 103), and the static shadow
  map keeps the players' poses of its last refresh, as before.
- Full refreshes (map load, quality, sun) keep their cost, including the main view drawing the `all` state for one
  frame; they do not happen while playing.
- The minimap tiles re-render on the same destruction changes (`destructionEpoch`); in the refresh frames that was
  another 20–68 ms (`minimap` section), not part of this unit.
