/**
 * Replay decals (phase 4, unit 41): bullet holes, impacts, blood splatters, trails and pools from the
 * replay decal channel, drawn with the game's decal textures (forge decal definitions → materials →
 * textures, extracted to the asset cache as `decals/`). Pre-wired in engine/systems.ts.
 *
 *  - model.ts     replay misc → decals with removal times (breaks, holes, despawns, timed fades); time fold
 *  - frame.ts     placement math (normal / tangent / seeded rotation, size × replay scale, atlas cell)
 *  - library.ts   decal library + textures from the asset cache
 *  - material.ts  MeshStandardMaterial + map shader patch + atlas / tint / fade patch
 *  - conform.ts   large decals follow the surface (ray grid through the decal box)
 *  - system.ts    instanced batches per definition, seek-exact visibility, cap, conform budget
 *
 * Test hook `decals` → { stats(), visible(max?), decals(), inject(misc[]), clear() }.
 */
import type { MiscObject } from '@r6/shared';
import { markReady, registerTestHook } from '../../test/r6test';
import { registerSystem } from '../engine/registry';
import { DecalSystem } from './system';

export { DecalSystem } from './system';

export function register(): void {
  let sys: DecalSystem | null = null;
  registerSystem({
    id: 'decals',
    // after the map (0) and destruction; before cameras
    order: 40,
    init(ctx) {
      const s = new DecalSystem(ctx);
      sys = s;
      if (ctx.map) s.onMap(); // the library is fetched once a map is loaded
      const offs = [
        ctx.on('round', () => s.onRound()),
        ctx.on('map', () => s.onMap()),
        registerTestHook('decals', () => ({
          stats: () => s.stats(),
          visible: (max?: number) => s.visible(max),
          decals: () => s.decals(),
          inject: (list: MiscObject[]) => s.inject(list),
          clear: () => s.inject([]),
        })),
      ];
      markReady('decals');
      return () => {
        for (const o of offs) o();
        markReady('decals', false);
        s.dispose();
        if (sys === s) sys = null;
      };
    },
    update() {
      sys?.update();
    },
  });
}
