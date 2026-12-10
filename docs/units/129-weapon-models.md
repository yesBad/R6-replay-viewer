# Unit 129: weapon and scope models (`weapon-models`)

A user on 0.2.0-beta.6 with a full Steam install labelled Y11S3 (10030685) saw only the proxy gun and the procedural
rail optic on every operator, and the animation library failed (unit 123). This unit checks every weapon and optic
of the replay corpus and of the game data on both installed builds through the app's own path, fixes what failed,
and retries the stand-ins whose cause may pass (unit 124 reports them).

## Coverage

A rerunnable check (see `docs/DEVELOPMENT.md`, "Weapon and optic coverage"):

1. `bun run --cwd packages/rec-parser cli weapon-parts <MatchReplay> --out parts.json` lists every distinct loadout
   weapon of the corpus per build: its parts (body, sight, barrel, grip, under-barrel, magazine), operator, slot and
   equipped skin. 335 rounds, none failed: 9429324 823 weapons, 9636829 223, 10030685 1,580, 10048442 800, 10050079
   381.
2. `bun run --cwd packages/forge cli attachment coverage --parts parts.json --code <builds> --skins --operators`
   builds every part key (default skin and the equipped skin) with `buildAttachment`, the function the asset service
   runs, into a scratch cache, and validates the output (`judgePart`): no error, the role the loadout slot expects,
   a GLB that parses (header, JSON chunk, buffers, accessors in range), a weapon body with a model and sockets, a
   non-iron sight with a model, an aim node, a reticle with a readable mask and, for scopes, a rear lens.
   `--operators` also checks every operator's own slot-2 and slot-3 weapon items (what the character export's
   `weapon_<slot>.glb` holds, drawn when a replay weapon is missing) through item → model → mesh decode.
3. Verdicts: `ok`; `empty` (a "no attachment" item, an iron-sight or horizontal-grip placeholder, or a placeholder
   weapon item: nothing to draw, as in game); `fail` (the app would draw the proxy, the rail optic or nothing where
   the game draws a model). The CLI exits 1 on any failure and reports forge read errors.

`coverage.real.test.ts` (`R6_REAL=1`) runs a fixed set of reference parts and the operator weapons on Y11S3, the
whole corpus with `R6_COVERAGE_PARTS`, and the Y11S4 cases with `R6_GAME_DIR_Y11S4` / `R6_FORGE_INDEX_Y11S4`.

### Results

| build                     | loadout weapons | part keys (with skins) | ok    | empty | fail before | fail after | forge read errors |
| ------------------------- | --------------- | ---------------------- | ----- | ----- | ----------- | ---------- | ----------------- |
| Y11S4 10050079            | 381             | 2,783                  | 2,119 | 664   | 2           | 0          | 0                 |
| Y11S3 10030685 + 10048442 | 2,380           | 10,331                 | 8,291 | 2,040 | 0           | 0          | 0                 |

The corpus's older builds (9429324, 9636829) have no install here, so their weapons weren't built; a replay of one
is played with the installed build's records.

| operator weapons (`--operators`) | operators | slots | ok  | placeholder (`empty`) | fail |
| -------------------------------- | --------- | ----- | --- | --------------------- | ---- |
| Y11S4 10050079                   | 78        | 152   | 150 | 2                     | 0    |
| Y11S3 10030685                   | 78        | 152   | 150 | 2                     | 0    |

The two placeholders are FUZE slot 2 (`!!NULL WEAPON`, item `344987301951`) and SENS slot 2
(`POF9_DO_NOT_USE_YET`, `379128591524`): the operator records point to items without a model. Replays always carry
the real weapon, so they matter only when a weapon track has no replay loadout.

Per weapon and optic on Y11S4 (names as the game data has them; `loadouts` is the number of loadout weapons that use
it, the other columns count part keys):

