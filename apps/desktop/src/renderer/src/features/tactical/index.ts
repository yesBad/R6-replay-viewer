/**
 * Tactical overhead (SCAFFOLD; unit 27 owns): orthographic top-down camera centred on the followed
 * player (or map centre), floor clip via renderer clipping plane at the selected floor's top,
 * dot markers per player. `<Minimap/>` (HUD slot) is exported from ./Minimap.
 */
import { type FloorInfo, type FloorKey, floorForZIn, type ViewState } from '@r6/shared';
import * as THREE from 'three';
import { markReady } from '../../test/r6test';
import { sampleView } from '../camera';
import { type CameraModeController, type EngineContext, setReplayPose } from '../engine/context';
import { registerSystem } from '../engine/registry';
import { usePlayback } from '../playback/store';

export { Minimap } from './Minimap';

export const overhead = {
  centre: [0, 0] as [number, number],
  halfHeight: 25,
  floor: undefined as FloorKey | undefined,
};

function floorsOf(ctx: EngineContext): FloorInfo[] {
  return ctx.map?.manifest.floors ?? [];
}

export function register(): void {
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  let markers: THREE.Group | null = null;
  let dots: THREE.Mesh[] = [];

  const controller: CameraModeController = {
    mode: 'overhead',
    getCamera: () => ortho,
    activate(ctx) {
      ctx.renderer.localClippingEnabled = false;
      ctx.renderer.clippingPlanes = [clip];
      if (markers) markers.visible = true;
    },
    deactivate(ctx) {
      ctx.renderer.clippingPlanes = [];
      ctx.clipZ = Number.POSITIVE_INFINITY;
      if (markers) markers.visible = false;
    },
    update(ctx): ViewState | null {
      const v = sampleView(ctx);
      if (v) overhead.centre = [v.eye[0], v.eye[1]];
      const floors = floorsOf(ctx);
      const sel = usePlayback.getState().floor;
      const fk = sel === 'auto' ? (v ? floorForZIn(floors, v.eye[2] - 1.5, overhead.floor) : undefined) : sel;
      overhead.floor = fk;
      const f = floors.find((x) => x.key === fk);
      ctx.clipZ = f ? f.zMax : Number.POSITIVE_INFINITY;
      // replay z → three y (world root rotation −π/2 about X)
      clip.constant = Number.isFinite(ctx.clipZ) ? ctx.clipZ : 1e6;
      const aspect = ctx.size.width / ctx.size.height;
      const h = overhead.halfHeight;
      ortho.left = -h * aspect;
      ortho.right = h * aspect;
      ortho.top = h;
      ortho.bottom = -h;
      ortho.updateProjectionMatrix();
      const [cx, cy] = overhead.centre;
      // three frame: replay (x, y, z) → (x, z, −y); look straight down, replay +Y up on screen
      ortho.position.set(cx, 500, -cy);
      ortho.up.set(0, 0, -1);
      ortho.lookAt(cx, 0, -cy);
      ortho.updateMatrixWorld();
      return v;
    },
  };

  const build = (ctx: EngineContext) => {
    if (markers) ctx.world.remove(markers);
    markers = new THREE.Group();
    markers.name = 'tactical-markers';
    markers.visible = ctx.cameraMode === 'overhead';
    const geo = new THREE.CircleGeometry(0.45, 20);
    dots = (ctx.round?.players ?? []).map((p) => {
      const m = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({ color: ctx.teamColors[p.teamIndex], depthTest: false }),
      );
      m.renderOrder = 10;
      markers?.add(m);
      return m;
    });
    ctx.world.add(markers);
  };

  registerSystem({
    id: 'tactical',
    order: 60,
    init(ctx) {
      const offCam = ctx.cameraModes.register(controller);
      const offRound = ctx.on('round', () => build(ctx));
      build(ctx);
      markReady('tactical');
      return () => {
        offCam();
        offRound();
        if (markers) ctx.world.remove(markers);
        markReady('tactical', false);
      };
    },
    update(ctx) {
      if (!markers?.visible || !ctx.snapshot) return;
      for (const p of ctx.snapshot.players) {
        const d = dots[p.index];
        if (!d) continue;
        d.visible = p.present && p.alive;
        setReplayPose(d, [p.pos[0], p.pos[1], Math.min(p.pos[2] + 2, ctx.clipZ - 0.05)]);
      }
    },
  });
}
