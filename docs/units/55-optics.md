# Unit 55: optics (`optics`)

Unit 55 replaces the procedural rail optic with the replay's real weapon attachments. Each weapon now draws
its sight, barrel, grip, laser and magazine as named in the replay loadout, in the item's default skin, at
the weapon's own sockets, in first and third person. Sights get see-through glass and the game's reticle
texture and colour. The reticle is collimated: it stays on the sight axis at infinity, with no parallax.
The viewmodel exposes the sight's real aim point, eyepiece and magnification for the ADS pose (unit 54).

What the data does not give stays as before or is marked as a guess:

- the ADS eye position (pose, unit 54);
- reticle brightness and glass opacity;
- the replay zoom of the 3.5x;
- the player's equipped skin and charm.

Research notes: [docs/research/attachments.md](../research/attachments.md).

## What was built

### Contract (`packages/shared/src/contracts/attachments.ts`, new)

- `AttachmentAsset` (`format: 'r6-attachment'`, version 1) is the per-uid manifest:
  - `role` and `kind`, `name`, and `none` (`REMOVE` items);
  - `sight`: category, magnification, aim point, reticles (colour, cutoff, texture, quad centre and size,
    uv map), lenses (front/rear, centre, size, colour);
  - `mount` socket hash, `nodes` (mount frame) and `mountInWeapon`;
  - for the weapon part, `weapon`: weapon item uid, merged sockets, iron aim (pistols) and muzzle;
  - `model`: GLB url, triangles, primitives, bounds and the default skin uid;
  - `error`.
- `ATTACHMENT_PARTS` maps the loadout part hashes to roles.
- `attachmentUrl(uid, file)` builds cache URLs.
- IPC `assets:ensureAttachments(uids)` returns `Record<uid, AttachmentRef | null>`.
- `AssetStatus.attachments`.
- Additive edits: `AssetKind` and `JobKind` gain `'attachments'` (`contracts/assets.ts`), and
  `contracts/index.ts` re-exports the new file.

### Forge: decode and export (`packages/forge/src/attachment/`)

- **`records.ts`**:
  - the attachment item kinds and the part-to-role map;
  - the socket node hashes;
  - tagged-string names, `REMOVE`, the sight category and the magnification from the name.
- **`resolve.ts`**: item → name and category, default skin, appearance → entities → bindings and
  skeletons. For the weapon part, weapon item → model (character weapon path) plus socket skeletons
  (`E261EA92`). It also merges skeletons through shared nodes and expresses nodes in the mount frame.
- **`build.ts`** (`ATTACHMENT_BUILD_VERSION` 1), one cache directory per uid:
  - **Meshes:** decoded and baked into the mount frame (column-major inverse binds).
  - **Reticles:** material class 25 is taken out of the GLB. The texture goes to `reticle_<tex>.png` (mip
    ≤ 1024 px) and the quad's affine uv map is fitted by least squares.
  - **Lenses and tube:** lens glass (planar ±Y groups) and the black tube interior get flagged materials.
  - **Skins:** ID materials take the default skin's materials.
  - **Weapon part:** baked through the character rig code, with its sockets, iron aim and muzzle.
  - **Output:** `manifest.json`, `build.json`, `model.glb`, an optional `preview.png` from the CLI, and
    `buildAttachments(ctx, uids)` with progress.
- **CLI:** `forge attachment <uid…> [--uids-file] [--out] [--force] [--tier] [--preview]` and
  `forge attachment inspect <uid…>`.
- **Code version:** `assetVersions.ts` gives `attachments` → `at1`, so caches rebuild when the builder
  changes.
- **Tests:** `attachment.test.ts` has 8 synthetic tests. `attachment.real.test.ts` (R6_REAL) covers holo,
  2.5x, reflex, suppressor, a rifle, a pistol and `REMOVE`.

### Main: asset job (`apps/desktop/src/main/assets/`)

- `attach.ts` (new) holds the `ensureAttachments` flow, job keys, mock manifests and status.
- `service.ts` adds the `attachments` job kind: a multi-key job with demand boost 2.5, tiered freshness
  with the code version, `ensureAttachments`, and status.
- `cache.ts` makes the kind clearable and sized. `executors.ts` and `mock.ts` add the mock manifests.
  `index.ts` wires the IPC handler.
- One job builds all of a round's uids: 97 uids on Outback in about 62 s on first open, cached after.

