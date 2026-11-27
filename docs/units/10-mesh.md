# Unit 10 — Mesh decoder (`mesh`)

## What was built

All code is in `packages/forge/src/mesh/`:

| File                                | Purpose                                                                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `format.ts`                         | CompiledMesh header parser (`parseMeshHeader`), vertex-layout table (`VERTEX_LAYOUTS`, `findLayout`, positions-only `guessLayout`), half-float helpers |
| `decode.ts`                         | `decodeMeshPayload(payload, uid, opts)` → `DecodedMeshEx`, a pure, browser-safe decoder that throws `MeshDecodeError(code)`                            |
| `index.ts`                          | `decodeMesh(forge, uid, opts?)` (contract API), `decodeMeshSync`, `readMeshPayload` (uid-verified read), `tryDecodeMeshPayload`                        |
| `sweep.ts`                          | `listMeshUids` (mesh-bank enumeration), `spread`, `sweepMeshes` / `formatSweepStats`                                                                   |
| `obj.ts`, `preview.ts`              | OBJ export (one group per submesh, `usemtl slot<k>`) and a 2×2 preview sheet (perspective / front / side / top, coloured by material slot)             |
| `synthetic.ts`                      | `buildMeshPayload(spec)`: synthetic CompiledMeshObject payloads for tests (and downstream unit tests)                                                  |
| `cli.ts`                            | `cli mesh <uid>… / --sweep [N\|all] / --list [N]`                                                                                                      |
| `mesh.test.ts`, `mesh.real.test.ts` | 20 synthetic tests, plus 6 real-data tests gated by `R6_REAL=1`                                                                                        |

`decodeMesh` returns `DecodedMesh` (all contract fields). The extended `DecodedMeshEx` adds `info`, which holds:

- the islands
- island bounds
- palettes
- the cluster size
- counters for degenerate, out-of-range, island-range and unreferenced triangles
- warnings

It also adds `joints8`/`weights8` for 8-influence meshes. Options:

- `maxLods`
- `keepDegenerate`
- `flipV` (default true)
- `skip` (per stream)
- `guessUnknown`

### CLI

```
bun run --cwd packages/forge cli mesh <uid>… [--out dir] [--lod n] [--size px] [--no-obj]
bun run --cwd packages/forge cli mesh --sweep [N|all] [--forge substr] [--json file]
bun run --cwd packages/forge cli mesh --list [N|all] [--format f] [--min-verts n] [--max-verts n] [--limit k]
```
The default output directory is `%TEMP%\r6-e2e\10`. `--sweep` exits 1 when any decode failure, out-of-range index or bad output occurs.

## Format findings (measured on all 81,025 unique mesh-bank objects)

These findings correct or extend `docs/research/map3d.md` §2.

**Header.** The 20 u32 header fields `f0..f19` follow the `0xFC9E1595` magic at payload offset 12. The vertex buffer starts at payload offset 96.

- `f2` is a version:
  - `0` = interleaved vertices, and island records hold the **first index** plus a raw triangle count (23 + 3 meshes).
  - `1` = planar streams with 64-triangle clusters. `f8` holds 44 B per cluster and `f9` holds 256 B per cluster.
  - `2` = like `1`, plus `f6` (= 2·nLods B per vertex) and `f7` (a skinned-only blob). The decoder does not need these.
- `f13` is the LOD count and `f15` the island count. `map3d.md`'s "at+76 nLods / at+84 nIslands" is off by one field. `characters.md`'s "13/15" is right.
- `f12` is the vertex format id.
- `f19` is the offset (relative to the vertex buffer) of the 268-byte island palette records.

**Island record** `[3, indexOffset, vertexCount, first, count, slot, ?, 0, 0]`:

- Vertex ranges are the cumulative LOD0 counts, and every LOD shares them.
- `rec[1]` is **added to every u16 index of the island**. It is non-zero only in meshes with more than 65,535 vertices (e.g. `29355593988`: 71,741 vertices). Without it those meshes render garbage while still showing "0 out-of-range".
- For `f2 = 0`, `rec[3]` is a first _index_, not a first triangle. Using it as a triangle index runs past the index buffer in multi-island meshes.

