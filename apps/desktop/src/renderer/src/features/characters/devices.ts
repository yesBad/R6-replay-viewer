/**
 * Devices (phase 4, unit 36): the game's own gadget models for `snapshot.devices` and the map barricades
 * of `round.misc`, with procedural proxies only as the fallback (no model built yet, no spawn resource,
 * mock mode).
 *
 *  - Models: every DeviceTrack names its spawn resource (`assetUid`, runtime field of the devices decoder);
 *    `data/gadgets.ts` builds (`assets:ensureGadgets`) and loads the GLB, which is in the game model frame
 *    with the entity root as pivot — it goes under the replay pose unchanged. Drone wheels spin from the
 *    distance rolled (manifest `spin` nodes).
 *  - Team: the game draws no coloured outline on gadgets, so ownership is a small team-coloured indicator
 *    light on top of the model (none on reinforcements / barricades); proxies keep their accent parts.
 *  - Map security cameras (assetUid 0) are map props the map scene already draws: no second copy.
 *  - Barricades: `misc` kind `barricade` (entity id, pos, `data.despawn`, `data.qx..qw` when the replay
 *    decoder provides the rotation). Intact until despawn or a `destruction` break event for the entity
 *    (folded at the current time, so seeking is exact); `barricades` lets the destruction system (unit 35)
 *    query them and hide / show one by entity id. Without a rotation a barricade is not drawn: its
 *    orientation in the doorway is unknown (a flat-lying panel would be wrong).
 *  - Turret heads (unit 152, `engine.experiment({ deviceHeads })`): a model with a turret head bone (Evil Eye)
 *    turns it with the look angles of whoever looked through the device last (`deviceLookTimeline`), by the
 *    same rotation as the device view (camera/deviceView.ts `headDelta`). Each model's lens bone is
 *    registered for the device views when it loads (`registerDeviceLens`).
 * The device the followed player is looking through (device camera mode) is hidden so it does not block
 * the view. Test hook: `__r6test.call('devices')`.
 */
import type {
  DeviceKind,
  DeviceSnapshot,
  DeviceTrack,
  GadgetCategory,
  Quat,
  RoundData,
  U64,
  Vec3,
} from '@r6/shared';
import * as THREE from 'three';
import {
  clearGadgetCache,
  type GadgetModel,
  gadgetError,
  gadgetInfo,
  gadgetModel,
  instantiateGadget,
  loadGadgets,
  readyGadgetModel,
} from '../../data/gadgets';
import { registerTestHook } from '../../test/r6test';
import {
  clearDeviceLenses,
  type DeviceLens,
  type DeviceLookTrack,
  type DeviceViewKind,
  deviceLens,
  deviceLookAt,
  deviceLookTimeline,
  deviceViewFlags,
  headDelta,
  LENS_BONE,
  registerDeviceLens,
  TURRET_HEAD_BONE,
} from '../camera/deviceView';
import { recordFallback } from '../diagnostics/fallbacks';
import { warmFlags } from '../engine/warmFlags';
import { playbackClock, usePlayback } from '../playback/store';
import { mergedDeviceSource, prepareDeviceInstance } from './deviceMerge';
import { RENDER_ORDER } from './materials';

interface Shared {
  dark: THREE.MeshStandardMaterial;
  rubber: THREE.MeshStandardMaterial;
  droneBody: THREE.BufferGeometry;
  wheel: THREE.BufferGeometry;
  lens: THREE.BufferGeometry;
  camBody: THREE.BufferGeometry;
  mount: THREE.BufferGeometry;
  orb: THREE.BufferGeometry;
  gadget: THREE.BufferGeometry;
  grenade: THREE.BufferGeometry;
  unknown: THREE.BufferGeometry;
  led: THREE.BufferGeometry;
}

let shared: Shared | null = null;