### Renderer: optics (`apps/desktop/src/renderer/src/features/optics/`, new)

- **`loadout.ts`** groups `Loadout.attachments` per player weapon. It draws the weapon, sight, barrel,
  grip, under-barrel and magazine parts, and skips weapons without a weapon part.
- **`compose.ts`** builds the composed weapon:
  - the weapon GLB plus each attachment at its socket, in the bare weapon's grip frame, so hands and IK
    keep their meaning;
  - the sight line from the aim node, the muzzle from the barrel's muzzle node and the eyepiece from the
    rear lens;
  - pistols aim over their iron node;
  - the procedural rail optic only as a counted fallback when a named optic's model fails;
  - glass and reticles added per holder through `decorate`;
  - draw and triangle stats.
- **`reticle.ts`** draws the collimated reticle. The fragment shader casts the eye ray in the sight's mount
  frame, projects its direction onto the reticle plane and samples the mask through the fitted uv map, with
  a cutoff step for the masked reticles. The result:
  - the reticle centre always lies along the sight axis, wherever the eye is (no parallax);
  - it is unlit and not tone mapped, so it reads in the dark;
  - the smallest lens is the aperture.

  Glass is a thin tinted transparent material.
- **`index.ts`** (`OpticsLibrary`):
  - takes the round's loadouts and requests the uids;
  - loads the manifests, GLBs and reticle textures, and composes each weapon;
  - `weapon(player, slot, kind)` serves the character and viewmodel holders;
  - test hooks: `optics` (stats and viewmodel sight line) and `optics.enabled` (A/B).

### Characters, viewmodel and HUD (small edits)

- `assets.ts`: `LoadedWeapon` gains optional `key`, `decorate`, `aim`, `magnification` and `eyepiece`.
  `loadPart` is exported.
- `proxy.ts`: `WeaponModelInfo` gains optional `aim`, `magnification` and `eyepiece`.
- `character.ts` and `viewmodel.ts`: `setWeapon(…, real?)` takes the composed weapon, keys the holder on
  it, calls `decorate` and undoes it on clear. No pose, IK or animation code changed.
- `characters/index.ts`: owns the `OpticsLibrary`, passes `optics.weapon(…)` to both holders each frame,
  and registers the hooks.
- `hud/model.ts`: the first-person crosshair hides while aiming down sights (the weapon's own sight takes
  over, as in the game). Third person keeps the ADS dot. Tests updated.

## Findings

Reference round: Outback R02 (`Match-2026-11-26_20-04-49-3440-R02.rec`).

### Decode and export

The round's loadouts name 97 attachment uids, all resolved:

| role         | uids | contents                                                                |
| ------------ | ---- | ----------------------------------------------------------------------- |
| weapons      | 17   | 3.3k to 15.6k triangles each                                            |
| sights       | 16   | 5 EosHolo, 2 RedDot, 1 Reflex, 3 SCOPE 2.5x B, 5 iron (no model)        |
| barrels      | 16   | 4 Flash, 4 Muzzle Brake, 3 Compensator, 1 Suppressor, 1 Heavy, 3 REMOVE |
| grips        | 16   | 8 Stub Grip, 8 HORIZONTAL GRIP placeholders (no model)                  |
| magazines    | 15   |                                                                         |
| under-barrel | 17   | 9 Laser, 8 REMOVE                                                       |

- One attachments job builds them all in about 62 s on first open. Later opens are cached: optics were
  ready 0.4 s after the map and characters.
- 13 of 17 weapon parts found a default skin. The other 4 use 3 weapon items. Of the modelled
  attachments, all but 3 found one (a magazine and two 162-triangle lasers).

### Composition (`optics` hook)

- 17 of 17 weapons composed, with 0 missing weapon models and 0 fallback optics.
- 56 attachments drawn from their real models, 1 unplaced (the `8C7E1437` magazine), 0 failed.
- Sight lines (aim node height above the grip frame):
  - 2.5x: 0.181 to 0.190 m;
  - holo: 0.137 to 0.213 m;
  - red dot: 0.117 to 0.125 m;
  - reflex: 0.102 m;
  - pistol irons: 0.096 to 0.104 m.
