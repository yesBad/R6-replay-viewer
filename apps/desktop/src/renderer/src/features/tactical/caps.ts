/**
 * Section caps for the floor-clipped overhead / minimap.
 *
 * Clipping the map at a floor's cut height opens every wall it cuts; seen from above you would look
 * straight into hollow walls (their back faces are culled), so cut walls vanish. For each map mesh we
 * keep a "cap twin" sharing its geometry and instance matrices, drawn BACK faces only in a flat light
 * colour with a small polygon offset. Wherever the camera looks into a cut solid, the twin's inner back
 * faces are the first surface hit, so the cut reads as a solid plan-view wall; front faces (floors, tops
 * of uncut props) still win everywhere else. Twins live in our own group (the map's objects are never
 * modified), mirror their source's visibility / count / instances every shown frame and are excluded
 * from raycasts. The map tree is rescanned incrementally every `SCAN_EVERY` syncs, so streamed-in or
 * removed meshes (at any depth) and moved placements are picked up.
 *
 * A translucent "under-floor" sheet just below the viewed floor dims whatever is visible underneath
 * (lower floors through stairwells, the ground outside when viewing an upper floor).
 */
import * as THREE from 'three';

/** Cap colour (tone mapped like the map, so the overhead and the minimap match). */
export const CAP_COLOR = '#EEF2F7';
const DIM_COLOR = '#05070C';
/** Rescan the map tree every N syncs (~0.5 s at 60 fps). */
export const SCAN_EVERY = 30;

type Drawable = THREE.Mesh | THREE.InstancedMesh;

/**
 * Open-edge fraction (MapMesh.openEdges, carried in the map meshes' userData) from which a mesh counts as
 * an open surface. Walls and props measure below ~0.25; leaf cards and tree canopies 0.38 and up.
 */
export const OPEN_SURFACE = 0.3;

/**
 * Only closed solids get a twin: a cut through them shows their inside. Alpha-tested, double-sided and
 * open surfaces (foliage, fences, cloth, cards, opaque tree canopies) have no inside, and their back
 * faces are visible surfaces: a flat twin would paint over them (canopies cut by the clip plane drew as
 * white blobs).
 */
function isCappable(mesh: Drawable): boolean {
  const open = (mesh.userData as { openEdges?: number }).openEdges;
  if (open !== undefined && open >= OPEN_SURFACE) return false;
  const m = mesh.material;
  const list = Array.isArray(m) ? m : [m];
  return list.some(
    (x) =>
      x.visible && x.alphaTest === 0 && x.side !== THREE.DoubleSide && !(x.transparent && x.opacity < 0.95),
  );
}

function visibleInTree(o: THREE.Object3D, stop: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n && n !== stop; n = n.parent) if (!n.visible) return false;
  return stop.visible;
}

const _inv = new THREE.Matrix4();

export class SectionCaps {
  readonly group = new THREE.Group();
  readonly dimmer: THREE.Mesh;
  private material = new THREE.MeshBasicMaterial({
    color: new THREE.Color(CAP_COLOR),
    side: THREE.BackSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -4,
    fog: false,
  });
  private twins = new Map<Drawable, Drawable>();
  private source: THREE.Object3D | null = null;
  private syncs = 0;