**Island bounds** (`f2 ≥ 1`) are 32 B each: centre xyz, half-extent xyz and 2 unknown floats. The decoded per-island extents match them with a p99 ratio of 1.00. Float formats match to about 1e-8 relative error, int16 formats within quantisation.

**Palette record** (268 B per LOD0 island) is `[flag, 0, n, slot, u16 ?, u16 vertexCount, n, u8 bones[n]…]`. The stored vertex joints are **already binding bone indices**: the palette is the island's bone set, not a local→global remap. This was checked on per-island histograms, where used joints = palette exactly. Remapping produced 32.8 M "misses"; the final count is 1,681 of about 37 M influences, almost certainly LOD-only vertices.

**Vertex formats.** Streams are planar for `f2 ≥ 1` and interleaved for `f2 = 0`, in the same attribute order:

| f12 | stride | layout                                                                                                      | meshes |
| --- | ------ | ----------------------------------------------------------------------------------------------------------- | ------ |
| 2   | 24     | int16 xyz·s/32768 (s = int16 w; **sign(s) = tangent handedness**), normal, tangent, colour RGBA8, uv0 half2 | 77,124 |
| 1   | 36     | f32 xyz, normal, tangent, binormal, uv0, joints×4, weights×4                                                | 3,408  |
| 10  | 40     | f32 xyz, normal, tangent, binormal, uv0, uv1, joints×4, weights×4                                           | 447    |
| 8   | 44     | f32 xyz, normal, tangent, binormal, uv0, joints×8, weights×8                                                | 43     |
| 9   | 92     | f32 xyz + 80 B unknown (positions only)                                                                     | 3      |

Attribute decoding:

- Normals, tangents and binormals are u8, decoded as `(b − 127)/127`, where 127 = 0 (`fe 7f 7f` = +X exactly), then renormalised.
- u8 weights sum to 253–255 and are normalised by their sum.
- There is no 28-byte (0x1C) stride in this build. The `0x18/0x24/0x28/0x2C/0x5C` keys seen earlier were hex.

**Winding and tangent space.** The face normal (right-handed, counter-clockwise, Z up) agrees with the averaged vertex normals on 99.4–99.99 % of triangles in every format. The tangent agrees with dP/du on 99.4 % or more. With **GL-flipped v**, `cross(n, t)·w` follows +v′ on 99.5 % or more of triangles. That holds with w = sign(s) for format 2 and w = sign(dot(cross(n, t), b)) for the float formats. So `tangents[3]` is emitted as-is with `flipV` (default) and negated with `flipV: false`.

**Vertex colour.** 95 % of the values are grey. Alpha is the main payload (49 % of values ≠ 255). Colours are emitted only when not all-white (19,488 meshes). The channel order is assumed to be RGBA.

## Numbers (e2e)

**`cli mesh --sweep 5000`** (spread over all 20 banks): 5,000/5,000 decoded in 4.3 s.

- 0 failed, 0 out-of-range triangles, 0 bad-output meshes, 0 island-range violations, 0 unreferenced triangles
- 0 uid mismatches, no unknown layouts
- strides `{24: 4750, 36: 212, 40: 36, 44: 2}`

**`cli mesh --sweep all`**: 81,025/81,025 unique uids (82,689 index entries) decoded in 61 s.

- 0 failed, **0 out-of-range indices**, 0 bad output, 0 island-range violations, 0 unreferenced triangles, 0 uid mismatches, 0 non-finite positions
- 93.0 M vertices, 66.5 M LOD0 triangles, 103.4 M all-LOD triangles; 8.49 M degenerate cluster-padding triangles stripped
- LOD counts `{1: 64358, 2: 7739, 3: 1368, 4: 5841, 5: 16, 6: 1703}`, at most 20 islands
- 3,898 skinned meshes (43 with 8 influences): 0 weight-sum errors, maximum joint 251, 447 with uv1
- Unknown strides: **none** (counts per format above). The sweep JSON is at `%TEMP%\r6-e2e\10\sweep-all.json`.