- On the same weapons, the old bounds heuristic was 0.001 to 0.034 m off (e.g. Ash 2.5x: 0.1845 real vs
  0.1908; Mute's secondary holo: 0.1368 vs 0.1031).

### Look

All screenshots were read; see E2E evidence for the paths.

- **Hip fire, 1P and 3P.** The real ACOG-type 2.5x, holo, red dot, reflex, suppressors, grips and lasers
  sit on their rails in the default finish. Thermite's 556xi with the 2.5x matches the game's hip frame
  from the tutorial footage: scope on top of the receiver, right of centre.
- **Reticles.** They show the game's own masks and colours. The shots show the 2.5x (stadia plus
  chevron) and the holo (a segmented ring with a dot). The red dot and the green reflex use the same path,
  but no ADS shot covered them. Reticles stay on the weapon axis whatever the eye offset (unit tests check
  uv = centre for eyes up to 6 mm off axis).
- **ADS.** The sight is centred and the reticle visible in Ash's 2.5x shot. Two differences from the game
  remain, both in the ADS pose (see Integration needs):
  - the scope is about 4× smaller on screen than in the game's footage (eyepiece opening 0.08 vs 0.28 to
    0.33 of the screen height);
  - on some players (Mute, Noor, Tubarão) the weapon axis is about 2° off the camera, so the collimated
    reticle sits right of centre or outside the window.
- **HUD.** The hip crosshair is visible in first person and hidden in first-person ADS.

### Frame cost

Draws and triangles are per holder: the viewmodel and each character draw their own copy.

- **Per composed weapon:** 2 to 16 draws and 6.4k to 24.8k triangles (e.g. Ash's R4-C with a 2.5x and
  four more attachments: 12 draws, 24.8k triangles).
- **Real round, attachments on vs off, same frame:**

  | view                          | draws on / off | triangles on / off | fps on / off            |
  | ----------------------------- | -------------- | ------------------ | ----------------------- |
  | free camera over the team, ×2 | 3815 / 3718    | 7.565M / 7.508M    | 10.2, 10.1 / 10.7, 10.8 |
  | 12 first-person frames        | +66 to +102    | +29k to +67k       |                         |

  Per character that is about +10 draws and +6k triangles: +2.6 % draws and +0.8 % triangles for the
  frame. fps was 5 % lower with attachments on, measured on a machine running other units' workers
  (CPU 43 to 65 %, 15 other Electron processes).
- **24-engine and 46-frame-cost (mock data, no attachment models).** The non-stress 24-engine tests and
  the 46 stress per-pass test pass. The 24-engine stress test (fpsAvg ≥ 58) fails on this machine for
  both base and branch:

  | run (interleaved)    | aerialOrbit fps | 3 poses ms/frame (synced) | draws (3 poses)   |
  | -------------------- | --------------- | ------------------------- | ----------------- |
  | base `phase4-optics` | 12.8            | 33.3 / 24.7 / 21.8        | 1225 / 1271 / 879 |
  | branch               | 26.0            | 27.9 / 29.7 / 18.5        | 1221 / 1271 / 879 |
  | base                 | 20.9            | 28.1 / 95.0 / 17.4        | 1229 / 1271 / 881 |
  | branch               | 41.7            | 29.3 / 26.5 / 19.9        | 1220 / 1271 / 879 |

  The draw and triangle counts match (the mock round has no attachment models), so the stress scene is
  unchanged. The failure is machine load. Thresholds are unchanged.

## E2E evidence

`apps/desktop/e2e/55-optics.spec.ts` (R6_REAL, Outback R02, asset cache copy
`%TEMP%\r6-e2e\55\assets`) passed twice (3.9 and 3.8 min). Its output is in `%TEMP%\r6-e2e\55\shots`:

- `log.txt`: shot times, draws and triangles per shot, the viewmodel sight line, the team A/B and the
  engine stats;
- `optics.json`: the per-weapon stats;
- `p<i>-<operator>-{hip,ads}-{after,before}.png`: first person with attachments on and off, for Ash
  (2.5x), Thermite (2.5x), Tubarão (holo, pistol irons), Noor (holo + suppressor + laser), Mute
  (secondary with holo) and Blitz (P12 irons);
- `p<i>-<operator>-3p-{right,left}.png`: third-person close-ups;
- `overview-after.png`: the team A/B view.

Other evidence:

