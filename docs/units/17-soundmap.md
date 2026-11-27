# Unit 17 — soundmap

The SoundMap builder (installed Wwise banks → `SoundMap` of `SoundRecipe`s for every `SoundCategory`), its CLI, and the Sound Lab screen. Branch `worktree-agent-aadba6f872f5a8813`.

## What was built

**`packages/forge/src/sound/soundmap/`**

| File               | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`         | `buildSoundMap(ctx, media, opts?)`. The real install goes through `createForgeProvider`, then `buildSoundMapFrom`, then progress/log. It warns when the media index lists no banks. `opts` (`names`, `tagsFile`) is a new optional third argument; the existing signature is unchanged.                                                                                                                                                                                                                                                                                                                                     |
| `build.ts`         | Provider-agnostic core. Load order: **rule banks** (weapon, rule, ambience, gadget/global by name) → the **rest** (only if named or tagged events are still missing) → **VO/CS banks** (only for tags that are still missing). It then runs weapon classification, named rules, structural rules, tags (put first) and fallbacks (BFS over a category graph that never borrows PLUG bursts). Each bank is loaded at most once. It also produces `stats`.                                                                                                                                                                    |
| `classify.ts`      | Weapon bank classifier. **Autos**: gunfire plugin `0x03200802` voices; NPC/Player comes from the plugin name, falling back to the PLUG channel count (1 = 3P, 3 = 1P); `_Sil` marks suppressed. **3P single**: RanSeq of mono PCM. **1P**: 3-channel PCM. **Reloads**: families of adjacent event ids, ordered by the low-nibble XOR of the name suffix. Lone mono PCM clips cover launchers.                                                                                                                                                                                                                               |
| `weapons.ts`       | `parseWeaponBankName` (`BNK_S_W_<Class>_<Weapon>[_USSS\|_JGK]`) and `classifyBankNames`. Curated `WEAPON_TABLE` of 124 rows, mapping bank → display names with confidence and `skinOf`. Also the name index and `lookupWeaponKey`.                                                                                                                                                                                                                                                                                                                                                                                          |
| `weaponUids.ts`    | **New:** `WEAPON_UID_HINTS`, 93 replay weapon uids (decimal item-definition uids, from unit 02) → display name. Fills `weaponHashToKey` wherever `@r6/game-data` `WEAPONS` has no entry.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `rules.ts`         | `ALL_CATEGORIES` (39), per-category bus/priority/spatial/attenuation/adjust defaults, attenuation curves, named-event rules, rule banks, 39 ambience banks with map-key aliases, and the fallback graph.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `forgeProvider.ts` | Real `SoundMapProvider` built on the unit 14/15/16 signatures (`MediaIndex`, `readMediaBytes`, `plugToPlayable`, `parseBank`/`resolveEvent`/`loadNames`). It codes against unit 16's merged API through local types (`ResolveOpts`, `ModelVoice`): resolution is scoped with `{ bankId }`, alternatives come from `eventVariants` when present, streamed media are found by `cacheId`, media-less PLUG voices are dropped, and `pluginName` and the attenuation distance are used. Also includes gunfire-name scan, LPF→Hz, bank blob extraction, an id→type map, and tag-file discovery (`soundTagFiles`/`readSoundTags`). |
| `provider.ts`      | The provider interface plus `createStaticProvider`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `synthetic.ts`     | Synthetic install used by the tests and `cli soundmap --synthetic`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `variants.ts`      | Uses the model's alternatives (`SoundEventInfo.variants`) when it gives them. Otherwise it expands container paths: random/sequence become alternatives, switch takes the default child, layer zips. The recipe attenuation curve is stretched to the game's own max distance when the model provides one.                                                                                                                                                                                                                                                                                                                  |
| `fnv.ts`           | Wwise FNV-1 and the wwnames list parser.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `cli.ts`           | `cli soundmap [--synthetic] [--list] [--names <file>] [--cache <dir>]` → `%TEMP%\r6-e2e\17\soundmap*.json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Recipe ids follow these patterns:

- `weapon.<key>.npc.single|npc.auto|npc.silenced.*|player.*|reload.<n>`
- `<category>.<event-slug>`
- `ambience.map.<map>[_night]`
- `<category>.fallback`
- `tag.<category>.e<id>|m<id>`

Every recipe carries `source.rule` + `source.confidence` provenance. Auto fire is a PLUG recipe with `plug.slices` and `WeaponSound.cadence`. A PLUG without a slice table is kept but not wired to the weapon, and its rule reads "(no slices)".

**`apps/desktop/src/renderer/src/features/soundlab/`** (`SoundLabScreen`, `markReady('soundlab')`)

- **Tabs:**
  - **Recipes:** family/category nav, search over id, label, bank, event, rule and media id; virtualised list; detail panel showing provenance, variants/layers, PLUG slice strip with rpm, attenuation plot and tag form.
  - **Weapons:** roles per weapon (3P/1P/suppressed/reload), cadence, bank, and a re-map form that writes a `bank:<id>` tag.
  - **Catalog:** reads `sound:catalog`; falls back to a catalog derived from the map when main returns nothing (mock mode).