**Previews.** All are local verification renders of the installed data in `%TEMP%\r6-e2e\10\`. Nothing is committed.

- Clubhouse props found through the map's mesh wrappers (3,826 wrappers → 2,337 meshes, 2,334 decodable; the other 3 uids are not meshes):
  - `139339394102.png`: hinged cabinet, 1.00 × 0.70 × 0.93 m
  - `409302219686.png`: counter, 2.19 × 0.77 × 1.20 m
  - `37481493027.png`: cabinet on legs
  - `22439862278.png`: scissor-lift bench
  - `407253371556.png`
- `29355593988.png`: 71,741-vertex pipe run, which exercises index offsets
- `37212562946.png`: v0 interleaved, 7 islands
- `64744913538.png`: operator body `0xF1318FA82`
  - skin4, 50,328 vertices, 8 islands, 6 LODs
  - A-pose, headless (the head is a separate mesh), feet at z ≈ 0, +Y forward
  - height 1.656 m, hands ±0.556 m
  - maximum joint < 103 (the 103-bone binding), palette misses 0
- `22439848822.png`: weapon `0x53984EB76`, skin4-uv1, 4-bone palette, 0.89 m long

All of these looked correct when Read, with clean geometry and no spikes or flipped faces.

**Tests.** `bun run typecheck` passes. `R6_WORKER=1 bun run test` passes (forge mesh: 20 passed, 6 real-data tests skipped without `R6_REAL`). With `R6_REAL=1`, all 26 pass in about 1.7 s, including a 3,000-mesh spread sweep. `bun run check-owned 10` reports ok. `bun run lint` fails only on the pre-existing, coordinator-owned `docs/units/BRIEF.md` format error; the mesh files are clean.

## Contract changes

**None** to `packages/forge/src/contracts.ts` or `packages/shared/src/contracts/**`.

- `decodeMesh(forge, uid)` gained an **optional** third parameter `opts?: DecodeMeshOptions`. Its name, return type and existing call sites are unchanged.
- New exports live only under `mesh/`. They are not re-exported from `packages/forge/src/index.ts` (frozen). Import them as `../mesh`.

## Integration needs

**Unit 12 (mapscene).**

- Use `decodeMesh(forge, uid, { maxLods })` and `lods[l].submeshes[{ start, count, slot }]`. `slot` indexes the placement's `materialUids`.
- Indices are `Uint32Array` and can exceed 65,535.
- `decodeMeshSync(...).info.islandBounds` gives per-island culling boxes for free.
- **UV caveat:** per the contract, `uv0` is GL-flipped (v′ = 1 − v). Raw BCn data uploaded as `CompressedTexture` is top-row-first and cannot be flipped by `flipY`. Either sample with `1 − v′` (for example `texture.repeat.y = -1; offset.y = 1`) or decode with `{ flipV: false }`; tangent w follows automatically.

**Unit 13 (characters).**

- `joints` are **binding bone indices**, i.e. the order of the 80-byte records in `0x7DFEB735`. Set `bonePalette[j] = binding.bones[j].boneId` from the binding: the mesh has no hashes, so `bonePalette` is left undefined.
- Meshes with 8 influences expose the top 4 renormalised in `joints`/`weights`, and all 8 in `joints8`/`weights8`.
- Body meshes have no head; the head is a separate model.

**Coordinator (core).**

- Every mesh read goes through `readMeshPayload`, which checks the returned sub-file uid against the request, which matters while the `entrySub` u16 bug exists. On a mismatch it recovers the right sub-file from `Resource.siblings`, otherwise it reports `uid-mismatch` (counted separately in the sweep).
- The mesh banks show 0 mismatches today. `core/` was not edited.
- `forge.kindOf` is not trusted on first use; the kind comes from the verified sub-file.

## Dependencies needed

None.

## Known gaps

- Format 9 (3 meshes, stride 92) decodes positions only. Its 80 B per vertex look like extra float vectors (morph or simulation data?).
- Not decoded or not needed:
  - header `f6`/`f7`/`f14`/`f16`
  - `f17`/`f18` (radius-like floats)
  - island `rec[6]` (per-LOD count in skinned v2 meshes)
  - the palette-record `u16 @4`
  - the last 2 floats of the island bounds
  - the cluster data in `f8` (44 B) and `f9` (256 B), likely meshlet culling data
- The 4th byte of the normal and tangent u8×4 is ignored. Its meaning is unknown; it is not handedness.
- The vertex-colour channel order (RGBA vs BGRA) is unverified; 95 % of values are grey.
- The int16 decode divides by 32768 (verified to quantisation against island bounds); 32767 cannot be ruled out at that precision.