- `%TEMP%\r6-e2e\55\shots-run1\crops\`: 3× crops of the sight in each ADS shot and of the hip crosshair
  (first run).
- `%TEMP%\r6-e2e\55\videos\t01_ads_17.2.png`, `t02_ads_18.5.png` and `t01_hip_26.2.png`: the game
  footage frames used for comparison.
- `%TEMP%\r6-e2e\55\ab\{base,branch}-{1,2}.log`: the stress A/B logs. `e2e-perf.log` holds the first
  24/46 run.

Gates: `bun run typecheck`, `bun run lint` (3 warnings in files this unit did not touch) and
`R6_WORKER=1 bun run test` (162 files and 1651 tests passed) all pass. `check-owned` lists only the four
files under Integration needs.

## Contract changes

- New `packages/shared/src/contracts/attachments.ts`.
- `packages/shared/src/contracts/assets.ts`: `AssetKind` and `JobKind` gain `'attachments'` (additive).
- `packages/shared/src/contracts/index.ts`: `export * from './attachments'`.

## Integration needs

Edits outside the owned paths (each small and self-contained):

- `apps/desktop/src/main/workers/extract.worker.ts`: the `attachments` job branch. It calls
  `buildAttachments(ctx, key.split(','))` and returns counts.
- `apps/desktop/src/renderer/src/features/loading/stages.ts`: `JOB_LABEL.attachments` is
  `'weapon attachments'`, so the loading bar names the job.
- `apps/desktop/src/main/assets/cache.test.ts`: the expected kinds map gains `attachments: 0`.
- `apps/desktop/src/main/assets/attach.test.ts`: the colocated test of the owned `attach.ts`.
  `check-owned` flags it because the ownership glob `{attach*,…}.ts` does not expand `*` inside braces.
- `packages/shared/src/contracts/{index,assets}.ts`: see Contract changes.

For unit 54 (viewmodel-anim, ADS pose):

- **Inputs.** `WeaponModelInfo` (the viewmodel's and each character's `weapon.info`) now carries:
  - `aim`: the real sight point in the holder (grip) frame. `sightHeight` already equals `aim[2]`, so
    the current ADS offset `[0, 0.22, −sightHeight]` uses it.
  - `eyepiece`: the Y of the sight's rear lens in the same frame.
  - `magnification`.
- **Eye relief.** The game's ACOG ADS frames show the eyepiece opening over 0.28 to 0.33 of the screen
  height. Ours shows about 0.08, because the eye sits 0.29 to 0.34 m behind the rear lens (grip
  0.22 m ahead + eyepiece 0.065 to 0.12 m). Under the current 62° viewmodel framing, matching the footage
  needs the eye about 7 cm behind a 25 mm lens: ADS `y = eyepiece − 0.07` for magnifying sights. This is
  measured from footage, not game data. If the game draws the viewmodel at the zoomed world FOV instead,
  the depth compression in `viewmodel.ts` would also have to stop at ADS.
- **Axis alignment.** The collimated reticle shows where the weapon axis points. In ADS shots the axis
  is off the camera axis by about 2° (Mute: reticle 47 px right of centre; Noor and Tubarão: the sight
  seen from below, reticle outside the window). In the game the reticle sits at screen centre in ADS.

Other units:

- `CHARACTER_BUILD_VERSION` is not bumped: the character builds are unchanged.
- Unit 39: `KIND_SKIN_SET` (`0x8AA20BD3`) is the barrel attachment item kind. Its "≈194 skins" are the
  barrel's per-weapon-skin variants.

## Known gaps

- **Equipped skin.** The player's weapon skin (`33E7DDEF` part) is not applied. Weapons and attachments
  draw in the item default. Three Outback weapon items (4 loadout weapons) have no default skin we could
  find and keep their own materials.
- **Charms** are not drawn. **Magazine rounds** (`650079B4`) have no weapon socket and are not drawn.
  One magazine on mount `8C7E1437` has no socket on its weapon (counted `unplaced`).
- **`HORIZONTAL GRIP [PLACEHOLDER]`** has no model (no grip, as the name suggests).
- **Guesses:** reticle brightness (unlit, intensity 1), glass opacity 0.1, the lens and tube
  classification (no glass flag in the data), and the reticle colour (data default; the player's colour
  choice is not in the replay).
- **3.5x zoom.** The replay zoom 0.439 is unexplained (§6 of the research notes). The FOV model is
  unchanged.
- **Scope image.** It is not magnified inside the lens. The whole view zooms with the replay zoom, as the
  current game does.
- **ADS framing** depends on unit 54 (see Integration needs).
