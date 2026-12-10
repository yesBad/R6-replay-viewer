# Unit 126: first-person kick and aimed hold

Branch `fix/126-fp-recoil`. User report: the scope's recoil is "absurd" and the scope "viewbobbing" is unrealistic
compared to the game. Goal: the first-person weapon kicks and holds like Rainbow Six Siege X, the sight on the
crosshair when aiming, a modest kick from the hip.

| Switch     | Default | What                                                                                                                                                                                                                                                       |
| ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fpRecoil` | on      | Procedural viewmodel: per-class kick shaped like the game's FP fire clips, almost no pitch aimed; bob, sway and lean cant cut to 4% aimed. Clip viewmodel: each round's fire clip cross-faded in; nav sway and idle faded out aimed; reload yields to ADS. |

`engine.experiment({ fpRecoil: false })` restores units 26 / 54 / 56 as merged; `{ reset: true }` turns it on again.
The switch changes the image on purpose, so spec 86's repeat-run rule does not apply: the numbers below are the
before (off) and after (on) of the same frames.

## What was wrong

The viewmodel has two paths (`characters/index.ts`): the game's FP clips when the hero's `fpanim` file has the held
weapon's set (unit 54), else the procedural viewmodel of unit 26 (no FP library, a hero or weapon without clips,
the clips still loading, older builds).

- **Procedural path.** `recoilAt` sums a 25 ms kick per shot and saturates it with `tanh`, and `holdWeapon` turns
  it into `qx(0.12 · recoil)` of pitch (6.9° at full recoil) and 3.5 cm of drop, aimed or not. Through a burst the
  envelope never recovers (0.41–0.81 at 13.7 rounds/s), so the aimed sight sat 2.8–5.6° above the crosshair and
  jumped by up to 110 px per frame (1x) and 270 px (2.5x). On top of that the replay's view quaternion already is
  the player's aim after the weapon's recoil and the pull-down (Chalet R04, player 3: the view pitch steps ±0.4°
  per 35 ms sample through the burst), so the procedural pitch doubled a motion the camera already makes. The bob
  was cut by only 80% aimed, and the sway (−0.025 × view yaw rate, up to 5.7°) and the lean cant were not cut at
  all: the recoil in the view track and any turn swung the sight off the crosshair.
- **Clip path.** Aimed fire was already right: the game's aimed fire clips move the weapon straight back, so the
  sight stayed on the crosshair (≤ 0.06°). Three things were off: a burst restarted the kick from the base pose at
  every round (a 15 mm aimed, 23 mm hip jump in one frame), the `Normal_Nav` sway stayed at 30% and the idle at
  100% aimed, and a reload clip played over the aimed pose while the replay still zoomed: Chalet R04 player 7's F2
  tactical clip starts 0.7 s before the zoom leaves 0.42, and the sight swung 16° (581 px) off the crosshair.

## What the game does

Ground truth: the FP clips (`docs/research/animation.md`, "First-person clips (unit 54)"), measured relative to the
camera bone (`b_A9CEFD4A`; the weapon socket `b_DF9A0D3A` is its child) over the extracted Chalet heroes:

| Clip                                               | Weapon socket at the peak                                               |
| -------------------------------------------------- | ----------------------------------------------------------------------- |
| generic aimed fire `0xBBE535EC` (`fireAds`)        | 18 mm back at 0.10 s; no pitch, no roll                                 |
| weapon sets' aimed fire (5 clips)                  | 24–43 mm back; pitch 0–1.1°, roll ≤ 2.1°                                |
| generic hip fire `0x5B9464CE` (`fireHip`)          | 2.3° pitch at 0.06–0.08 s, 27 mm back, 5 mm down, 1.4° roll             |
| weapon sets' hip fire, rifles                      | 2.3–5.8° pitch, 27–65 mm back                                           |
| weapon sets' hip fire, pump / revolver secondaries | 30–40° pitch at 0.16–0.2 s (the cycling motion)                         |
| `Normal_Nav` `0x2D32C5F66B`                        | at weight 1: 1.8°, 23 mm sideways; idle `0x2D42721893`: 0.5° roll, 4 mm |

The fire machine `0x3465067C44` alternates two states per round, `ShootA` and `ShootB`, each playing the same
clip with a `NullState` between them: a re-triggered shot blends in from the running one rather than snapping to
the base. Its groups: `Shoot_From_Hip` (`0x5B9464CE`) and `Shoot_ADS` with `Normal` (`0xBBE535EC`), `OneHanded`
(`0x62167FDA95`, `0x1F43EE15`), `Pistol_Scoped` (`0x1B9FA1113A`) and `Shotgun_Scoped` (`0x37700EA8DB`). Of the
1,011 weapon sets, 69 substitute the hip placeholder and 48 the aimed one; none substitutes the other three.

None of the fire clips animates the camera bone: the camera's kick is the recorded view itself. So aimed, the
weapon only comes back toward the eye with the sight on the crosshair, and from the hip it flips a few degrees.
The clips are already played on the clip path: `buildFpSection` keeps the generic `fireHip`, `fireAds`, `nav` and
`idle` and every set's own `fireHip` / `fireAds`. It skips the `OneHanded`, `Pistol_Scoped` and `Shotgun_Scoped`
generic aimed kicks (a weapon of those kinds without its own aimed kick falls back to `Normal`), and the nav
machine's `ADS` / `ADSNAV` states, which name no clip of their own. The procedural path now follows the clips'
shape.

## What changed (`characters/fpRecoil.ts`)

- **Kick by class** (`KICK_TUNING`, `fpKickAt`): one shot's envelope `x·e^(1−x)` (x = age / rise) peaks at the
  rise time and recovers in a few rise times; a burst's kicks are summed and soft-capped at 1.35× one shot
  (`kickEnvelope`), so each round still reads as a kick but the weapon does not climb. Rifle: hip 2.3° / 27 mm back
  / 5 mm down / 1.4° roll over 50 ms; aimed 0.15° / 18 mm / 0.5° roll over 35 ms. SMG lighter, LMG heavier back,
  marksman 4° hip, pistol 4.3° hip, shotgun 5.7° hip; aimed pitch ≤ 0.45° for every class (a judgement within the
  clips' ranges). The class comes from the weapon catalogue (`weaponType` by name, `weaponByHash`), else the slot.
- **Procedural viewmodel** (`solveViewmodel(…, kick)`): the kick replaces the recoil envelope's pitch and drop;
  aimed, the bob, sway and lean cant keep `ADS_MOTION_KEEP` = 4% (hip unchanged).
- **Clip viewmodel** (`solveFp`): a round's fire clip cross-fades in over `FIRE_XFADE` = 0.06 s from the clip of
  the round before (`fireLayers`; a lone shot is unit 54's kick exactly), the `Normal_Nav` sway keeps 4% and the
  idle 25% aimed, and the reload clip yields to the aimed pose by the ADS ramp like the draw (the game does not
  reload aimed).
- Third person is unchanged (it keeps `recoilAt`).

## Measurements

Spec `e2e/126-fp-recoil.spec.ts`, Chalet `Match-2026-11-25_20-06-26-22976` R04, 1600×900, every 1/30 s seeked
(seek-exact poses), `characters.vmSight`: the sight axis against the camera axis and the collimated reticle
against the crosshair. Bursts: 1x ADS (player 3, 22 rounds at 0.073 s, 25.85–27.45 s), 2.5x ADS (player 7, F2,
24 rounds, 165.0–165.68 s before its reload), hip (player 8, R4-C, 20 rounds, 173.25–174.15 s before its reload).

| Burst / path                                 | fpRecoil off: axis max, reticle max / mean, frame step | on                                  |
| -------------------------------------------- | ------------------------------------------------------ | ----------------------------------- |
| 1x ADS, procedural                           | 7.46°, 116 / 83 px, 110 px                             | 0.33°, 5.0 / 3.2 px, 2.9 px         |
| 2.5x ADS, procedural                         | 7.78°, 275 / 184 px, 269 px                            | 0.25°, 8.7 / 6.9 px, 8.5 px         |
| 1x ADS, clips                                | 0.06°, 0.9 / 0.0 px; nav layer 0.32                    | 0.06°, 0.9 / 0.0 px; nav layer 0.06 |
| 2.5x ADS, clips                              | 0.00°, 0.1 px; nav 0.22                                | 0.00°, 0.0 px; nav 0.03             |
| 2.5x ADS into the reload (to 166.5 s), clips | 16.1°, 581 / 188 px, 140 px                            | 0.23°, 7.3 / 0.2 px, 6.2 px         |
| hip, procedural: kick (pitch range), step    | 6.29°, 80 px                                           | 2.34°, 26 px                        |
| hip, clips: kick (pitch range), step         | 3.04°, 26 px                                           | 3.04°, 21 px                        |

Two runs gave the same numbers to the last digit (the poses are seek-exact). The 2.5x and hip rows are measured up
to the reload; the spec's own windows run into it (165.0–166.5 s and 173.25–174.65 s), so its `summary.json` shows
the reload in the 2.5x clip row (the line above) and in the hip clip row (29.8°: the reload clip from the hip, the
same with the switch off and on).

The spec fails (on) when an aimed frame's sight axis is more than 0.75° off or its reticle more than 24 px, on either
path, or when the procedural hip kick spans more than 4°.

## Tests

- `fpRecoil.test.ts`: the envelope (peak at the rise, recovery), the soft cap, a burst within the cap and dipping
  between rounds (unit 26's envelope 0.41–0.81), classes by catalogue name and slot, aimed pitch ≪ hip pitch for
  every class, the procedural viewmodel's aimed sight within 0.25° through a 22-round burst (unit 26: > 4.5°), a
  2.3° hip kick gone after 0.45 s, the aimed bob / sway / cant cut (and the hip motion unchanged), the clip fire
  layers' cross-fade and weights.
- `fpanim.test.ts`: the second round no longer snaps the weapon to the base pose; a reload yields to the aimed pose.
- Mock e2e: specs 26, 39 and 71 (the viewmodel paths).

## Not done

- The `OneHanded`, `Pistol_Scoped` and `Shotgun_Scoped` aimed kicks as generic fallbacks by weapon kind (a forge
  library change with a version bump).

- The replay has no record of the fire mode or the weapon's recoil pattern; the camera kick is the recorded view, so
  nothing is added to the camera.
- The `ShootA` → `ShootB` transition time is not decoded (the weapon set records carry 0.2, probably the set's own
  fade); 0.06 s is a judgement that removes the one-frame jump and keeps the kick.
