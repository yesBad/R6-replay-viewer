/**
 * Map system (unit 24): loads `round.header.worldId`'s MapScene via assets:ensureMapScene and adds it
 * under ctx.world; per frame (after the camera) runs culling / LOD and idle BVH building. Falls back to
 * the ghost map (grid + pawn cloud) when no scene is available, the scene is empty, or loading fails.
 * Load progress goes to `mapLoadProgress` (data/loading.ts) for the loading screen (unit 32).
 *
 * Also handles: breakables toggle, quality changes, static shadow refresh, context-restore reload.
 * Test hooks: `engine.map` (load stats), `engine.loadStress(opts)`, `engine.ghost()`, `engine.reloadMap()`,
 * `engine.loadWorld(worldId | null)`, `engine.raycast(origin, dir, far)`, `engine.shaderCheck()`.
 */
import type { MapSceneManifest } from '@r6/shared';
import * as THREE from 'three';
import { buildTag, currentLayoutFor, loadMapScene, mapLoadProgress, onCurrentLayoutChange } from '../../data';
import { markReady, registerTestHook } from '../../test/r6test';
import { recordFallback } from '../diagnostics/fallbacks';
import { effectiveDrawDistance } from './AdaptiveQuality';
import type { EngineContext } from './context';
import { buildGhost } from './ghost';
import { getLightingRig } from './lighting';
import { prefetchMapLighting } from './lightingData';
import { prewarmMapWorker } from './map/mapPrepClient';
import { buildMapMaterial } from './map/materials';
import { roundLayerKey } from './map/roundLayers';
import { loadMapSceneGroup, type MapLoadOptions, type MapSceneHandle } from './mapLoader';
import { mapLoadTuning } from './mapTuning';
import { memoryFactsSettled } from './memoryDefaults';
import { qualityOf } from './quality';
import { registerSystem } from './registry';
import { mapMipSkip } from './textureBudget';
import { warmFlags } from './warmFlags';

export interface SceneSource {
  manifest: MapSceneManifest;
  baseUrl: string;
  /** The manifest's URL (the map worker fetches it itself; unit 98). */
  manifestUrl?: string;
  fetchBytes?: MapLoadOptions['fetchBytes'];
}

/** Load-key part for an older map layout shown with its current one (unit 140, data/currentLayout.ts). */
function layoutTag(worldId: string): string {
  const stand = currentLayoutFor(worldId);
  return stand ? `>${stand}` : '';
}

/** Shader compile probe: a BC5-normal-mapped map material on a quad, compiled on the live renderer. */
function shaderCheck(ctx: EngineContext): { ok: boolean; log: string; programs: number } {
  const nm = new THREE.CompressedTexture(
    [{ data: new Uint8Array(16), width: 4, height: 4 }] as never,
    4,
    4,
    THREE.RED_GREEN_RGTC2_Format,
  );
  const dt = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  dt.needsUpdate = true;
  const rgtc = !!ctx.renderer.getContext().getExtension('EXT_texture_compression_rgtc');
  const normalTex = rgtc ? nm : dt;
  normalTex.needsUpdate = true;
  const mat = buildMapMaterial(
    {
      id: -100,
      albedo: 0,
      normal: 1,
      color: [1, 1, 1, 1],
      alphaMode: 'mask',
      alphaCutoff: 0.5,
      doubleSided: true,
    },
    { texture: (id) => (id === 0 ? dt : id === 1 ? normalTex : null), msaa: true },
  );
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat);
  const scene = new THREE.Scene();
  scene.add(mesh, new THREE.HemisphereLight(), new THREE.DirectionalLight());
  let log = '';
  const prev = ctx.renderer.debug.onShaderError;
  ctx.renderer.debug.onShaderError = (gl, program, vs, fs) => {
    log = `${gl.getProgramInfoLog(program) ?? ''}\n${gl.getShaderInfoLog(vs) ?? ''}\n${gl.getShaderInfoLog(fs) ?? ''}`;
  };
  try {
    ctx.renderer.compile(scene, ctx.camera);
    ctx.renderer.render(scene, ctx.camera);
  } finally {
    ctx.renderer.debug.onShaderError = prev;
  }
  const props = ctx.renderer.properties.get(mat) as { currentProgram?: { program: WebGLProgram } };
  const gl = ctx.renderer.getContext();
  const program = props.currentProgram?.program;
  const linked = !!program && !!gl.getProgramParameter(program, gl.LINK_STATUS);
  mesh.geometry.dispose();
  mat.dispose();
  nm.dispose();
  dt.dispose();
  return { ok: linked && !log, log, programs: ctx.renderer.info.programs?.length ?? 0 };
}

