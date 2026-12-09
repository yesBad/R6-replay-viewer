# Unit 27: Tactical overhead and minimap

Branch: `worktree-agent-a11d1afcfbe4f49bd`. Owned code: `apps/desktop/src/renderer/src/features/tactical/**` and `apps/desktop/e2e/27-tactical.spec.ts`.

## What was built

### Overhead camera mode (`C` → OVERHEAD)

- An orthographic top-down camera, registered through `ctx.cameraModes.register`. It follows the followed player's feet, gliding with smoothing 9/s, and snaps on activate or seek.
- **Floor clip.** A global `renderer.clippingPlanes` plane is set at the viewed floor's cut height. The cut is a plan section 1.6 m above that floor's walking surface, not at the band top: at the band top, door and window lintels hide the openings. The walking surface is estimated per band as the mode of the round's player feet z (0.1 m bins). The fallback is `zMin + 1.2`, and the cut is capped at `zMax`. The roof and a top band open above (more than 20 m) are not clipped; a bottom band open below (the learned bands start 50 m under the lowest level) is cut like any floor (see Real maps below).
- **Section caps** (`caps.ts`). Every opaque map mesh gets a twin that shares its geometry and `instanceMatrix`. Twins draw back faces only, in a flat light colour with polygonOffset, so every cut wall reads as a solid plan wall. Only twins whose z range straddles the cut are drawn (see Real maps below).
  - Twins live in the unit's own group; map objects are never modified. Twins never raycast and mirror their source's visibility, count and instances each frame.
  - The map tree is rescanned incrementally every 30 frames, which picks up streamed-in, moved and removed meshes at any depth.
