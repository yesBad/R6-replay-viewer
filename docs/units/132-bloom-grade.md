# Unit 132: bloom, white balance and the sun's specular

Branch `fix/132-bloom-grade`. Feedback: the lighting looks too strong, "bloom at maximum", colours slightly warm,
and "the sun is too shiny". This unit measures each against the game's own shaders and the four registered
in-game hub frames of unit 131 (research/lighting.md § Level), and changes three things behind look switches.

| Switch (`engine.experiment({ look })`) | Default | What                                                                                                                                                                                               |
| -------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gameBloom`                            | on      | The game's bloom form: a bright pass without threshold, x · saturate(x / 16)², and a composite that adds 0.25 × only what the blur brings beyond the pixel's own share (`post/grade.ts`).          |
| `whiteBalance`                         | on      | A Bradford white balance from a 5400 K Planckian white to D65 on the exposed HDR colour, after the bloom and before the display curve (`engine.tune({ wbKelvin })`).                               |
| `gameSpecular`                         | on      | Sun and lamp specular as the game's world resolve draws it: normalised Blinn-Phong (n + 2) / 8π · N·H^n · F0, n = 2 / α⁴ − 2, no Fresnel or visibility term (`lightingShader.ts` `GAME_SPECULAR`). |

`engine.tune({ bloomGain })` scales the game-form bloom's intensity (1 = 0.25), `engine.tune({ wbKelvin })` sets
the white balance's source temperature (6504 = none). All three change the image on purpose. The low preset has
no post chain, so neither bloom nor white balance (its specular switch still applies). There is no user setting
for bloom or exposure: the quality presets switch the bloom on or off with the post chain, and the settings'
brightness is the display's.

## Measuring

- **Spec 67** (the four registered in-engine hub frames: Clubhouse garage, Kanal control room, Fortress hammam,
  Calypso courtyard; game frames in `%TEMP%\r6-e2e\level\frames`, never committed) with `R6_67_EXP`, one shot
  per variant. Colour statistics with a scratch script over the PNGs: mean display-linear luminance, the
  grey-world CCT (McCamy, of the mean display-linear colour), its gap to the game's frame in mired (10⁶ / K),
  chroma (mean (max − min) / 255 of the 8-bit channels), the share of near-neutral pixels (display saturation
  < 0.2), and a halo metric: the mean luminance in the 1–4 px ring around the brightest 0.5 % of pixels (at 640
  px width) over the source's mean.
- **Spec 86** (`R6_86_EXP`, real Chalet R04, Clubhouse and Outback rounds, two interior and one exterior view
  each): mean luminance, CCT, chroma and clipped share per shot, which the spec now writes to `stats.json`.

## Findings

### Bloom

The game's bloom is decoded from its shaders (research/lighting.md § SDR display chain):

- the bright pass (s00301) has **no threshold**: each channel gives x · I · saturate(k · x)^p to the blur;
- the composite (s02320) is max(x · (1 − I · w(x)) + I · B, x) with the same w: a pixel gains only the blur's
  light beyond the share it gave away. A flat bright area (a sunlit wall, snow, the sky) is not lifted; light
  moves from small bright sources to their dark surroundings.

The viewer's unit-38 bloom is the opposite on both counts: a soft-knee threshold at exposed luminance 1 (every
lit wall above it blooms) and an additive 0.06 × a chain of five levels whose energy is 3.71 × the prefilter,
so a bright area adds 0.22 × its excess over the threshold to itself. The game's k, I and p are CPU constants
(not in the shaders; the post settings' `0x1B7CA120` values are not mapped to them), so the viewer takes the
form and fits the strength: k = 1/16 (only light the display curve puts in its top 6 % reaches full weight),
p = 2, the chain normalised to unit energy, and I = 0.25 from the garage window's halo, the one hub frame
whose bright source is a clean window:

| Garage frame (hub)  | ring 1–4 px / source | mean L | bloom share of mean L |
| ------------------- | -------------------- | ------ | --------------------- |
| game                | 0.31                 | 0.0595 |                       |
| no bloom            | 0.11                 | 0.0447 | 0                     |
| unit 38 bloom       | 0.31                 | 0.0494 | 9.5 %                 |
| game form, I = 1    | 0.52                 | 0.0545 | 18 %                  |
| game form, I = 0.5  | 0.40                 | 0.0514 | 13 %                  |
| game form, I = 0.25 | 0.31                 | 0.0490 | 8.8 %                 |

(white balance on in all of them.) At the same halo the game form adds less light where there is no small
source: Kanal 1.3 % of the mean (unit 38: 3.2 %), Fortress 1.4 % (2.4 %), the Calypso courtyard 0.0 % (2.3 %),
an evenly lit exterior. The Kanal and Fortress frames have a wider glow in the game (ring 0.40 and 0.52 against
0.35 and 0.24): their haze and light shafts, which the viewer does not draw, not the bloom.

In the replay views of spec 86 (real Chalet R04, Clubhouse and Outback rounds, white balance and specular as
shipped in both rows) the difference is in the sunlit exteriors, where the unit-38 threshold let every lit
surface bloom and lifted the whole frame:

| Bloom share of the mean | Chalet ext | Clubhouse ext | Outback ext | interiors (6 views) |
| ----------------------- | ---------- | ------------- | ----------- | ------------------- |
| unit 38 bloom           | 5.9 %      | 1.0 %         | 4.3 %       | 0–2.0 %             |
| game form, I = 0.25     | 0.7 %      | 0             | 0.1 %       | 0–0.2 %             |

At I = 1 (4 × the shipped intensity) the exteriors still gain only 0.3–2.5 %: the composite does not lift flat
bright areas at any strength. Outback's exterior p95 drops from 0.588 to 0.562 (no bloom: 0.562); the milky
veil over its road and sky is gone.

### Warmth

The game's frames are close to neutral where the viewer's were beige: grey-world 5411 K against 4215 K in the
garage, 7030 K against 4860 K in Kanal (unit 131's shipped look). Turning off the lamps, the room fills, the
emissive, the sun or the sun bounce one at a time moves those two by at most about 8 mired: the cast is in the
baked GI's warm lamp light on beige and brown albedos, not in any one light. No white-balance or
colour-temperature value is in the map's post settings; the game's only grade after the lighting is the map
LUT (Fortress' warms, Chalet's cools, Clubhouse, Kanal and Calypso have none). A white balance on the exposed
HDR colour, before the curve, is the smallest change that matches; the source temperature is fitted on the
four frames:

| Grey-world CCT, gap to the game in mired | garage      | Kanal       | Fortress    | Calypso     | RMS  |
| ---------------------------------------- | ----------- | ----------- | ----------- | ----------- | ---- |
| game                                     | 5411 K      | 7030 K      | 4138 K      | 5993 K      |      |
| before (unit 131)                        | 4215 K, +52 | 4860 K, +64 | 3943 K, +12 | 5707 K, +8  | 41.8 |
| after (all three switches)               | 4612 K, +32 | 5458 K, +41 | 4278 K, −8  | 6469 K, −12 | 27.0 |
| white balance 5000 K                     | 4721 K, +27 | 5701 K, +33 | 4405 K, −15 | 6904 K, −22 | 25.1 |
| white balance 5800 K                     | 4305 K, +48 | 5094 K, +54 | 4066 K, +4  | 6121 K, −4  | 36.1 |
| white balance off                        | 4067 K, +61 | 4768 K, +68 | 3875 K, +16 | 5682 K, +9  | 46.5 |

(the 5000 / 5800 K and off rows are with the game-form bloom at I = 1.) 5000 K has the lower RMS, but turns the
Calypso exterior and the Fortress hammam (whose warmth is the map's LUT, as in the game) cool by 15–22 mired;
5400 K keeps both within 12 mired and still moves the two lamp-lit interiors 20 mired towards the game.
Chroma falls from 0.092 to 0.071 in the garage (game 0.048) and from 0.063 to 0.045 in Kanal (game 0.042); the
near-neutral share rises from 0.19 to 0.36 (game 0.64) and from 0.09 to 0.44 (game 0.68). The unit-38 bloom
also warmed the garage (old bloom 4656 K, none 4901 K with the white balance): its threshold let the orange
window glow over the walls.

In the replay views (before = all three switches off, after = shipped):

| View            | mean L before → after | CCT before → after | chroma before → after |
| --------------- | --------------------- | ------------------ | --------------------- |
| Chalet int 1    | 0.0203 → 0.0202       | 4516 → 5144 K      | 0.049 → 0.040         |
| Chalet int 2    | 0.1541 → 0.1499       | 4726 → 5263 K      | 0.122 → 0.105         |
| Chalet ext      | 0.1469 → 0.1392       | 3967 → 4225 K      | 0.157 → 0.133         |
| Clubhouse int 1 | 0.0425 → 0.0420       | 3450 → 3736 K      | 0.138 → 0.116         |
| Clubhouse int 2 | 0.0324 → 0.0322       | 5935 → 6867 K      | 0.026 → 0.024         |
| Clubhouse ext   | 0.0643 → 0.0603       | 3988 → 4340 K      | 0.120 → 0.092         |
| Outback int 1   | 0.0483 → 0.0476       | 3180 → 3457 K      | 0.161 → 0.136         |
| Outback int 2   | 0.0229 → 0.0227       | 3580 → 3887 K      | 0.104 → 0.087         |
| Outback ext     | 0.3028 → 0.2734       | 7511 → 8939 K      | 0.160 → 0.183         |

No view clips (share of pixels with a channel ≥ 250: 0 to 0.0005 before and after). The white balance alone
moves each view by 21–27 mired and leaves the mean within 2 %. Outback's exterior, mostly sky, turns bluer
(chroma up): there is no registered game frame of it to say by how much is right.

### The sun's specular

The game's world resolve lights the sun and the lamps with normalised Blinn-Phong, F0 · (n + 2) / 8 · N·H^n,
n = 2 / α⁴ − 2, with no Fresnel and no visibility term (research/lighting.md § Look parity). three's GGX ·
Smith · Schlick has about the same peak (the unit test: 0.8–1.3 × at normal incidence, roughness 0.3–0.8),
but its Schlick Fresnel rises towards 1 at grazing angles, 25 × F0 = 0.04, and the low sun of Chalet (15°) or an evening map
meets most floors and walls near grazing from a player's eye. In the hub frames (lamp-lit interiors) the switch
changes the mean by under 2 % (garage 0.0545 / 0.0552 without it, Kanal 0.0477 / 0.0487).

In the sunlit exteriors of spec 86 three's specular is a visible share of the frame: switching
`gameSpecular` off raises the mean by 1.7 % on Chalet (sun at 15°), 4.6 % on Clubhouse and 5.7 % on Outback,
and the p95 from 0.522 to 0.536, 0.155 to 0.165 and 0.562 to 0.596; interiors move by at most 1 %. Together with
the bloom, the exteriors are 5–10 % darker in the mean than before (Chalet 0.147 → 0.139, Clubhouse 0.064 →
0.060, Outback 0.303 → 0.273), all of it in the highlights and the veil, not in the
exposure (the adapted EV moves by at most 0.08 between the variants: the meter sees three's specular).

## What changed

- `post/grade.ts` (new): CPU references for the bloom weights and composite, the chain's energy, the Planckian
  locus and the white-balance matrix, McCamy's CCT and the game's specular lobe; `grade.test.ts` checks them
  (the composite adds nothing on a flat area and never darkens, a 5400 K balance keeps greys grey and moves a
  4200 K grey 25–40 mired, the lobe's peak against GGX).
- `post/shaders.ts`, `post/PostPipeline.ts`: the bright pass and composite behind `gameBloom`, the white balance
  (one mat3 in the composite) behind `whiteBalance`; `engine.tune({ bloomGain, wbKelvin })`.
- `lightingShader.ts`: three's direct-specular line behind `r6GameSpec` (`GAME_SPECULAR`, a NaN-safe half vector
  and pow), set from `gameSpecular` in `lighting.ts`.
- Spec 86 reports `cct`, `chroma` and `clipped` per shot and expects the new defaults.

## Defaults

All three on. The bloom and the white balance are fitted to the hub frames (the strength and the temperature;
the form is the game's); the specular is the game's form with no free constant.

## Still not like the game

- The bloom constants are fitted, not read: the game's k, I and p are CPU-side, and the `0x1B7CA120` component's
  six values per map are not mapped to them. The blur is the viewer's 5-level chain, not the game's 15-tap
  Gaussian at its own sizes; the game's lens dirt (`cb10`) is not drawn.
- The white balance is one global fit. The warm cast comes from the baked GI on the albedos; an interior lit by
  daylight (Calypso, Kanal's windows) and one lit by tungsten lamps (the garage) need different corrections, and
  the game gets there without one. The lamp-lit hub interiors are still 30–40 mired warmer than the game's
  frames, the Calypso exterior 12 mired cooler; Outback's sky-filled exterior view moved 21 mired bluer with no
  game frame to check it against.
- The garage window is orange in the viewer and near white in the game: the exterior seen through it is less
  exposed (or less blue) than the game's; not a bloom or white-balance matter.
- The game frames' haze and light shafts (Kanal, Fortress) are not drawn.
- The reflection passes (SSLR, run-time probe captures) are still missing (§ Reflection probes).