export function register(): void {
  let current: MapSceneHandle | null = null;
  let ghost: ReturnType<typeof buildGhost> | null = null;
  let abort: AbortController | null = null;
  let loadedWorld: string | undefined;
  let showBreakables = true;
  let override: SceneSource | null = null;
  let loading: Promise<void> | null = null;
  let suspendHook: (() => void) | null = null;
  /** First frames after a map is shown: their durations go to the map's `phases` (load stalls). */
  let firstFrames: { left: number; last: number } | null = null;
  /** Quality parameters baked into the loaded scene (textures, anisotropy, AO); a change reloads it. */
  let loadedQuality = '';
  /** Map scenes attached so far (the `engine.map` hook: unit 107 checks a single load at the tier's preset). */
  let attaches = 0;
  const loadQualityKey = (ctx: EngineContext) => {
    const q = qualityOf(ctx.settings);
    return `${q.maxTextureSize ?? 0}|${q.anisotropy}|${q.ao}|${mapMipSkip(ctx.settings.render?.reducedTextures)}`;
  };

  const unload = (ctx: EngineContext) => {
    abort?.abort();
    abort = null;
    if (current) {
      getLightingRig(ctx.scene)?.shadowCache.bind(null);
      ctx.world.remove(current.root);
      ctx.removeRaycastTarget(current.root);
      current.dispose();
      current = null;
    }
    if (ghost) {
      ctx.world.remove(ghost.group);
      ghost.dispose();
      ghost = null;
    }
    ctx.scene.userData.ghost = false;
    ctx.map = null;
  };

  const showGhost = (ctx: EngineContext) => {
    if (ghost) {
      ctx.world.remove(ghost.group);
      ghost.dispose();
    }
    ghost = buildGhost(ctx.round);
    ctx.world.add(ghost.group);
    ctx.scene.userData.ghost = true;
    const rig = getLightingRig(ctx.scene);
    if (rig) rig.shadowPending = true;
  };

  /** Unit 94: the clipped programs before the reveal (with the scene gate's sweep), or 15 s after the map shows. */
  const clipMode = () =>
    !mapLoadTuning.clipLater ? 'now' : mapLoadTuning.clipDuringLoad && warmFlags.scene ? 'load' : 'later';

  const attach = async (ctx: EngineContext, src: SceneSource, ac: AbortController) => {
    const q = qualityOf(ctx.settings);
    loadedQuality = loadQualityKey(ctx);
    attaches++;
    // the lighting files stream alongside the textures (unit 38 takes them when the map event fires)
    prefetchMapLighting(src.manifest, src.baseUrl);
    const res = await loadMapSceneGroup(src.manifest, {
      baseUrl: src.baseUrl,
      renderer: ctx.renderer,
      showBreakables,
      signal: ac.signal,
      fetchBytes: src.fetchBytes,
      manifestUrl: src.fetchBytes ? undefined : src.manifestUrl,
      anisotropy: q.anisotropy,
      maxTextureSize: q.maxTextureSize,
      mipSkip: mapMipSkip(ctx.settings.render?.reducedTextures),
      aoStrength: q.ao,
      msaa: true,
      round: ctx.round?.header ?? null, // unit 135: the round's map layers
      onProgress: mapLoadProgress.progress,
    });
    if (ac.signal.aborted) {
      res.dispose();
      return;
    }
    if (res.empty) {
      res.dispose();
      console.warn('[map] scene has no placements; showing the ghost map');
      recordFallback('map', 'map scene', 'ghost map', 'the scene has no placements'); // unit 124
      showGhost(ctx);
      return;
    }
    // compile programs off the critical path before the map becomes visible
    mapLoadProgress.progress({ phase: 'compile', done: 0, total: 1 });
    try {
      const cam = ctx.activeCamera ?? ctx.camera;
      res.root.updateMatrixWorld(true);
      const t0 = performance.now();
      const done = ctx.compilePrograms
        ? ctx.compilePrograms(res.root, cam, { clipped: clipMode() })
        : typeof ctx.renderer.compileAsync === 'function'
          ? ctx.renderer.compileAsync(res.root, cam, ctx.scene)
          : null;
      if (done) {
        res.stats.phases.compile = Math.round(performance.now() - t0);
        const before = ctx.renderer.info.programs?.length ?? 0;
        await done;
        res.stats.phases.compileWait = Math.round(performance.now() - t0) - res.stats.phases.compile;
        res.stats.phases.programsCompiled = before;
      }
    } catch {
      /* compile on first draw instead */
    }
    if (ac.signal.aborted) {
      res.dispose();
      return;
    }
    current = res;
    res.root.userData.culler = res.culler;
    res.root.userData.raycaster = res.raycaster;
    ctx.world.add(res.root);
    ctx.addRaycastTarget(res.root);
    const rig = getLightingRig(ctx.scene);
    if (rig) rig.fitShadow(res.coreBounds);
    // unit 112: the static layer of the sun shadow map (built by the full refresh the fit asks for)
    rig?.shadowCache.bind({
      root: res.root,
      groups: res.culler.groups,
      chunks: res.culler.chunks,
      breakableChunks: res.destruction.chunks,
    });
    ctx.map = { manifest: src.manifest, baseUrl: src.baseUrl, root: res.root };
    firstFrames = { left: 8, last: performance.now() };
    res.stats.phases.programsAtShow = ctx.renderer.info.programs?.length ?? 0;
    res.stats.phases.texturesAtShow = ctx.renderer.info.memory.textures;
    ctx.emit('map', ctx.map);
  };

  const load = async (ctx: EngineContext, force = false) => {
    // unit 99: the player closed (no round) and the engine is kept: a fully loaded map stays for the next
    // open (same world: reused as is; another world: disposed before that one loads). A load still running
    // is abandoned below, as before.
    if (!force && !override && !ctx.round && current && !loading) return;
    const worldId = override ? `override:${override.manifest.worldId}` : ctx.round?.header.worldId;
    // the loaded map is the world's map from one game build (unit 99: a kept map meets rounds of other
    // matches, e.g. an older season's replay of the same world)
    // unit 135: and the round's map layers (a kept map meets a round of another game mode)
    const loadKey =
      override || !worldId
        ? worldId
        : `${buildTag()}|${worldId}${layoutTag(worldId)}|${mapLoadTuning.roundLayers ? roundLayerKey(ctx.round?.header) : 'all'}`;
    // a kept map built at another quality (Settings changed while the library was shown) loads again now,
    // under the loading screen, not on the first frame after it is gone
    const stale = !!current && !loading && loadQualityKey(ctx) !== loadedQuality;
    if (!force && !stale && loadKey === loadedWorld && (current || ghost || loading)) {
      if (ghost && !current && !loading) showGhost(ctx); // new round, same (missing) map: new pawn cloud
      return;
    }
    unload(ctx);
    loadedWorld = loadKey;
    markReady('map', false);
    mapLoadProgress.begin(worldId);
    const ac = new AbortController();
    abort = ac;
    const run = (async () => {
      try {
        // memory-tight PCs load without the worker (./memoryDefaults.ts): wait for the RAM figure at launch
        await memoryFactsSettled();
        if (ac.signal.aborted) return;
        if (worldId && mapLoadTuning.worker) prewarmMapWorker(); // unit 98: started while the manifest loads
        if (override) await attach(ctx, override, ac);
        else if (!worldId) showGhost(ctx);
        else {
          const scene = await loadMapScene(worldId);
          if (ac.signal.aborted) return;
          if (scene?.layoutOf)
            recordFallback(
              'map',
              `older layout (world ${worldId})`,
              `current layout (world ${scene.layoutOf})`,
            );
          if (!scene) showGhost(ctx);
          else await attach(ctx, scene, ac);
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          mapLoadProgress.fail(e);
          console.warn('[map] load failed; showing the ghost map', e);
          recordFallback('map', 'map scene', 'ghost map', e); // unit 124
          showGhost(ctx);
        }
      }
      if (!ac.signal.aborted) {
        markReady('map');
        mapLoadProgress.end(!current);
      }
    })();
    loading = run;
    await run;
    if (loading === run) loading = null;
  };

  registerSystem({
    id: 'map',
    order: 0,
    suspend() {
      suspendHook?.();
    },
    init(ctx) {
      showBreakables = ctx.settings.render?.showBreakables !== false;
      const offRound = ctx.on('round', () => void load(ctx));
      // unit 140: the user chose to see an older map layout with its current one (the load key changes)
      const offLayout = onCurrentLayoutChange(() => void load(ctx));
      const onRestored = () => void load(ctx, true);
      ctx.canvas.addEventListener('webglcontextrestored', onRestored);
      // unit 99: a test scene (loadStress / loadWorld) belongs to the open that loaded it
      suspendHook = () => {
        if (!override) return;
        override = null;
        unload(ctx);
        loadedWorld = undefined;
      };

      const offFrame = ctx.on('frame', () => {
        const rig = getLightingRig(ctx.scene);
        const sb = ctx.settings.render?.showBreakables !== false;
        // only consumed with a scene loaded: a scene still loading was built with the old value and
        // gets synced on its first frame
        if (current && sb !== showBreakables) {
          for (const b of current.breakables) {
            if (sb) current.raycaster.disabled.delete(b);
            else current.raycaster.disabled.add(b);
          }
          if (rig) rig.shadowPending = true;
          showBreakables = sb;
        }
        if (current && !loading && loadQualityKey(ctx) !== loadedQuality) {
          void load(ctx, true); // texture size / anisotropy / AO are baked at load time
          return;
        }
        if (!current) {
          if (rig && (rig.shadowPending || rig.shadowDestruction) && ctx.renderer.shadowMap.enabled) {
            ctx.renderer.shadowMap.needsUpdate = true;
            rig.shadowPending = false;
            rig.shadowDestruction = false;
            rig.shadowPass = null;
          }
          return;
        }
        if (firstFrames && firstFrames.left > 0) {
          const now = performance.now();
          const ph = current.stats.phases;
          ph[`frame${8 - firstFrames.left}`] = Math.round(now - firstFrames.last);
          ph[`programs${8 - firstFrames.left}`] = ctx.renderer.info.programs?.length ?? 0;
          ph[`textures${8 - firstFrames.left}`] = ctx.renderer.info.memory.textures;
          firstFrames.last = now;
          firstFrames.left--;
        }
        const q = qualityOf(ctx.settings);
        const sm = ctx.renderer.shadowMap;
        // unit 112: a destruction refresh redraws the breakables over the cached static layer (./shadowCache.ts),
        // with the map culled for the camera as it is; a full refresh while the cache cannot
        let partial = false;
        if (rig?.shadowDestruction) {
          rig.shadowDestruction = false;
          if (!rig.shadowPending && sm.enabled) {
            rig.shadowCache.showBreakables = showBreakables;
            if (rig.shadowCache.ready(rig.sun.shadow)) partial = true;
            else rig.shadowPending = true;
          }
        }
        const all = !!rig?.shadowPending && sm.enabled;
        current.culler.update({
          camera: ctx.activeCamera,
          root: current.root,
          clipZ: Number.isFinite(ctx.clipZ) ? ctx.clipZ : Number.POSITIVE_INFINITY,
          // Settings › Graphics › Draw distance, capped by a Target 60 fps step (./AdaptiveQuality.ts)
          maxDrawDistance: effectiveDrawDistance(ctx.settings.render?.maxDrawDistance ?? 600),
          lodBias: q.lodBias,
          showBreakables,
          // the tactical overhead (top-down ortho): no backdrop lid over the floor plan
          hideBackdrop: ctx.cameraMode === 'overhead',
          all,
        });
        if (rig?.shadowPending) {
          if (all) {
            sm.needsUpdate = true;
            rig.shadowPass = 'full';
            rig.shadowCache.showBreakables = showBreakables;
            current.culler.invalidate(); // re-cull for the camera next frame
          }
          rig.shadowPending = false;
        } else if (rig && partial) {
          sm.needsUpdate = true;
          rig.shadowPass = 'partial';
        }
        if (!current.raycaster.ready) current.raycaster.prebuild(3);
      });

      const hooks = [
        registerTestHook('engine.map', () =>
          current
            ? {
                ...current.stats,
                cull: current.culler.stats,
                baseUrl: ctx.map?.baseUrl,
                attaches,
                quality: loadedQuality,
              }
            : null,
        ),
        registerTestHook('engine.ghost', () => {
          override = null;
          unload(ctx);
          loadedWorld = '__ghost__';
          showGhost(ctx);
          markReady('map');
          return ghost?.info.points ?? 0;
        }),
        registerTestHook('engine.reloadMap', (() => {
          override = null;
          return load(ctx, true).then(() => current?.stats ?? null);
        }) as () => unknown),
        // unit 53: show another world's map scene under the open round (reference views of maps without a
        // replay, e.g. the game's own videos); null returns to the round's world
        registerTestHook('engine.loadWorld', ((worldId: string | null) =>
          (worldId ? loadMapScene(worldId) : Promise.resolve(null)).then(async (s) => {
            override = s ? { manifest: s.manifest, baseUrl: s.baseUrl, manifestUrl: s.manifestUrl } : null;
            await load(ctx, true);
            return current?.stats ?? null;
          })) as unknown as () => unknown),
        registerTestHook('engine.loadStress', ((o?: Record<string, number>) =>
          import('./testing/stressScene').then(async (m) => {
            const s = m.createStressMapScene(o);
            // unit 35: `{ breakables: 1, objects?, pieces? }` adds a synthetic breakables table (test only)
            if (o?.breakables)
              (await import('../destruction/testing/stressBreakables')).addStressBreakables(s, o);
            override = {
              manifest: s.manifest,
              baseUrl: 'mem://stress/',
              fetchBytes: async (uri) => {
                const f = s.files[uri];
                if (!f) throw new Error(`stress: missing ${uri}`);
                return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
              },
            };
            await load(ctx, true);
            return current ? { ...current.stats, built: s.manifest.stats } : null;
          })) as unknown as () => unknown),
        registerTestHook('engine.raycast', ((
          o: [number, number, number],
          d: [number, number, number],
          far = 200,
        ) => {
          const h = ctx.raycast(o, d, far);
          // the engine reuses its hit (valid until the next ray): copy the point out
          return h ? { distance: h.distance, point: [h.point[0], h.point[1], h.point[2]] } : null;
        }) as unknown as () => unknown),
        registerTestHook('engine.shaderCheck', (() => shaderCheck(ctx)) as () => unknown),
      ];

      void load(ctx);
      return () => {
        suspendHook = null;
        offRound();
        offLayout();
        offFrame();
        ctx.canvas.removeEventListener('webglcontextrestored', onRestored);
        for (const h of hooks) h();
        unload(ctx);
        loadedWorld = undefined;
        override = null;
      };
    },
  });
}