function getShared(): Shared {
  if (shared) return shared;
  const wheel = new THREE.CylinderGeometry(0.062, 0.062, 0.035, 18);
  wheel.rotateZ(Math.PI / 2); // axle along X
  const camBody = new THREE.CylinderGeometry(0.055, 0.06, 0.14, 16);
  // cylinder axis Y = forward (lens at +Y)
  const mount = new THREE.BoxGeometry(0.06, 0.05, 0.12);
  mount.translate(0, -0.08, 0.05);
  shared = {
    dark: new THREE.MeshStandardMaterial({ color: 0x2b2e33, roughness: 0.55, metalness: 0.35 }),
    rubber: new THREE.MeshStandardMaterial({ color: 0x141518, roughness: 0.9 }),
    droneBody: new THREE.BoxGeometry(0.15, 0.2, 0.065),
    wheel,
    lens: new THREE.SphereGeometry(0.022, 12, 8),
    camBody,
    mount,
    orb: new THREE.SphereGeometry(0.045, 16, 12),
    gadget: new THREE.BoxGeometry(0.12, 0.12, 0.08),
    grenade: new THREE.SphereGeometry(0.035, 12, 8),
    unknown: new THREE.OctahedronGeometry(0.05),
    led: new THREE.SphereGeometry(0.009, 10, 6),
  };
  return shared;
}

/** Proxy shapes of a device kind (the pre-phase-4 look), accent parts in `accent`. */
function buildProxy(kind: DeviceKind, accent: THREE.Material): { obj: THREE.Group; wheels: THREE.Mesh[] } {
  const s = getShared();
  const obj = new THREE.Group();
  obj.name = 'proxy';
  const wheels: THREE.Mesh[] = [];
  const add = (g: THREE.BufferGeometry, m: THREE.Material, at: Vec3 = [0, 0, 0]) => {
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(at[0], at[1], at[2]);
    mesh.renderOrder = RENDER_ORDER.body;
    mesh.castShadow = true;
    obj.add(mesh);
    return mesh;
  };
  switch (kind) {
    case 'drone': {
      add(s.droneBody, s.dark);
      add(s.lens, accent, [0, 0.1, 0.012]);
      for (const x of [-0.095, 0.095]) wheels.push(add(s.wheel, s.rubber, [x, 0, 0]));
      break;
    }
    case 'blackEye':
      add(s.orb, s.dark);
      add(s.lens, accent, [0, 0.038, 0]);
      break;
    case 'camera':
      add(s.camBody, s.dark);
      add(s.mount, s.dark);
      add(s.lens, accent, [0, 0.075, 0]);
      break;
    case 'gadget':
      add(s.gadget, s.dark);
      add(s.lens, accent, [0, 0.055, 0.03]);
      break;
    case 'projectile':
      add(s.grenade, s.dark);
      add(s.lens, accent, [0, 0, 0.03]).scale.setScalar(0.5);
      break;
    default:
      add(s.unknown, accent);
  }
  return { obj, wheels };
}

/** Categories without an ownership light (map-like objects). */
const NO_ACCENT: ReadonlySet<GadgetCategory> = new Set(['reinforcement', 'barricade']);

interface SpinNode {
  node: THREE.Object3D;
  base: THREE.Quaternion;
  axis: THREE.Vector3;
  radius: number;
}

/** A turning head bone: its bind rotation and its parent's rotation in the model frame. */
interface HeadNode {
  node: THREE.Object3D;
  base: THREE.Quaternion;
  parent: THREE.Quaternion;
}

/** Transform of `node` relative to `root` (bind pose of a loaded template). */
function relMatrix(node: THREE.Object3D, root: THREE.Object3D): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  for (let n: THREE.Object3D | null = node; n && n !== root; n = n.parent) {
    n.updateMatrix();
    m.premultiply(n.matrix);
  }
  return m;
}

const findNode = (root: THREE.Object3D, name: string): THREE.Object3D | undefined =>
  root.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(name)) ?? root.getObjectByName(name);

/**
 * Unit 152: the game's lens of a gadget model (model frame): the lens bone, and the head bone's origin when the
 * lens hangs under a turret head. Undefined when the model has no lens bone.
 */
export function modelLens(template: THREE.Object3D): DeviceLens | undefined {
  const lens = findNode(template, LENS_BONE);
  if (!lens) return undefined;
  const at = (n: THREE.Object3D): [number, number, number] => {
    const p = new THREE.Vector3().setFromMatrixPosition(relMatrix(n, template));
    return [p.x, p.y, p.z];
  };
  const head = findNode(template, TURRET_HEAD_BONE);
  let under = false;
  for (let n: THREE.Object3D | null = lens.parent; n && head; n = n.parent) if (n === head) under = true;
  return under && head ? { lens: at(lens), pivot: at(head) } : { lens: at(lens) };
}

