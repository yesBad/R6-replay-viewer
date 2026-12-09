/**
 * Unit 46 (hitches): content compiled ahead, while the loading screen is up, instead of on its first draw in
 * play. A lit program holds the GPU process for 0.1–3 s while ANGLE translates it (D3D/FXC), even when
 * `compileAsync` keeps the main thread free, so a first decal or gadget mid-round stalled every frame after
 * it (real Chalet R04: a 3 s frame for the first tinted decal). Switches: `engine.experiment({ decalWarm,
 * gadgetWarm })`.
 */
export const warmFlags = { decals: true, gadgets: true };