| weapon or optic                         | kind   | loadouts | ok  | empty | fail before | fail after |
| --------------------------------------- | ------ | -------- | --- | ----- | ----------- | ---------- |
| .44 VENDETTA                            | weapon | 1        | 4   | 8     | 0           | 0          |
| 416-C CARBINE                           | weapon | 5        | 29  | 6     | 0           | 0          |
| 417                                     | weapon | 5        | 20  | 5     | 0           | 0          |
| 552 COMMANDO                            | weapon | 6        | 35  | 6     | 0           | 0          |
| 556XI                                   | weapon | 6        | 33  | 4     | 0           | 0          |
| 6P41                                    | weapon | 1        | 8   | 2     | 0           | 0          |
| 9X19VSN                                 | weapon | 5        | 30  | 4     | 0           | 0          |
| AA12                                    | weapon | 1        | 6   | 4     | 0           | 0          |
| AK-12                                   | weapon | 7        | 39  | 6     | 0           | 0          |
| AK-74M                                  | weapon | 3        | 20  | 2     | 0           | 0          |
| AMELIMG82Name                           | weapon | 1        | 8   | 2     | 0           | 0          |
| AR33                                    | weapon | 1        | 10  | 0     | 0           | 0          |
| ARX200                                  | weapon | 4        | 21  | 3     | 0           | 0          |
| ATRAX F90                               | weapon | 2        | 17  | 0     | 0           | 0          |
| BAILIFF 410                             | weapon | 9        | 26  | 21    | 0           | 0          |
| BEARING 9                               | weapon | 6        | 27  | 9     | 0           | 0          |
| BERETTA92                               | weapon | 1        | 8   | 4     | 0           | 0          |
| BERYL762Name                            | weapon | 5        | 30  | 3     | 0           | 0          |
| BoomStick                               | weapon | 3        | 8   | 2     | 0           | 0          |
| BOSG112Name                             | weapon | 2        | 8   | 10    | 0           | 0          |
| C75 AUTO                                | weapon | 7        | 24  | 20    | 0           | 0          |
| C8-SFW                                  | weapon | 4        | 18  | 9     | 0           | 0          |
| COMMANDO 9                              | weapon | 1        | 10  | 0     | 0           | 0          |
| CSRX300                                 | weapon | 2        | 6   | 8     | 0           | 0          |
| D-50                                    | weapon | 12       | 40  | 17    | 0           | 0          |
| DC7                                     | weapon | 1        | 10  | 0     | 0           | 0          |
| DP-28                                   | weapon | 1        | 4   | 6     | 0           | 0          |
| F2                                      | weapon | 6        | 29  | 4     | 0           | 0          |
| FMG-9                                   | weapon | 2        | 13  | 3     | 0           | 0          |
| FNP 9                                   | weapon | 9        | 33  | 16    | 0           | 0          |
| GSH-18 DESCRIPTION                      | weapon | 7        | 30  | 19    | 0           | 0          |
| HANDGUN                                 | weapon | 2        | 6   | 8     | 0           | 0          |
| ITA12S                                  | weapon | 1        | 2   | 8     | 0           | 0          |
| K1A                                     | weapon | 1        | 8   | 2     | 0           | 0          |
| L85A2                                   | weapon | 1        | 8   | 2     | 0           | 0          |
| M1014                                   | weapon | 7        | 31  | 22    | 0           | 0          |
| M249                                    | weapon | 1        | 10  | 0     | 0           | 0          |
| M4                                      | weapon | 4        | 23  | 4     | 0           | 0          |
| M45 MEUSOC                              | weapon | 3        | 18  | 10    | 0           | 0          |
| M590A1                                  | weapon | 12       | 23  | 23    | 0           | 0          |
| MBZ-19                                  | weapon | 2        | 13  | 3     | 0           | 0          |
| MK 14 EBR                               | weapon | 3        | 19  | 5     | 0           | 0          |
| MK1 9MM                                 | weapon | 7        | 25  | 16    | 0           | 0          |
| MODEL 586                               | weapon | 6        | 24  | 24    | 0           | 0          |
| MP5                                     | weapon | 8        | 40  | 5     | 0           | 0          |
| MP5K                                    | weapon | 4        | 20  | 7     | 0           | 0          |
| MP7                                     | weapon | 7        | 34  | 12    | 0           | 0          |
| MPX                                     | weapon | 7        | 39  | 6     | 0           | 0          |
| MX4 STORM                               | weapon | 3        | 15  | 3     | 0           | 0          |
| OTS-03                                  | weapon | 1        | 10  | 0     | 0           | 0          |
| P10 RONI                                | weapon | 1        | 10  | 0     | 0           | 0          |
| P12                                     | weapon | 7        | 34  | 16    | 0           | 0          |
| P226                                    | weapon | 4        | 18  | 12    | 0           | 0          |
| P229                                    | weapon | 2        | 10  | 9     | 0           | 0          |
| P90                                     | weapon | 4        | 24  | 7     | 0           | 0          |
| PARA-308                                | weapon | 6        | 38  | 4     | 0           | 0          |
| PCX-33                                  | weapon | 1        | 8   | 2     | 0           | 0          |
| PMM DESCRIPTION                         | weapon | 3        | 16  | 11    | 0           | 0          |
| Pocket Slug                             | weapon | 3        | 16  | 10    | 0           | 0          |
| PR15Name                                | weapon | 10       | 45  | 16    | 0           | 0          |
| PRB92                                   | weapon | 7        | 31  | 19    | 0           | 0          |
| primary of MAVERICK (hash 139558931653) | weapon | 1        | 8   | 2     | 0           | 0          |
| primary of TUBARÃO (hash 139558931653)  | weapon | 1        | 10  | 0     | 0           | 0          |
| primary of YING (hash 53995319846)      | weapon | 1        | 6   | 4     | 0           | 0          |
| R4-C                                    | weapon | 12       | 59  | 6     | 0           | 0          |
| Reaper MK2                              | weapon | 4        | 18  | 2     | 0           | 0          |
| REMINGTON M870 DESCRIPTION              | weapon | 1        | 4   | 4     | 0           | 0          |
| Rhino_D40                               | weapon | 4        | 14  | 9     | 0           | 0          |
| SCORPION EVO 3 A1                       | weapon | 8        | 44  | 9     | 0           | 0          |
| secondary of LESION (hash 53995319945)  | weapon | 5        | 25  | 16    | 0           | 0          |
| Serbu                                   | weapon | 13       | 23  | 25    | 0           | 0          |
| SMG-11                                  | weapon | 15       | 63  | 11    | 0           | 0          |
| SMG-12                                  | weapon | 7        | 31  | 13    | 0           | 0          |
| SPAS15                                  | weapon | 1        | 6   | 4     | 0           | 0          |
| SPEAR .308                              | weapon | 3        | 19  | 4     | 0           | 0          |
| SPHINX                                  | weapon | 1        | 6   | 6     | 0           | 0          |
| STEYR AUG                               | weapon | 2        | 10  | 6     | 0           | 0          |
| STEYR AUG A3                            | weapon | 1        | 8   | 2     | 0           | 0          |
| STF12ShortName                          | weapon | 13       | 28  | 29    | 0           | 0          |
| StormMX4Type                            | weapon | 3        | 18  | 4     | 0           | 0          |
| T-5 SMG                                 | weapon | 5        | 33  | 3     | 0           | 0          |
| TCSG12                                  | weapon | 4        | 28  | 0     | 0           | 0          |
| TYPE-89                                 | weapon | 4        | 22  | 5     | 0           | 0          |
| UDP9                                    | weapon | 1        | 8   | 2     | 0           | 0          |
| USPC40                                  | weapon | 2        | 12  | 5     | 0           | 0          |
| USPC40 Type                             | weapon | 7        | 31  | 17    | 0           | 0          |
| UZK50GI                                 | weapon | 4        | 22  | 4     | 0           | 0          |
| VECTOR .45 ACP                          | weapon | 1        | 8   | 2     | 0           | 0          |
| XK23                                    | weapon | 3        | 20  | 3     | 0           | 0          |
| EosHolo                                 | optic  | 116      | 145 | 0     | 2           | 0          |
| IRON SIGHT [PLACEHOLDER]                | optic  | 9        | 11  | 0     | 0           | 0          |
| RedDot                                  | optic  | 29       | 32  | 0     | 0           | 0          |
| Reflex                                  | optic  | 14       | 17  | 0     | 0           | 0          |
| SCOPE 2.5x A [PLACEHOLDER]              | optic  | 5        | 10  | 0     | 0           | 0          |
| SCOPE 2.5x B [PLACEHOLDER]              | optic  | 91       | 104 | 0     | 0           | 0          |