/** Unit 152: registers a loaded model's lens for the device views (once per uid). */
function registerLens(uid: string, template: THREE.Object3D): void {
  if (deviceLens(uid)) return;
  const lens = modelLens(template);
  if (lens) registerDeviceLens(uid, lens);
}

/** Unit 152: the turret head bone of a model instance (Evil Eye), with its bind rotations. */
function headNode(inst: THREE.Object3D): HeadNode | undefined {
  const node = findNode(inst, TURRET_HEAD_BONE);
  if (!node?.parent) return undefined;
  const parent = new THREE.Quaternion();
  relMatrix(node.parent, inst).decompose(TMP_V, parent, TMP_V2);
  return { node, base: node.quaternion.clone(), parent };
}

/** A model instance under a posed group: spin nodes resolved, optional ownership light. */
function attachModel(
  obj: THREE.Group,
  model: GadgetModel,
  accent: THREE.Material | null,
): { inst: THREE.Object3D; spins: SpinNode[] } {
  // unit 105: a copy of the model with its static parts merged per material (a reinforcement: 110 draws → 2)
  const merged = mergedDeviceSource(model.template, {
    skinned: model.asset.model.skinned,
    // unit 152: a turret head turns, so its subtree stays out of the static merge
    spinNodes: [...(model.asset.model.spin?.map((s) => s.node) ?? []), TURRET_HEAD_BONE],
  });
  const inst = merged ? merged.clone(true) : instantiateGadget(model);
  prepareDeviceInstance(inst);
  inst.name = 'model';
  const spins: SpinNode[] = [];
  for (const sp of model.asset.model.spin ?? []) {
    const node =
      inst.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(sp.node)) ?? inst.getObjectByName(sp.node);
    if (!node) continue;
    spins.push({
      node,
      base: node.quaternion.clone(),
      axis: new THREE.Vector3(sp.axis[0], sp.axis[1], sp.axis[2]).normalize(),
      radius: Math.max(0.01, sp.radius),
    });
  }
  obj.add(inst);
  const cat = model.asset.info.category;
  if (accent && !NO_ACCENT.has(cat)) {
    const b = model.asset.model.bounds;
    const led = new THREE.Mesh(getShared().led, accent);
    led.name = 'team-light';
    led.position.set((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.max[2] + 0.004);
    obj.add(led);
  }
  return { inst, spins };
}

interface Item {
  kind: DeviceKind;
  uid?: string;
  obj: THREE.Group;
  accent: THREE.MeshStandardMaterial;
  proxy?: THREE.Group;
  wheels: THREE.Mesh[];
  model?: THREE.Object3D;
  spins: SpinNode[];
  /** Unit 152: the turret head that turns with the look angles. */
  head?: HeadNode;
  /** Map prop already drawn by the map scene. */
  mapProp: boolean;
  last?: Vec3;
  /** Signed distance rolled (m). */
  rolled: number;
  seen: boolean;
  /** Unit 152: how the device is looked through (which head rotation applies). */
  view: DeviceViewKind;
  /** Unit 152: the head's current turn from its bind pose (rad), for the test hook. */
  headTurn?: number;
}

function newAccent(c: THREE.Color): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: c, emissive: c, emissiveIntensity: 1.4, roughness: 0.4 });
}

/**
 * Unit 93: an ownership light as a device draws it (shared LED geometry, an accent material), never drawn:
 * the equipment prefetch compiles its program before the first device appears (characters/equipment.ts).
 */
export function accentProbe(): { root: THREE.Object3D; dispose: () => void } {
  const accent = newAccent(new THREE.Color(1, 1, 1));
  const led = new THREE.Mesh(getShared().led, accent);
  led.name = 'team-light';
  const root = new THREE.Group();
  root.add(led);
  return { root, dispose: () => accent.dispose() };
}

// ── barricades ──

interface Barricade {
  entityId: U64;
  uid?: U64;
  pos: Vec3;
  q?: Quat;
  despawn?: number;
  /** `destruction` break / repair times of this entity, in time order. */
  events: { t: number; broken: boolean }[];
  obj: THREE.Group;
  model?: THREE.Object3D;
  /** Destruction system override: true hidden, false shown, undefined = follow the replay. */
  override?: boolean;
}

