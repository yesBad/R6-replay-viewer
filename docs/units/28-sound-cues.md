# Unit 28 — Sound cues (`packages/shared/src/cues/**`)

## What I built

`buildSoundCues(round, soundMap, opts)` turns a `RoundData` and a `SoundMap` into a time-sorted, deterministic `SoundCue[]`. The signature is unchanged. `CueOptions` grew additively. Each pass emits a cue only when the SoundMap has a recipe for it, so missing categories never throw.

| File           | Contents                                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `options.ts`   | `CueOptions` (+ `localTeam`, `weaponName?(hash)`, `isAuto?(name)`, `isSilenced?(ref)`, `footsteps`, `ambience`, `tuning`), `CueTuning`, `DEFAULT_CUE_TUNING` |
| `context.ts`   | Per-build context, recipe lookup by category, priority, position sampling, cue order `compareCues`                                                           |
| `weapons.ts`   | Weapon resolution, shots, bursts / PLUG slices / tails, reloads                                                                                              |
| `footsteps.ts` | `detectFootPlants` (IK), distance-based fallback, stance and DBNO categories, landings                                                                       |
| `world.ts`     | Kills / headshots / DBNO / damage, gadgets / explosions, drones, defuser, round, ambience                                                                    |

### Shots

Timing is exact: a `count = 1` event's cue sits at the event `t`.

**Multi-round events** follow unit 02's real-data convention: `t` is the time of the **last** round. Earlier rounds go backwards from `t`, spaced by:

- the event's `interval` when it has one;
- otherwise the weapon cadence (`WeaponSound.cadence`, else the median PLUG shot-slice length, else 0.08 s auto / 0.15 s semi). This is compressed so the rounds never reach back past the shooter's previous round.

The mock only uses `count = 1`, so it does not conflict with this convention.

**Weapon resolution** tries these sources in order:

1. `weaponHash` (decimal or `0x` hex) via `weaponHashToKey`, or via `opts.weaponName(hash)` and then `weaponNameToKey`
2. `weaponName`
3. the `WeaponTrack` of `weaponEntity`
4. the player's `slot` (weapon tracks, then loadout)

**Recipe choice:**

1. silenced (`npc.silenced*`)
2. 1P (`player.*`) for `opts.perspectivePlayer`
3. 3P (`npc.*`)
4. `shot.generic`

Auto vs single comes from `opts.isAuto(name)` when it answers, else from whether the WeaponSound has an `auto` recipe. A weapon flagged as silenced that has no silenced recipe gets −9 dB.

**PLUG auto fire:**

- A burst is a run of rounds whose gaps are ≤ max(1.5 × cadence, cadence + 40 ms, 1.5 × the largest explicit `interval`).
- `slice` = k mod (number of `kind:'shot'` slices).
- Each burst gets one `burstEnd` cue (`slice: 0`, an index into the `kind:'tail'` slices), placed where the last shot slice ends.

Every shot carries `followPlayer` = shooter and a static muzzle `pos` (+1.5 m).

### Reloads

Up to three moments, each with its own cue:

- `start`: old magazine out (tactical only)
- `t`: new magazine in, or first shell
- `end`: last shell; intermediate shells are spread between `t` and `end` when `rounds` > 1

Parts play by role: out = `reload[0]`, in / shell = `reload[1]`, end of a magazine reload = last part (when there are ≥ 3 parts). Non-tactical magazine reloads with ≥ 2 parts get a synthesised mag-out 1.2 s before `t`, never earlier than the last shot + 0.2 s. A single generic part plays once per moment.

### Combat

- One `kill` cue per kill (`kill.confirm`, falling back to `player.death`).
- An extra `headshot` cue for headshot kills.
- Death events become kill cues only when no kill-feed entry covers them.
- `dbno` cues come from events, else from rising edges of the health `dbno` flag.
- `damage` cues come from events, else from health drops: `damage.player` for the perspective player, `damage.npc` for others, gain scaled by amount.

### Footsteps

**IK plants.** A hysteresis detector runs on the IK foot-target z (local frame):

- The foot is "lifted" once z rises more than 4 cm above the planted level.
- A plant is the first sample after the foot has dropped at least 4 cm and stopped descending. That sample is a local minimum, or the start of the floor plateau.
- The time is refined to the crossing between samples. The track end never counts as a plant, and plants of the same foot are at least 0.18 s apart.
- The step is positioned at the foot: root + body quaternion × foot local position.

**Distance fallback.** Where IK is missing (or has no plant within ±1 s), steps come from the travelled horizontal distance, at one step per stepLength(speed, stance) metres (≈ 1.05 m at 3 m/s standing, 0.5–0.9 m crouched, 0.55 m prone). This is robust to held or repeated samples; teleports over 3 m are ignored.

**Common rules:**

- Categories: prone (stance 2 or DBNO), crouch, run (≥ 3.6 m/s), walk.
- Gain varies with speed.
- No steps when dead or outside the presence spans, and at least 0.15 s between any two steps of one player.
- Falls of at least 1 m faster than 3.5 m/s produce `footstep.land`.