- **Under-floor dimmer.** A translucent sheet just below the viewed floor darkens whatever shows through underneath.
- **Floor selection.**
  - Auto mode picks the floor from the followed player's feet z, with hysteresis, through game-data's `floorForZ(mapKey, …)`. `ctx.map.manifest.floors` is used instead when present.
  - Manual control: `[` and `]` step floors and `\` returns to auto. This goes through `playback.setFloor`, so it persists in `usePlayback.floor`.
  - A floor indicator (DOM overlay, top floor first) has clickable floors, an AUTO button and a key hint.
- **Zoom.** PgUp/PgDn ease to a target zoom; the wheel zooms at the cursor once the view is panned. Half-height is clamped to 4–160 m.
- **Pan and recentre.**
  - Drag uses pointer capture and ends if buttons are released outside the window.
  - Double-click, the Recentre button or switching the followed player re-attaches the view to the player.
- Floor and zoom hotkeys are bound only while the overhead is active.

### Markers (`markers.ts`, shared by the overhead and the minimap)

- **Operators.** Operator discs show initials, with 3 letters when two players share initials (for example THE/THA). They switch to manifest operator icons (`roleImageUid` tiers) when assets exist.
- **Rings.** The followed player gets a white ring and a larger disc; DBNO players get an accent ring at 0.7 opacity.
- **View cones.** Cones use the horizontal FOV from `settings.camera.fovDeg ÷ zoom` and are hidden while the player is viewing a device. The fan is rewritten in place when the angle changes.
- **Trails.** Trails cover 5 s at 0.1 s steps, fading, presence-limited, and break on jumps.
- **Death X.** A death X appears at the victim's position at kill time.
- **Devices.**
  - Drones and cameras are shown in team colours.
  - Cameras count on the floor they watch: a 1.8 m mount offset stops a 2.6 m wall camera counting as 2F.
  - A device that someone is viewing gets a cone; the followed player's device gets a ring.
- **Defuser.** The defuser is a badge above the icons, at the upper right of its anchor, and pulses while armed.
- **Other floors.** Markers on another floor are dimmed to 0.35 opacity and 0.8 size.
- **Clipping.** Every marker is kept at or below `clipZ − 0.05`, so the floor clip never removes one.

### Minimap (`<Minimap/>`, API unchanged)

- When an engine is running, the tactical system renders the **real 3D map** into a render target at about 30 Hz:
  - The view is floor-clipped at the followed player's floor (its own auto floor), with caps.
  - It is centred on the followed player and rotated so their heading points up.
- **Render passes:**
  1. Scene to a linear HDR render target (HalfFloat when `EXT_color_buffer_float` is available, 4× MSAA).
  2. A full-screen pass that applies the renderer's own tone mapping, using three's `tonemapping_pars_fragment`, picked from `renderer.toneMapping`. It writes to an sRGB render target, so the minimap matches the main view.
  3. Markers drawn on top.
- **Read-back** uses `readRenderTargetPixelsAsync` (PBO and fence, no stall), with a synchronous fallback, then `putImageData` into the component's canvas, which is flipped with CSS.
- **Overlays:** a heading tick, a rotating N pointer (mirror-aware) and a floor chip (`data-testid="minimap-floor"`).
- **Without an engine** (for example in unit tests or a non-3D screen) the component falls back to a 2D dot map.
- The root element carries `data-mode="render" | "dots"` and `data-ready` (set on the first frame).

### Public surface (unchanged names)

- `register()`, `Minimap` and `MinimapProps` are unchanged.
- `overhead` gained additive fields: `targetHalfHeight`, `follow` and `clipZ`.
- `markReady('tactical')` is called once the system is initialised.
- Test hook `tactical`: `{active, floor, selection, clipZ, halfHeight, centre, follow, capTwins, minimapFrames, markers}`.

## Key findings and numbers

- **Mock floors.** The mock floors' walking surfaces, estimated from tracks, are 1F 0.0 and 2F 3.4. That gives cut heights of **1.6 m (1F)** and **5.0 m (2F)**.
  - B has no samples, so it falls back to −5 + 1.2 + 1.6, capped at its band top.
- **Unit 06's Villa bands** (B 6.0 / 1F 10.2 / 2F 14.5 / roof 19.9) put each band start about 1.2 m below the walking surface. That matches the fallback used here, so manifest or game-data bands work even without player samples.
- **Clipping at the band top** (2.2 m on the mock) cut exactly at the lintel bottoms and hid every door gap. The 1.6 m section keeps doors and windows readable.
- **Render-target colour.** Render targets in three are neither tone mapped nor sRGB-encoded unless the target texture is `SRGBColorSpace`. That is why the minimap uses a dedicated tone-map pass.
- **Fog.** Rendering a non-Scene root (the marker group) gives `scene.fog === undefined`, compared with `null` on the scene. Materials with `fog: true` would then switch programs between passes, so marker materials use `fog: false`.
- **Cost.** The minimap costs one extra scene render at about 30 Hz into a 4× MSAA target of size × DPR (440 px for the default 220 px at DPR 2), plus a 2-triangle tone pass.
- **Tests.** There are 48 unit tests in 5 files:
  - floor resolve, hysteresis, step and select, surfaces, clip and dim heights;
  - framing, zoom anchor, drag, minimap projection including the mirror, FOV, fans, trails, ribbons, deaths, device teams, marker z and dim, labels;
  - marker placement, dimming, cones (including the in-place FOV update), trails, deaths and defuser, devices;
  - caps twins and incremental rescan, clip plane and top-down camera orientation;
  - minimap sinks and host, `<Minimap/>` modes, tone-map function mapping, the floor overlay.
- **Gates.** The full suite has 82 tests passing and 4 skipped.

## E2E evidence

`apps/desktop/e2e/27-tactical.spec.ts` passes in 7.1 s. It runs mock round 1, paused at 60 s, in the overhead view.

| Check            | Evidence                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Overhead on 1F   | Auto 1F; `capTwins > 10`; clip 1.6; centre near the followed player; player 0 not dimmed and player 8 (on 2F) dimmed; canvas not blank. Screenshot `overhead-1F.png` shows cut walls as light plan walls with door gaps, cones, initials, and the dimmed 2F camera and players.                  |
| Overhead on 2F   | After `]`: clip 5.0. Screenshot `overhead-2F.png` shows 2F walls, with 1F players dimmed under the floor.                                                                                                                                                                                        |
| Zoom             | After PgUp ×3: half-height below 0.6× the previous value. Screenshot `overhead-2F-zoomed.png`.                                                                                                                                                                                                   |
| Pan and recentre | A drag sets `follow` to false; Recentre sets it back to true; `\` returns to auto/1F.                                                                                                                                                                                                            |
| FPV with minimap | The overlay hides; the minimap reaches `data-ready` with `data-mode="render"`, the floor chip reads 1F, more than 3 frames are drawn and both canvases are non-blank. Screenshots `fpv-minimap.png` and `minimap-crop.png` show the real map rotated heading-up, with markers and the N pointer. |
| Post-plant       | Seek to 162 s: auto 2F, the defuser is shown, 4 deaths. Screenshots `overhead-postplant.png` and `minimap-postplant.png` (floor chip 2F).                                                                                                                                                        |
| Console          | No console errors.                                                                                                                                                                                                                                                                               |

Screenshots are written by the frozen `shot()` helper to `apps/desktop/e2e/artifacts/27-tactical/`, which is gitignored. I read each one and compared it with `docs/research/ux-style.md`.

## Real maps: overhead floors (follow-up)

The README's `overhead.jpg` (Chalet R04 at 1:18, floor B) showed a blurred texture, a black wedge and no plan. Spec `91-overhead-floors` shoots every floor of a real round with player names hidden. It also logs `engine.bench` draws and an `engine.pick` grid of what drew each pixel. The picks found three causes:

- **Basement not clipped.** Game-data's learned bands start the bottom band 50 m under the lowest level (Chalet B −53.48 … −1.51). `clipZForFloor` took any band over 20 m for open, so B was drawn unclipped. The view was then the whole map seen from the sky, under a lid. Only a top band open above now means "no cut". A bottom band open below is cut at its surface + 1.6 m, capped at the band top. With no player samples, the surface falls back to the band top − 1.6. `dimZForFloor` dims below the surface − 1.2 on such a band, which covers the ground outside that lies lower than the basement.
- **Backdrop lid.** At B and R, every pick hit `chunk:600|backdrop`, Chalet's mountain ring. Seen from above it is a lid over the whole view, and the black wedge is where its back faces are culled. `MapCuller` takes `hideBackdrop`, and the map system sets it only in the overhead camera mode; other views keep the backdrop.
- **Ortho draw distance.** The overhead camera sits above the map's top bound, which a tall backdrop puts hundreds of metres up. Draw distances measured in 3D culled most of the map in the unclipped roof view. For an ortho camera, distances are now horizontal, and the cell test clamps the camera z into the cell box.

**Caps.** A twin is drawn only when its z range straddles the cut (`twinZRange`: the mesh box or the per-instance rows, cached on the instanceMatrix version). A twin wholly below the cut has its back faces hidden under its front faces, and one wholly above is clipped, so neither can show. Map geometry frees its vertex arrays after upload. A missing box then counts as straddling, instead of throwing: before that guard, the minimap path threw and left markers in the 3D view.

**Draw counts** (spec 91, `engine.bench` 20 frames, 1600 × 900, software GL, at 1:18 on Chalet R04 and 0:55 on Clubhouse R02):

| Floor | Chalet before                 | Chalet after      | Clubhouse before      | Clubhouse after   |
| ----- | ----------------------------- | ----------------- | --------------------- | ----------------- |
| B     | 1,289 (no cut: backdrop only) | 1,966 (cut −2.10) | 3,449 (no cut: roofs) | 2,021 (cut −2.80) |
| 1F    | 2,622                         | 2,454             | 2,917                 | 2,793             |
| 2F    | 2,933                         | 2,568             | 3,388                 | 2,954             |
| R     | 1,290 (backdrop only)         | 2,301             | 3,450                 | 2,482             |

Every floor that drew a plan before now draws fewer calls: −4 to −41 %, from the caps that no longer draw and the hidden backdrop. Chalet's B and R now draw more, because before they drew only the backdrop lid. Spec 46 (`R6_46_VIEWS=overhead`, Chalet R04) follows player 0 on auto floor B: 1,077 / 1,299 / 1,306 draws at t30 / 60 / 90 before (the lid), and 1,744 / 1,915 / 1,918 after (the basement plan). Frame time on software GL is mostly noise on this machine: two interleaved before / after pairs on Chalet gave 1F 88 / 163 ms before against 122 / 112 ms after, and 2F 102 / 196 against 159 / 161. Running the same after build twice spread 1F over 112–251 ms. Fewer draws and triangles (1F −6 % / −4 %, 2F −12 % / −9 %) do not show as a measured gain through that noise. B and R cost more (B 33–50 ms → 82–88 ms, 1.3 M → 7.0 M triangles), because they now draw the map.

Remaining look: on B, terrain cut at the basement's ceiling shows as white cap islands over the clear colour, where the hillside sits above the cut. The cap colour is still one flat tone.

## Contract changes

None. `packages/shared` is untouched. The tactical exports are additive only: new fields on `overhead`, and new internal modules.

## Integration needs

- **Unit 23 (HUD):**
  - Keep `<Minimap/>` in the HUD slot with the same props.
  - Hide it in the overhead view; the overhead shows its own floor indicator at the left middle of the viewport.
- **Unit 06 (floors):**
  - Merge `floorsForWorld(worldId)` and derived bands into `floorForZ`/`floorsFor`; `autoFloor` already calls `floorForZ(mapKey, z, prev)` deliberately.
  - Keep the convention that a band starts about 1.2 m below its walking surface. Without it, cuts rely on the data-estimated surfaces.
  - A MapScene manifest with `floors` takes precedence.
- **Unit 24 (map/engine):**
  - The map root's opaque meshes are twinned, never modified.
  - `renderer.clippingPlanes` is set while the overhead is active and restored on deactivate.
  - Keep map materials clippable (the default).
  - The minimap does one extra scene render at about 30 Hz with its own camera and clip plane.
  - Setting `scene.fog` is fine; marker materials ignore fog.
- **Units 07/19 (assets):** operator icons come from `AssetManifest.operators[roleImageUid].tiers`. The manifest is re-fetched when an `assets:status` event reports `ui.state === 'done'`.
- **Unit 22 (playback):** the floor selection uses `playback.setFloor` and `usePlayback.floor`.
- **Unit 25 (camera input):** overhead drag, wheel and double-click handlers on `ctx.canvas` act only while `cameraMode === 'overhead'`. They coexist with other pointer handlers. Pointer capture is taken on the canvas during a drag.
- **Keymap:** the actions `floor.up`, `floor.down`, `floor.auto`, `zoom.in` and `zoom.out` are bound only while the overhead is active.

## Dependencies needed

None.

## Known gaps

- **Data validation.** Floor cuts are checked on Chalet R04 and Clubhouse R02 (B, 1F, 2F, R; spec 91). Other maps are not checked yet. Stairwells and split-level rooms may still need per-map tweaks of `CUT_HEIGHT`.
- **Missing manifest icons.** Without manifest icons, operators show initials discs; no operator-to-icon mapping exists offline.
- **Cap colour.** The cap colour is a single flat tone. It does not use per-material colours, so very bright map floors can look close to the caps.
- **Minimap and floor changes.** The minimap auto floor follows the followed player only and ignores the overhead's manual selection, by design.
- **Mirrored worlds.** Mirror support (`sx`) is implemented and unit-tested, but unexercised because `MIRROR_X` is false.