/** Public view of a barricade for the destruction system (unit 35). */
export interface BarricadeState {
  entityId: U64;
  assetUid?: U64;
  /** Entity root, replay frame. */
  pos: Vec3;
  /** Rotation, when the replay decoder provides it (`misc.data.qx..qw`). */
  q?: Quat;
  /** Replay despawn / park time (the barricade is gone after it). */
  despawn?: number;
  /** Intact at time `t` by the replay alone (despawn + destruction break / repair events). */
  intactAt(t: number): boolean;
  /** Currently drawn (model loaded, oriented, intact, not hidden). */
  visible: boolean;
  /** The posed group in the world (replay frame), null until drawn. */
  object: THREE.Object3D | null;
}

let active: DeviceProxies | null = null;

/**
 * Barricade access for the destruction system (unit 35): list / look up by replay entity id, and hide or
 * show one (`setHidden(id, undefined)` returns it to the replay's own state).
 */
export const barricades = {
  list(): BarricadeState[] {
    return active ? active.barricadeStates() : [];
  },
  get(entityId: U64): BarricadeState | undefined {
    return active?.barricadeState(entityId);
  },
  /**
   * The drawn model of barricade `entityId` (visible, model loaded), else null: what `get(id)` gives as
   * `visible && object`, without building its state. Raycasts ask this for every barricade on every ray (unit 104).
   */
  drawn(entityId: U64): THREE.Object3D | null {
    return active?.barricadeDrawn(entityId) ?? null;
  },
  setHidden(entityId: U64, hidden: boolean | undefined): void {
    active?.setBarricadeHidden(entityId, hidden);
  },
};

function barricadeState(b: Barricade): BarricadeState {
  return {
    entityId: b.entityId,
    assetUid: b.uid,
    pos: b.pos,
    q: b.q,
    despawn: b.despawn,
    intactAt: (t: number) => intactAt(b, t),
    visible: b.obj.visible,
    object: b.model ? b.obj : null,
  };
}

function intactAt(b: Barricade, t: number): boolean {
  if (b.despawn !== undefined && t >= b.despawn) return false;
  let intact = true;
  for (const e of b.events) {
    if (e.t > t) break;
    intact = !e.broken;
  }
  return intact;
}