- **Preview** (`preview.ts`): WebAudio from `r6snd://media/<id>.(ogg|wav)`, applying gain, pitch, delay, LPF and loops (cut at 4 s). PLUG shot, burst and tail play via `start(when, offset, dur)` with 4 ms fades. `r6snd://` responses follow unit 14's contract: **503 → retry with backoff** (0.25/0.5/1/2 s); **404 → "unavailable"** (counted separately, not an error).
- **Tags:** `sound:saveTags` with keys `event:<id>`, `media:<id>` and `bank:<id>`. Forms are keyed per item. Derived categories are shown but not pre-filled, so saving a note never pins an item.
- **Test hook** `__r6test.call('soundlab')` returns `{played, decoded, errors, unavailable, active, recipes, weapons, covered}`.

## Findings and numbers (real install, read-only)

These numbers come from `R6_REAL=1 vitest run packages/forge/src/sound/soundmap/real.test.ts`. The run uses its own minimal forge/HIRC walk, because the unit 14/16 stubs are still in place on this branch. Output: `%TEMP%\r6-e2e\17\real-probe.json`.

|                           |                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Banks / media             | 654 banks, 55,501 media; 515 PLUG, 282 with slice tables                                                                                                                                                                                                                                                                                            |
| Weapon banks by name      | 124 (Assault 26, Pistol 22, SMG 22, Shotgun 17, Special 15, LMG 7, Marksmen 7, Other 4, PistolAuto 3, Bullets 1; 3 skin banks). The curated table and the wwnames list agree, and all 124 are present.                                                                                                                                              |
| Weapon banks by structure | **119/123 classified**: 3P single 64 · 3P auto 57 · suppressed 83 · 1P 112 · reload 105. The 4 unclassified are all skin banks with no fire events (SigMPX_USSS, DesertEagle_JGK, FNMinimi, Mac38_USSS); they inherit the base weapon.                                                                                                              |
| Categories                | **39/39 covered**, 1257 recipes. 48 named events found. `round.end` comes from `Play_S_Menu_MP_PickBan_MatchPoint`; `kill.headshot` and `player.dbno` use fallbacks.                                                                                                                                                                                |
| PLUG cadence              | Matches the game: M4 750 rpm, SMG-11 1268, C75 1002, MK17 601, SC3000K 800, AR33 743, T-5 900, ALDA 893, LMG-E 715.                                                                                                                                                                                                                                 |
| Replay uid hints          | 93 of unit 02's 122 uids named. 51 automatic uids were checked against the matched bank's PLUG cadence: 50 agree within 11 % (median ≈ 2 %). FMG-9 is off by 13 % but kept, since it is the only 30-round primary that operator carries. The 29 left out are 17 gadget-slot uids plus 12 weapons with no confident match (likely new Siege X guns). |

CLI against the real install, run as `bun run --cwd packages/forge cli soundmap --list [--names <wwnames>]`:

- It prints the by-name counts above. With `--names` they come from the wwnames list, again 124 banks with the same class split.
- With unit 14's stub index, the structure stats print 0 and the build logs "media index lists no banks".

Synthetic run (`cli soundmap --synthetic`): 39/39 categories, 67 recipes, 5 weapons.

## E2E evidence

- **Spec:** `apps/desktop/e2e/17-soundmap.spec.ts`, run with `bun run --cwd apps/desktop e2e 17-soundmap.spec.ts` → passed.
- **What it does:**
  1. loads the mock Sound Lab (39/39 categories, more than 30 rows)
  2. clicks a preview and asserts decoded > 0 and played > 0
  3. plays a PLUG burst (9 voices: 8 shots + tail)
  4. checks errors = 0
  5. decodes `r6snd://media/900001.wav` and `900100.wav` with `decodeAudioInRenderer` (duration > 0, rms > 0, no NaN)
  6. checks there are no console errors
- **Screenshots** (`apps/desktop/e2e/artifacts/17-soundmap/`):
  - `soundlab.png` — PLUG recipe: slice strip, provenance, variants, attenuation
  - `weapons.png`
  - `catalog.png`
- **Unit tests:** 66 passed; the real probe is opt-in. Files: `weapons`, `classify`, `build`, `forgeProvider`, `soundlab`, `preview`.

## Contract changes (additive only)

All in `packages/shared/src/contracts/sound.ts`:

- **`SoundRecipe`:**
  - `source.rule?: string`
  - `source.confidence?: 'high'|'medium'|'low'`
  - `category?: SoundCategory`
  - `label?: string`
- **`WeaponSound`:**
  - `player.silencedSingle?` / `player.silencedAuto?`
  - `name?`, `weaponClass?`, `confidence?`
- **`SoundMap`:**
  - `ambienceByMap?: Record<string, string>` (map key, e.g. `clubhouse` / `clubhouse_night` → recipe id)
  - `stats?: SoundMapStats`