## Causes and fixes

### 1. Y11S4: Glaz's EosHolo has no reticle (format change)

The only failure on Y11S4, in both the default and the equipped-skin build of sight `379128554145` (Glaz's OTs-03
EosHolo): "sight without a reticle". Its reticle quad's material is now shader class 26 with empty texture slots;
the mask sits behind a new material component and is a multi-channel signed distance field
([attachments.md §9](../research/attachments.md#9-y11s4-reticles-shader-class-26-and-msdf-masks-unit-129)).

Fix: class 26 is a reticle class, `reticleMask` follows material → `610370C5` → texture spec → map when the albedo
slot is empty, and `msdfMask` turns the field into the alpha mask the renderer takes (median of RGB at 4×, 512²).
The decoded mask matches the Y11S3 one (ring, ticks, dot); quad, colour and cutoff are the same.

The hash comparison found a second sight with a class-26 quad, which the coverage check had passed: the Bearing 9's
EosHolo (`379793656710`, 42 corpus weapons) has two coincident reticle quads on Y11S4, the old class-25 one and a
class-26 one. Before the fix the class-26 quad stayed in the GLB as a 6 × 6 mm square textured with the sight's
body material, drawn over the reticle. Now it is a second reticle with the same colour, cutoff and shape (no square
in the GLB, 4 primitives instead of 5). Unit tests:
`reticleMask` on a fake forge with the real uids, `msdfMask` on a disc field.

### 2. A failed forge read became a permanent "record not found"

`resolveAttachment` reported a record it could not read (a decompression or file error, e.g. a missing or wrong
Oodle DLL, a locked or truncated forge, an index from another build) as `record not found`. The asset service
wrote that as the part's manifest and stamped it fresh, so the part stayed a stand-in for every later session,
even after the cause was gone: the renderer drew the operator export or the proxy and the rail optic with no
message. This fits the user's report (proxies everywhere, together with a failed animation library, which reads
the same forges) better than a format change: Y11S3 builds without a failure here.

Fix: when a part has an error and a forge read failed while resolving it, `buildAttachment` throws (with the read
error) and writes no manifest; the asset service then retries it after its cooldown like any failed job, and
unit 124's `assets:attachmentFailures` reports the read error from the job's log line. A record that is in
the index but unreadable says `record could not be read`; one of an unknown kind says
`record kind XXXXXXXX is not an attachment item` instead of building an empty model (a future re-hash of a class
id shows up here). `ATTACHMENT_BUILD_VERSION` 1 → 2, so error manifests cached by older versions are rebuilt.

### 3. Stand-ins that stayed for the session

Unit 124 (merged first) records every stand-in in the fallback registry with the step that failed: a weapon or
part without its model (`resolve`, `extract`, `glb`, `pending`, `part`), the procedural rail optic and the proxy
gun (`WeaponHolder`). This unit adds no second mechanism; it changes what happens after a failure:

| path                                                              | before                                                     | after                                                                         |
| ----------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `assets:ensureAttachments` throws, or a part gets no manifest     | missing for the whole session                              | fetched again once 20 s (`RETRY_MS`) after the round composed, and next round |
| the manifest fetch fails, or the GLB doesn't load                 | missing for the whole session                              | the same                                                                      |
| a manifest with a build error                                     | not counted on the loading screen                          | counted as missing (not retried: final for that build)                        |
| a skinned build with an error, or whose GLB didn't load           | drawn as is: the part left off, or the export gun          | the part's default-skin build is fetched and drawn                            |
| a forge read failed while building (cause 2)                      | cached `record not found` manifest, reported as `resolve`  | no manifest; unit 124 reports the job's log line (`extract`: the read error)  |
| an iron-sight or horizontal-grip placeholder (no model by design) | reported as `resolve: the game data names no model for it` | not reported (`nothingToDraw`), as the coverage check's `empty`               |

Code: `apps/desktop/src/renderer/src/features/optics/retry.ts` (`brokenAttachment`, `nothingToDraw`, `RETRY_MS`)
and `optics/index.ts` (`load`, `scheduleRetry`, `part`, `progress`, `reportFallbacks`). `OpticsStats.retrying`
counts the part keys waiting for their retry. A retry recomposes the round's weapons; the registry entries of parts
that still fail are counted again (same entry, ×2).

On the reference round (Outback `Match-2026-11-22_15-47-23-21624` R02, Y11S3), spec 55 composes every weapon: 73 real
attachments, 0 failed, 0 rail optics in the composed weapons, `retrying` 0. With unit 124 merged, a first run
logged 30 fallback entries:

- 15 were placeholders. They are gone with `nothingToDraw`: the rerun logs 15 entries, the 14 rail optics and the proxy.
- 14 were rail optics that the spec itself causes: its A/B screenshots turn `optics.enabled` off, so the operator
  export draws.
- 1 was a third-person proxy gun drawn before the operator model had loaded.

## Byte identity

Hashes of every `model.glb`, reticle PNG and manifest (without `builtAt`) of the coverage caches before and after
the change (`build.json` holds the version and is left out):

| build | keys   | identical | differ                                                        |
| ----- | ------ | --------- | ------------------------------------------------------------- |
| Y11S4 | 2,783  | 2,775     | 8: sights `379128554145` and `379793656710`, with their skins |
| Y11S3 | 10,331 | 10,331    | 0                                                             |

## Tests

- `packages/forge/src/attachment/coverage.test.ts`: GLB check, verdicts, coverage rows, the resolver's new errors,
  the build throwing with no manifest on a failed read, `reticleMask`, `msdfMask`.
- `packages/forge/src/attachment/coverage.real.test.ts` (`R6_REAL=1`): reference parts and operator weapons on
  Y11S3; the corpus and Y11S4 opt-in.
- `packages/rec-parser/src/cli/weaponParts.test.ts`: the corpus listing.
- `apps/desktop/src/renderer/src/features/optics/retry.test.ts`: which parts are broken; one retry per round of a
  part without a manifest; no retry of a build error; the default-skin build when the skinned one has an error.