  constructor() {
    this.group.name = 'tactical-caps';
    this.group.visible = false;
    this.dimmer = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(DIM_COLOR),
        transparent: true,
        opacity: 0.6,
        depthWrite: false,
        toneMapped: false,
        fog: false,
      }),
    );
    this.dimmer.name = 'tactical-underfloor';
    this.dimmer.renderOrder = 5;
    this.dimmer.visible = false;
    this.dimmer.frustumCulled = false;
    this.dimmer.raycast = () => undefined;
    this.group.add(this.dimmer);
  }

  get twinCount(): number {
    return this.twins.size;
  }

  /**
   * Track the loaded map `root` (child of `world` = ctx.world). Switching roots drops all twins; the
   * tree is (re)scanned on the first sync and then every `SCAN_EVERY` syncs, or now with `force`.
   */
  sync(root: THREE.Object3D | null, world: THREE.Object3D, force = false): void {
    if (root !== this.source) {
      this.clear();
      this.source = root;
      this.syncs = 0;
    }
    if (!root) return;
    if (!force && this.syncs++ % SCAN_EVERY !== 0) return;
    this.scan(root, world);
  }

  private scan(root: THREE.Object3D, world: THREE.Object3D): void {
    world.updateWorldMatrix(true, false);
    root.updateMatrixWorld(true);
    _inv.copy(world.matrixWorld).invert();
    const seen = new Set<Drawable>();
    root.traverse((o) => {
      const mesh = o as Drawable;
      if (!(mesh as THREE.Mesh).isMesh || !mesh.geometry || !isCappable(mesh)) return;
      seen.add(mesh);
      let twin = this.twins.get(mesh);
      if (!twin) {
        twin = this.makeTwin(mesh);
        this.twins.set(mesh, twin);
        this.group.add(twin);
      }
      twin.matrix.multiplyMatrices(_inv, mesh.matrixWorld);
      twin.matrixWorldNeedsUpdate = true;
    });
    for (const [src, twin] of this.twins) {
      if (seen.has(src)) continue;
      this.group.remove(twin);
      this.twins.delete(src);
    }
  }

  private makeTwin(mesh: Drawable): Drawable {
    let twin: Drawable;
    if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
      const im = mesh as THREE.InstancedMesh;
      const t = new THREE.InstancedMesh(im.geometry, this.material, 0);
      t.count = im.count;
      t.instanceMatrix = im.instanceMatrix;
      t.boundingSphere = im.boundingSphere;
      t.boundingBox = im.boundingBox;
      twin = t;
    } else {
      twin = new THREE.Mesh(mesh.geometry, this.material);
    }
    twin.matrixAutoUpdate = false;
    twin.frustumCulled = mesh.frustumCulled;
    twin.raycast = () => undefined;
    twin.name = 'cap';
    twin.userData.source = mesh.name; // debugging (engine.pick)
    return twin;
  }

  private clear(): void {
    for (const t of this.twins.values()) this.group.remove(t);
    this.twins.clear();
    this.source = null;
  }

  /** Show caps and place the under-floor dimmer at `dimZ` (−∞ = none). Mirrors source state. */
  show(dimZ: number, bounds: { min: [number, number, number]; max: [number, number, number] } | null): void {
    this.group.visible = true;
    const root = this.source;
    for (const [src, twin] of this.twins) {
      twin.visible = !!root && visibleInTree(src, root);
      if (!twin.visible) continue;
      if (twin.geometry !== src.geometry) twin.geometry = src.geometry;
      if ((src as THREE.InstancedMesh).isInstancedMesh) {
        const s = src as THREE.InstancedMesh;
        const t = twin as THREE.InstancedMesh;
        t.count = s.count;
        if (t.instanceMatrix !== s.instanceMatrix) t.instanceMatrix = s.instanceMatrix;
        if (t.boundingSphere !== s.boundingSphere) t.boundingSphere = s.boundingSphere;
      }
    }
    const on = Number.isFinite(dimZ);
    this.dimmer.visible = on;
    if (on) {
      const b = bounds ?? { min: [-500, -500, 0], max: [500, 500, 0] };
      const w = Math.max(50, b.max[0] - b.min[0]) * 3;
      const h = Math.max(50, b.max[1] - b.min[1]) * 3;
      this.dimmer.position.set((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, dimZ - 0.05);
      this.dimmer.scale.set(w, h, 1);
    }
  }

  hide(): void {
    this.group.visible = false;
  }

  dispose(): void {
    this.clear();
    this.material.dispose();
    this.dimmer.geometry.dispose();
    (this.dimmer.material as THREE.Material).dispose();
  }
}