- **New** `SoundMapStats` interface.

Forge-internal exports added (not contracts):

- `buildSoundMap` takes an optional third argument, `opts`.
- New exports: `WEAPON_UID_HINTS`, `soundTagFiles`, `readSoundTags`, `USER_SOUND_TAGS_FILE`.

## Integration needs

- **Unit 14 (media, `r6snd://`):**
  - **Sound tags:** the builder reads, in this order (later wins):
    1. `<cacheDir>/sound/tags.json`
    2. `<userData>/sound-tags.json` (found when cacheDir is the default `<userData>/assets`)
    3. the `R6_SOUND_TAGS` env var
    4. `buildSoundMap(ctx, media, { tagsFile })`

    For a custom cache dir, the sound job should pass `tagsFile` or set `R6_SOUND_TAGS`. Both a plain record and a `{ tags }` wrapper are accepted, and `null` clears a tag.
  - **Bank names:** the `MediaIndex` bank entries should carry names wherever they are known. Otherwise names fall back to FNV-1 of the curated names plus wwnames.
- **Unit 16 (wwise, merged on main):** `forgeProvider.ts` already calls the merged API through local types (`ResolveOpts`, `ModelVoice`, `WwiseModel` cast over `import * as wwise`). After the merge:
  - **Delete local types:** replace them with unit 16's exported types and the module-augmented `WwiseVoice`.
  - **Confirm `eventVariants`' return shape:** `asVariantList` accepts `voice[][]`, `{ variants, pick? }`, and variant objects with `voices`/`layers`. Each variant is played together.
  - **`resolveEvent`:** gets `{ bankId }` for every event. It should return all leaf voices (for structure), including the gunfire-plugin voice (`source: 'plugin'`, `pluginName`).
  - **Media and attenuation fields used:** `cacheId` (streamed/prefetch media), `mediaId` 0 = no PLUG media, and `attenuation` (read as a number, `{maxDistance|maxRadius}` or a curve's last x).
  - **Fields not carried yet:**
    - `weight`, `gainRandDb`, `pitchRandCents`, `hpf`, `loopCount`: `SoundLayer` has no fields for them. Adding them is a contract follow-up for units 16 and 28.
    - `switches`: the model's default switch path applies.
  - **Names:** the sound job can call `ensureWwnames(cacheDir)` before `buildSoundMap`. The provider reads `<cacheDir>/sound/wwnames.txt` with `loadNames`. `loadCachedNames(cacheDir, banks)` could replace that read.
  - **Banks:** `WwiseBank.objects` should be a `Map` of id → `{type}`. `parseBank` should accept the extracted blob, which it does.
- **Unit 15 (codecs):** `plugToPlayable(bytes, id).info.slices` (shot/tail) and `rate`.
- **Unit 06 (game-data):** `WEAPONS` hash → name, with hashes as decimal item uids. These win over `WEAPON_UID_HINTS`. Names resolve through the curated table (case- and punctuation-insensitive).
- **Unit 28 (playback):**
  - weapon fire: `weaponHashToKey[uid]` → `weapons[key]`. Use `npc.single`/`npc.auto` (PLUG: schedule `plug.slices` at `cadence`) or `npc.silenced*`; `player.*` for the first-person camera; `reload[]` in order.
  - `ambienceByMap[mapKey]` (use the `_night` key for night maps)
  - `categories[cat][0]` for everything else
  - recipe `bus`/`priority`/`attenuation`
- **Renderer mock bridge:** has no `sound:saveTags` handler. The Sound Lab handles the failure and shows the error, but a mock handler would make the tag flow fully testable in mock mode.

## Dependencies needed

None. No new packages, and `bun.lock` is untouched.

## Known gaps

- With the unit 14 and 16 stubs on this branch, the real `buildSoundMap` produces an empty map. Real numbers come from the probe's own walk until those units merge.
- `kill.headshot` and `player.dbno` have no named event in the install, so they use low-confidence fallbacks. They can be tagged in the Sound Lab.
- No PDW9 bank is named (possibly `SMG_Angstandt`; its cadence of 893 rpm against PDW9's 800 is unconfirmed), so PDW9 uses `shot.generic`. Seventeen gadget-slot uids and 12 newer weapons are unmapped.
- `WEAPON_UID_HINTS` is inferred from loadouts plus rate. It should be superseded by `WEAPONS` hashes once unit 06 has them.
- Which suppressor a player uses is not known from the replay, so playback picks plain or suppressed variants itself.
- Per-voice random gain/pitch, trigger `weight` and HPF from the Wwise model are dropped: there are no `SoundLayer` fields for them yet (see Unit 16 under Integration needs).
- `plugCadence` exists in both `preview.ts` (renderer) and `build.ts` (forge), because the renderer cannot import forge.
- `bun run lint` fails only on `docs/units/BRIEF.md` formatting. The file is unchanged from the base commit; the error is pre-existing.