function num(v: number | string | undefined): number | undefined {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

/** Barricades of a round from `misc` (pooled copies parked far below the map are skipped). */
function roundBarricades(round: RoundData): Barricade[] {
  const out: Barricade[] = [];
  const seen = new Set<string>();
  for (const m of round.misc ?? []) {
    if (m.kind !== 'barricade' || !m.pos || !m.entityId || seen.has(m.entityId)) continue;
    if (m.pos[2] < -50) continue;
    seen.add(m.entityId);
    const d = m.data ?? {};
    const qx = num(d.qx);
    const qy = num(d.qy);
    const qz = num(d.qz);
    const qw = num(d.qw);
    const q: Quat | undefined =
      qx !== undefined && qy !== undefined && qz !== undefined && qw !== undefined
        ? [qx, qy, qz, qw]
        : undefined;
    const obj = new THREE.Group();
    obj.name = `barricade-${m.entityId}`;
    obj.visible = false;
    obj.position.set(m.pos[0], m.pos[1], m.pos[2]);
    if (q) obj.quaternion.set(q[0], q[1], q[2], q[3]).normalize();
    out.push({
      entityId: m.entityId,
      uid: m.assetUid,
      pos: m.pos,
      q,
      despawn: num(d.despawn),
      events: [],
      obj,
    });
  }
  const byId = new Map(out.map((b) => [b.entityId, b]));
  for (const e of round.events ?? []) {
    if (e.kind !== 'destruction' || !e.entityId) continue;
    const b = byId.get(e.entityId);
    if (!b) continue;
    if (e.action === 'break') b.events.push({ t: e.t, broken: true });
    else if (e.action === 'repair') b.events.push({ t: e.t, broken: false });
  }
  for (const b of out) b.events.sort((x, y) => x.t - y.t);
  return out;
}

type TrackInfo = { uid?: string; gadget?: string };

export class DeviceProxies {
  readonly group = new THREE.Group();
  private items = new Map<string, Item>();
  private round: RoundData | null = null;
  private tracks = new Map<string, TrackInfo>();
  /** Unit 152: look samples per device entity (who looked through it, which way). */
  private looks = new Map<string, DeviceLookTrack>();
  private bars: Barricade[] = [];
  private readonly barGroup = new THREE.Group();
  private gen = 0;
  private offHook: () => void;
  /**
   * Unit 46: compile a loaded gadget model's programs ahead (the round's devices are known when it loads), so
   * a gadget's first deployment mid-round does not build its lit programs then (../engine/warmFlags.ts).
   */
  warm: ((template: THREE.Object3D) => void) | null = null;

  constructor() {
    this.group.name = 'devices';
    this.barGroup.name = 'barricades';
    this.group.add(this.barGroup);
    active = this;
    this.offHook = registerTestHook('devices', () => this.stats());
  }

  get count(): number {
    let n = 0;
    for (const it of this.items.values()) if (it.obj.visible) n++;
    return n;
  }

  /** Per-round tables (device → spawn resource) and the round's barricades; models requested once. */
  private syncRound(): void {
    const round = usePlayback.getState().round;
    if (round === this.round) return;
    this.clearBarricades();
    for (const id of [...this.items.keys()]) this.remove(id);
    this.round = round;
    this.tracks.clear();
    this.looks.clear();
    const gen = ++this.gen;
    if (!round) return;
    this.looks = deviceLookTimeline(round);
    for (const d of round.devices ?? []) {
      const uid = (d as DeviceTrack & { assetUid?: U64 }).assetUid;
      this.tracks.set(d.entityId, { uid: uid && uid !== '0' ? uid : undefined, gadget: d.gadget });
    }
    this.bars = roundBarricades(round);
    for (const b of this.bars) this.barGroup.add(b.obj);
    const uids = new Set<string>();
    for (const t of this.tracks.values()) if (t.uid) uids.add(t.uid);
    for (const b of this.bars) if (b.uid && b.q) uids.add(b.uid);
    if (!uids.size) return;
    void loadGadgets([...uids]).then((assets) => {
      if (gen !== this.gen) return;
      for (const [u, a] of Object.entries(assets)) {
        if (!a?.model) continue;
        void gadgetModel(u).then((m) => {
          // unit 152: the game's lens for the device views, as soon as the model is in (before any instance)
          if (m && gen === this.gen) registerLens(u, m.template);
          // unit 93: the equipment prefetch compiles the round's templates once the map's lighting is in
          if (m && gen === this.gen && warmFlags.gadgets && !warmFlags.equipment) this.warm?.(m.template);
        });
      }
    });
  }

  update(
    devices: readonly DeviceSnapshot[],
    colorOf: (owner: number | undefined) => THREE.Color,
    hideEntity: string | undefined,
  ): void {
    this.syncRound();
    const now = playbackClock.getTime();
    for (const it of this.items.values()) it.seen = false;
    for (const d of devices) {
      let it = this.items.get(d.entityId);
      if (!it || it.kind !== d.kind) {
        if (it) this.remove(d.entityId);
        it = this.create(d, colorOf(d.owner));
        this.items.set(d.entityId, it);
        this.group.add(it.obj);
      }
      it.seen = true;
      if (!it.model && it.uid) this.upgrade(it);
      it.obj.visible = d.active && d.entityId !== hideEntity && !it.mapProp;
      const c = colorOf(d.owner);
      if (!it.accent.color.equals(c)) {
        it.accent.color.copy(c);
        it.accent.emissive.copy(c);
      }
      if (it.last) {
        const dx = d.pos[0] - it.last[0];
        const dy = d.pos[1] - it.last[1];
        const moved = Math.hypot(dx, dy);
        // forward = model +Y in the replay frame; a seek (big jump) does not spin
        if (moved < 2 && moved > 1e-5) {
          const fwd = new THREE.Vector3(0, 1, 0).applyQuaternion(it.obj.quaternion);
          it.rolled += fwd.x * dx + fwd.y * dy >= 0 ? moved : -moved;
        }
      }
      it.obj.position.set(d.pos[0], d.pos[1], d.pos[2]);
      if (d.q) it.obj.quaternion.set(d.q[0], d.q[1], d.q[2], d.q[3]);
      if (it.head) this.turnHead(it, d, now);
      if (it.wheels.length || it.spins.length) {
        it.last = [d.pos[0], d.pos[1], d.pos[2]];
        for (const w of it.wheels) w.rotation.x = it.rolled / 0.062;
        for (const s of it.spins) {
          s.node.quaternion.copy(s.base).multiply(TMP_Q.setFromAxisAngle(s.axis, it.rolled / s.radius));
        }
      }
    }
    for (const [id, it] of this.items) if (!it.seen) this.remove(id);
    this.updateBarricades();
  }

  private create(d: DeviceSnapshot, color: THREE.Color): Item {
    const info = this.tracks.get(d.entityId);
    const accent = newAccent(color);
    const obj = new THREE.Group();
    obj.name = `device-${d.kind}`;
    obj.userData.entityId = d.entityId; // destruction (reinforcement breaches) finds the model by entity
    const it: Item = {
      kind: d.kind,
      uid: info?.uid,
      obj,
      accent,
      wheels: [],
      spins: [],
      mapProp: !info?.uid && info?.gadget === 'security_camera',
      rolled: 0,
      seen: true,
      view: 'other',
    };
    it.view =
      d.kind === 'drone'
        ? 'drone'
        : d.kind === 'blackEye'
          ? 'blackEye'
          : d.kind === 'camera'
            ? info?.gadget === 'security_camera'
              ? 'security'
              : 'gadgetCamera'
            : 'other';
    if (it.uid) this.upgrade(it);
    if (!it.model) {
      const p = buildProxy(d.kind, accent);
      it.proxy = p.obj;
      it.wheels = p.wheels;
      obj.add(p.obj);
    }
    return it;
  }

  /**
   * Unit 152: the turret head at time t, turned by the device's held look angles (as the device view turns),
   * in the model frame: bone = parent⁻¹ · delta · parent · bind.
   */
  private turnHead(it: Item, d: DeviceSnapshot, t: number): void {
    const h = it.head;
    if (!h) return;
    const look = deviceViewFlags.heads ? deviceLookAt(this.looks.get(d.entityId), t) : undefined;
    if (!look) {
      h.node.quaternion.copy(h.base);
      it.headTurn = 0;
      return;
    }
    const m = it.obj.quaternion; // the drawn mount (a snapshot without a rotation keeps the last one)
    const dq = headDelta(it.view, [m.x, m.y, m.z, m.w], look);
    TMP_Q.set(dq[0], dq[1], dq[2], dq[3]);
    it.headTurn = 2 * Math.acos(Math.min(1, Math.abs(TMP_Q.w)));
    h.node.quaternion.copy(h.parent).invert().multiply(TMP_Q).multiply(h.parent).multiply(h.base);
  }

  /** Swap the proxy for the real model once it has loaded. */
  private upgrade(it: Item): void {
    const m = it.uid ? readyGadgetModel(it.uid) : null;
    if (!m) {
      if (m === null) {
        // unit 124: once, when the uid is given up on (the proxy stays for good)
        if (it.uid)
          recordFallback(
            'equipment',
            `${it.kind} ${it.uid}`,
            'procedural proxy',
            gadgetError(it.uid) ?? 'the gadget has no model in this build',
          );
        it.uid = undefined; // no model for this uid: proxy for good
      }
      return;
    }
    if (it.proxy) {
      it.obj.remove(it.proxy);
      it.proxy = undefined;
      it.wheels = [];
    }
    const a = attachModel(it.obj, m, it.accent);
    it.model = a.inst;
    it.spins = a.spins;
    if (it.uid) registerLens(it.uid, m.template);
    // unit 152: the turret head for the world view
    it.head = it.view === 'gadgetCamera' || it.view === 'blackEye' ? headNode(a.inst) : undefined;
  }

  private updateBarricades(): void {
    if (!this.bars.length) return;
    const t = playbackClock.getTime();
    for (const b of this.bars) {
      if (!b.model && b.q && b.uid) {
        const m = readyGadgetModel(b.uid);
        if (m) b.model = attachModel(b.obj, m, null).inst;
      }
      const replay = intactAt(b, t);
      b.obj.visible = !!b.model && (b.override !== undefined ? !b.override : replay);
    }
  }

  barricadeStates(): BarricadeState[] {
    return this.bars.map(barricadeState);
  }

  private barricade(entityId: U64): Barricade | undefined {
    for (const b of this.bars) if (b.entityId === entityId) return b;
    return undefined;
  }

  barricadeState(entityId: U64): BarricadeState | undefined {
    const b = this.barricade(entityId);
    return b && barricadeState(b);
  }

  barricadeDrawn(entityId: U64): THREE.Object3D | null {
    const b = this.barricade(entityId);
    return b?.obj.visible && b.model ? b.obj : null;
  }

  setBarricadeHidden(entityId: U64, hidden: boolean | undefined): void {
    const b = this.bars.find((x) => x.entityId === entityId);
    if (!b) return;
    b.override = hidden;
    b.obj.visible = !!b.model && (hidden !== undefined ? !hidden : intactAt(b, playbackClock.getTime()));
  }

  private clearBarricades(): void {
    for (const b of this.bars) this.barGroup.remove(b.obj);
    this.bars = [];
  }

  private remove(id: string) {
    const it = this.items.get(id);
    if (!it) return;
    this.group.remove(it.obj);
    it.accent.dispose();
    this.items.delete(id);
  }

  private stats() {
    let models = 0;
    let proxies = 0;
    let visible = 0;
    for (const it of this.items.values()) {
      if (it.model) models++;
      else if (it.proxy) proxies++;
      if (it.obj.visible) visible++;
    }
    const bars = this.bars;
    return {
      devices: this.items.size,
      visible,
      models,
      proxies,
      mapProps: [...this.items.values()].filter((it) => it.mapProp).length,
      barricades: bars.length,
      barricadesOriented: bars.filter((b) => b.q).length,
      barricadesModel: bars.filter((b) => b.model).length,
      barricadesVisible: bars.filter((b) => b.obj.visible).length,
      /** Per device kind: [with a model, total]. */
      kinds: kinds(this.items.values()),
      /** Current devices / barricades (e2e camera targets). */
      list: [...this.items].map(([id, it]) => ({
        entityId: id,
        kind: it.kind,
        uid: it.uid,
        name: it.uid ? gadgetInfo(it.uid)?.name : undefined,
        model: !!it.model,
        visible: it.obj.visible,
        /** Unit 152: a turning head, and its turn from the bind pose (deg). */
        head: it.head ? +(((it.headTurn ?? 0) * 180) / Math.PI).toFixed(2) : undefined,
        pos: it.obj.position.toArray(),
        center: centerOf(it.obj, this.group),
      })),
      barricadeList: bars.map((b) => ({
        entityId: b.entityId,
        uid: b.uid,
        model: !!b.model,
        visible: b.obj.visible,
        pos: b.pos,
        oriented: !!b.q,
        center: centerOf(b.obj, this.group),
      })),
    };
  }

  clear(): void {
    for (const id of [...this.items.keys()]) this.remove(id);
    this.clearBarricades();
    this.round = null;
    this.gen++;
  }

  dispose(): void {
    this.clear();
    this.offHook();
    if (active === this) active = null;
    if (shared) {
      for (const v of Object.values(shared)) (v as THREE.BufferGeometry | THREE.Material).dispose();
      shared = null;
    }
    clearGadgetCache();
    clearDeviceLenses();
  }
}

const TMP_Q = new THREE.Quaternion();
const TMP_V = new THREE.Vector3();
const TMP_V2 = new THREE.Vector3();

function kinds(items: Iterable<Item>): Record<string, [number, number]> {
  const out: Record<string, [number, number]> = {};
  for (const it of items) {
    const k = out[it.kind] ?? [0, 0];
    out[it.kind] = k;
    if (it.model) k[0]++;
    k[1]++;
  }
  return out;
}

/** Bounds centre of a drawn object in the replay frame (`frame` = the devices group); e2e camera targets. */
function centerOf(o: THREE.Object3D, frame: THREE.Object3D): number[] | undefined {
  const box = new THREE.Box3().setFromObject(o);
  return box.isEmpty() ? undefined : frame.worldToLocal(box.getCenter(new THREE.Vector3())).toArray();
}