### Gadgets, explosions and drones

- **Gadget events:** throw → `gadget.throw` (follows the thrower); deploy / activate → `gadget.deploy`; destroy → `gadget.destroy`.
- **Explosions:** `explosion.frag`, `breach`, `c4` or `claymore` chosen from the gadget name, else `explosion.generic`. Bomb `detonate` → `explosion.c4`.
- **Projectile fallback:** projectile devices with no decoded event produce a throw cue at spawn and, for frags, a blast at despawn (de-duplicated by entity, or by time and distance).
- **Drones:** one `loopStart` / `loopStop` pair (`drone.engine`, `followEntity`, `loopKey` = `drone:<id>:<n>`) per movement segment. A segment holds 0.6 s after the last move, is clamped to spawn / despawn, and the loop spins down 0.25 s after the last move. `drone.jump` and `drone.land` come from vertical velocity, ignoring the first second (the deployment throw). With `soundRtpc` on (unit 131) and a velocity-driven `drone.engine`, the loop spans whole driving stretches instead (`droneMotorHang` 3 s, `droneMotorTail` 1.5 s, `droneMotorGrace` 1 s) and the engine shapes it with the drone's speed ([unit 131](131-looped-sounds.md)).

### Defuser

- Cues for plant start / planted and disable start / disabled.
- Start cues carry a `loopKey`. A cancel, or a new start, emits a `loopStop` with that key.
- After the plant, `defuser.beep` plays every 1 s, then every 0.5 s in the last 10 s and every 0.25 s in the last 5 s of the 45 s timer. Beeps stop at the first of: disabled, detonate, round end, end phase, timer expiry.

### Round

- `round.countdownBeep` for the last 5 s of prep, aligned to the clock track when it is within 1.5 s of `actionStart − k`.
- `round.start` at the action start, `round.end` at the `roundEnd` event.
- `round.win` / `round.loss` 0.5 s later, for `opts.localTeam`, else the perspective player's team, else the recording player's team.
- Optional `ambience.map` loop (`opts.ambience: true`).

### Ordering

Cues are sorted by (t, kind rank, playerIndex) with a stable sort. Every cue carries a `priority`: the recipe priority, +10 for the perspective player's own cues, +5 for their kills, clamped to 0–100. `gainDb` is set where it applies.

## Key numbers

**Mock round** (`createMockRound(1)` + `createMockSoundMap()`), asserted exactly in `cues.test.ts`:

| Cue                | Count                                                                                         | Notes                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| shot               | 49                                                                                            | = Σ count                                                                        |
| burstEnd           | 8                                                                                             | = bursts, each one cadence (0.08 s) after its last shot; slices 0..n−1 per burst |
| kill / headshot    | 6 / 3                                                                                         |                                                                                  |
| dbno / damage      | 1 / 2                                                                                         |                                                                                  |
| reload             | 3                                                                                             |                                                                                  |
| explosion / gadget | 1 / 1                                                                                         | frag at [12, 2, 3.5]                                                             |
| drone loops        | 2                                                                                             | spawn → despawn                                                                  |
| defuser            | 1 plant start, 1 planted, 2 disable starts, 1 cancel loopStop @187, 1 disabled @202, 64 beeps | beeps 158 → 201.75                                                               |
| round              | beeps 40–44, start 45, end 203, loss 203.5                                                    |                                                                                  |

- **Player 0's walk** (t 45–55, 3 m/s): 28 IK plants, alternating feet ±0.12 m beside the path, z = 0.10. The test accepts 26–31; the expected value is 30 m / 1.035 m ≈ 29. The distance fallback also gives 28.
- **Performance:** about 5.5 ms for the mock round (467 cues, 10 players × ~6,000 samples). A synthetic round with 650 rounds fired builds in under 30 ms (asserted, best of 5).
- **Real data:** 0.9–2.9 ms per corpus round.
- **Synthetic multi-round spread** (asserted):
  - `count 4` with no interval → 49.76 / 49.84 / 49.92 / 50.00
  - `interval 0.07` → 59.86 / 59.93 / 60
  - `count 3` 0.1 s after the previous round → compressed to 70.033 / 70.067 / 70.1
  - Slices continue across events within a burst; a 15-round burst cycles 0..11, 0..2; one tail per burst.
- **Determinism** (asserted): identical and structured-cloned inputs give deep-equal output, and simultaneous cues follow the kind-rank and player order.

## E2E evidence

App e2e is skipped for this unit, as the brief says. The real-data run, `R6_REAL=1 vitest run packages/shared/src/cues/real.test.ts`:

- parses all 8 rounds of the Villa corpus match `Match-2026-11-26_21-21-48-3440` with `parseRound`;
- builds cues with `perspectivePlayer` = recording player;
- asserts that nothing throws, that cues are sorted, and that each round builds in under 30 ms;
- writes **`%TEMP%\r6-e2e\28\cues.json`**: per round, events by kind, cues by kind, build time, shot gap p10/p50/p90, and a 10 s histogram per cue kind.

