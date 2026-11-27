/**
 * Map system (SCAFFOLD; unit 24): loads `round.header.worldId`'s MapScene via assets:ensureMapScene and
 * adds it under ctx.world. Falls back to a "ghost" ground grid when no scene is available.
 */
import * as THREE from 'three';
import { loadMapScene } from '../../data';
import { markReady } from '../../test/r6test';
import type { EngineContext } from './context';
import { loadMapSceneGroup, type MapLoadResult } from './mapLoader';
import { registerSystem } from './registry';

export function register(): void {
  let current: MapLoadResult | null = null;
  let ghost: THREE.Object3D | null = null;
  let abort: AbortController | null = null;
  let loadedWorld: string | undefined;

  const unload = (ctx: EngineContext) => {
    abort?.abort();
    abort = null;
    if (current) {
      ctx.world.remove(current.root);
      ctx.removeRaycastTarget(current.root);
      current.dispose();
      current = null;
    }
    if (ghost) {
      ctx.world.remove(ghost);
      ghost = null;
    }
    ctx.map = null;
  };

  const showGhost = (ctx: EngineContext) => {
    const grid = new THREE.GridHelper(200, 100, 0x3a4458, 0x1f2636);
    grid.rotation.x = Math.PI / 2; // grid lies in XZ → rotate into replay XY plane
    grid.name = 'ghost-grid';
    ghost = grid;
    ctx.world.add(grid);
  };

  const load = async (ctx: EngineContext) => {
    const worldId = ctx.round?.header.worldId;
    if (worldId === loadedWorld) return;
    unload(ctx);
    loadedWorld = worldId;
    markReady('map', false);
    if (!worldId) {
      showGhost(ctx);
      markReady('map');
      return;
    }
    const ac = new AbortController();
    abort = ac;
    try {
      const scene = await loadMapScene(worldId);
      if (ac.signal.aborted) return;
      if (!scene) {
        showGhost(ctx);
      } else {
        const res = await loadMapSceneGroup(scene.manifest, {
          baseUrl: scene.baseUrl,
          renderer: ctx.renderer,
          showBreakables: ctx.settings.render.showBreakables,
          signal: ac.signal,
        });
        if (ac.signal.aborted) {
          res.dispose();
          return;
        }
        current = res;
        ctx.world.add(res.root);
        ctx.addRaycastTarget(res.root);
        ctx.map = { manifest: scene.manifest, baseUrl: scene.baseUrl, root: res.root };
        ctx.emit('map', ctx.map);
      }
    } catch (e) {
      if (!ac.signal.aborted) {
        console.warn('[map] load failed', e);
        showGhost(ctx);
      }
    }
    if (!ac.signal.aborted) markReady('map');
  };

  registerSystem({
    id: 'map',
    order: 0,
    init(ctx) {
      const off = ctx.on('round', () => void load(ctx));
      void load(ctx);
      return () => {
        off();
        unload(ctx);
        loadedWorld = undefined;
      };
    },
  });
}