The decoders in this worktree are scaffolds. There are no events, and only the defender pawns have position tracks, with no view or IK. So the real-data cues are 506–1,088 position-derived footsteps per round plus `round.end`.

| Round | Footsteps | Build   |
| ----- | --------- | ------- |
| R01   | 907       | 2.45 ms |
| R02   | 1,088     | 2.87 ms |
| R03   | 1,063     | 1.89 ms |
| R04   | 669       | 1.40 ms |
| R05   | 782       | 1.36 ms |
| R06   | 666       | 1.24 ms |
| R07   | 506       | 0.92 ms |
| R08   | 752       | 1.32 ms |

R01 histogram, cues per 10 s: `0 0 0 0 49 105 54 63 73 73 39 51 74 62 56 56 56 45 27 19 6`.

Footstep plausibility on R01: moving speeds were p50 2.1–2.6 m/s and p90 ~4–4.6 m/s per player. Step gaps were p10 0.28 s, p50 0.31–0.41 s and min 0.17 s, about 2.5–3.3 steps/s, which is a realistic cadence.

The research's shot-count target (R04 of `Match-2026-11-25_20-06-26-22976` = 628 shots, ±5 ms) needs unit 02's decoder, so it is for the post-merge run. For `count = 1` events the cue time equals the event time by construction.

## Contract changes

None. `CueOptions`, which lives in my owned `cues/` folder, grew optional fields only. The optional unit 02 fields (`interval`, `slot`, `weaponHash`, `reserve` on shots; `start`, `end`, `tactical`, `rounds`, `slot`, `weaponHash` on reloads) are read through local intersection types (`ShotEventX`, `ReloadEventX` in `weapons.ts`), with no module augmentation, so there is nothing to conflict with unit 02's augmentation.

## Integration needs

**Unit 29 (audio engine).** The scaffold engine treats every cue as a one-shot, so it needs these changes:

- `loopStart` / `loopStop`: pair voices by `loopKey`, move them with `followEntity` (drones) or `followPlayer`, and restart loops at an offset after a seek. Defuser start cues (kind `defuser`) also carry a `loopKey`, so a `loopStop` with that key should stop them. The scaffold currently starts a new voice on `loopStop`.
- Shot cues: `slice` indexes `plug.slices.filter(s => s.kind === 'shot')` and is already cycled.
- `burstEnd` cues: play the tail at `plug.slices.filter(s => s.kind === 'tail')[cue.slice ?? 0]`. The scaffold plays shot slice 0 instead.
- Pass `perspectivePlayer` (the first-person or followed player) and rebuild cues when it changes; a rebuild takes about 2–6 ms. 1P recipes are non-spatial.
- Apply `cue.gainDb` and `cue.priority`. Use `cue.pos` as the static position when no follow target applies.
- Opt into `ambience: true` if map ambience is wanted.

**Unit 06 (game data).** Wire the resolvers: `weaponName: (h) => weaponByHash(h)?.name` and `isAuto: (n) => weaponType(n).auto`.

**Unit 17 (sound map).**

- `WeaponSound.reload` should be in chronological order: out, in, …, bolt / last.
- Set `cadence` when it is known.
- Set the `npc.silencedAuto` / `npc.silencedSingle` recipes.
- Fill the `footstep.*`, `drone.*`, `defuser.*` and `round.*` categories.
- `kill.confirm` and `player.death` may share an event; only one cue is emitted per kill.

**Unit 02 (weapons).** Uses the conventions as briefed. Gadget-magazine `WeaponTrack`s (slot 4/5) need no special handling because they produce no shot events.

**Units 03 / 04 / 05 (decoders).**

- From the view track: `view.speed` and `view.stance`. From the IK track: `ik.lFoot` / `ik.rFoot` (local frame, planted z ≈ 0.10).
- `presence` spans.
- DBNO / damage as events or health tracks.
- Explosion / gadget events, falling back to projectile devices.
- Positions-only tracks already work.

**Coordinator.** `createMockRound` uses `count = 1` only, so no mock change is needed for the spread convention. If the mock gains multi-round shots, use `t` = last round.

## Dependencies needed

None.

## Known gaps

- **Unverified timings:** the defuser beep cadence (1 → 0.5 → 0.25 s) and the 5 prep countdown beeps are approximations, not measured from the game. Both are tunable (`CueTuning`).
- **Approximate step model:** footstep step lengths and the 3.6 m/s run threshold are approximate. There are no surface types (the Global_Foley surface switch is the sound map's choice) and no player jump sounds apart from landings after falls of 1 m or more.
- **Silencers:** suppressors are not in the replay. `isSilenced` defaults to never.
- **Missing sounds:** there are no cues for bullet impacts, weapon switch, revive, operator swap or footsteps on ladders / rappel.
- **Reload part roles** assume that unit 17 lists the reload parts in chronological order.
