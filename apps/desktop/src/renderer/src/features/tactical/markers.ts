/**
 * Top-down marker layer (replay frame, child of ctx.world): per player an operator disc, a follow /
 * DBNO ring, a view-FOV cone, a short fading trail and a death X; drones, cameras and projectiles; the
 * defuser. Markers on another floor than the viewed one are dimmed. Everything is drawn without depth
 * test on top of the map and kept below the clip plane so the floor clip never removes it.
 *
 * The same layer serves the overhead view and the minimap render target: callers pass a `MarkerView`
 * (floor, clip height, metres per pixel) before each render.
 */
import {
  type AssetManifest,
  clamp,
  type DeviceKind,
  type FloorInfo,
  type FloorKey,
  type RoundData,
  type SceneSnapshot,
  type TeamIndex,
} from '@r6/shared';
import * as THREE from 'three';
import { floorAt } from './floors';
import {
  cameraTexture,
  deathTexture,
  defuserTexture,
  discTexture,
  dotTexture,
  drawDisc,
  droneTexture,
  loadImage,
  operatorLabels,
  ringTexture,
} from './icons';
import {
  buildFan,
  buildRibbon,
  deathMarks,
  deviceTeam,
  floorDim,
  horizontalFov,
  markerZ,
  mountHeight,
  ribbonIndices,
  sampleTrail,
  writeFanRim,
  yawOf,
} from './transforms';

export interface MarkerView {
  floors: FloorInfo[];
  /** Viewed floor (markers elsewhere are dimmed). */
  floor: FloorKey | undefined;
  /** Clip height (replay z); markers stay just below it. */
  clipZ: number;
  /** Metres per CSS pixel of the target being rendered. */
  mpp: number;
  followed: number;
  /** Operator disc diameter in CSS px. */
  iconPx: number;
  /** View cone length in CSS px (clamped to 2.5–14 m). */
  conePx: number;
  /** View cone opacity for non-followed players. */
  coneAlpha: number;
  trails: boolean;
  /** Vertical FOV (deg) used for the view cones. */
  fovDeg: number;
}

export interface MarkerInput {
  round: RoundData | null;
  snapshot: SceneSnapshot | null;
  time: number;
}

export const TRAIL_SECONDS = 5;
export const TRAIL_STEP = 0.1;
const TRAIL_POINTS = Math.floor(TRAIL_SECONDS / TRAIL_STEP) + 1;
const FAN_SEGMENTS = 18;
const MUTED = '#B0BAC6';
const ACCENT = '#FF3D2C';

const ORDER = {
  trail: 20,
  cone: 21,
  death: 24,
  device: 25,
  ring: 29,
  icon: 30,
  followedRing: 31,
  followedIcon: 32,
  /** Above the icons: the planter / defuser usually stands on it. */
  defuser: 33,
} as const;

/** Defuser badge size (× icon) and its screen-space offset to the icon's upper right. */
const DEFUSER_SCALE = 0.62;
const DEFUSER_CENTER = 0.5 - 0.42 / DEFUSER_SCALE;

function spriteMat(map: THREE.Texture): THREE.SpriteMaterial {
  return new THREE.SpriteMaterial({
    map,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    // the minimap draws the marker group as its own render root (scene.fog undefined there)
    fog: false,
  });
}

function overlayMat(color: string, opacity = 1): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color: new THREE.Color(color),
    vertexColors: true,
    transparent: true,
    opacity,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    fog: false,
    side: THREE.DoubleSide,
  });
}

function rgbaAttr(alphas: Float32Array): THREE.BufferAttribute {
  const c = new Float32Array(alphas.length * 4);
  for (let i = 0; i < alphas.length; i++) {
    c[i * 4] = 1;
    c[i * 4 + 1] = 1;
    c[i * 4 + 2] = 1;
    c[i * 4 + 3] = alphas[i];
  }
  return new THREE.BufferAttribute(c, 4);
}

/** A unit-radius view cone (+Y forward); its rim is rewritten in place when the angle changes. */
class Cone {
  readonly mesh: THREE.Mesh;
  private angle: number;
  private posAttr: THREE.BufferAttribute;
  constructor(color: string, opacity: number, angle = Math.PI / 2) {
    const f = buildFan(angle, FAN_SEGMENTS, 0.55);
    this.angle = angle;
    const g = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(f.positions, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', rgbaAttr(f.alphas));
    g.setIndex(new THREE.BufferAttribute(f.indices, 1));
    this.mesh = new THREE.Mesh(g, overlayMat(color, opacity));
    this.mesh.renderOrder = ORDER.cone;
    this.mesh.frustumCulled = false;
    this.mesh.raycast = () => undefined;
  }
  setAngle(angle: number) {
    if (Math.abs(angle - this.angle) < 0.02) return;
    this.angle = angle;
    writeFanRim(this.posAttr.array as Float32Array, angle, FAN_SEGMENTS);
    this.posAttr.needsUpdate = true;
  }
  place(x: number, y: number, z: number, yaw: number, length: number) {
    this.mesh.position.set(x, y, z);
    this.mesh.rotation.set(0, 0, yaw);
    this.mesh.scale.set(length, length, 1);
  }
  dispose() {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

class Trail {
  readonly mesh: THREE.Mesh;
  private pts = new Float32Array(TRAIL_POINTS * 3);
  private pos = new Float32Array(TRAIL_POINTS * 2 * 3);
  private alphas = new Float32Array(TRAIL_POINTS * 2);
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  constructor(color: string) {
    const g = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr = rgbaAttr(this.alphas);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', this.colAttr);
    g.setIndex(new THREE.BufferAttribute(ribbonIndices(TRAIL_POINTS), 1));
    g.setDrawRange(0, 0);
    this.mesh = new THREE.Mesh(g, overlayMat(color));
    this.mesh.renderOrder = ORDER.trail;
    this.mesh.frustumCulled = false;
    this.mesh.raycast = () => undefined;
  }
  update(round: RoundData, index: number, t: number, z: number, halfWidth: number): number {
    const n = sampleTrail(
      round.tracks[index],
      t,
      { seconds: TRAIL_SECONDS, step: TRAIL_STEP, maxJump: 4 },
      this.pts,
    );
    const count = buildRibbon(this.pts, n, halfWidth, z, 0.75, this.pos, this.alphas);
    const col = this.colAttr.array as Float32Array;
    for (let i = 0; i < n * 2; i++) col[i * 4 + 3] = this.alphas[i];
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.mesh.geometry.setDrawRange(0, count);
    return n;
  }
  dispose() {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

interface PlayerMarker {
  icon: THREE.Sprite;
  disc: THREE.Texture;
  ring: THREE.Sprite;
  cone: Cone;
  trail: Trail;
  death: THREE.Sprite;
  floor?: FloorKey;
  deathFloor?: FloorKey;
}

interface DeviceMarker {
  sprite: THREE.Sprite;
  ring: THREE.Sprite;
  cone: Cone;
  key: string;
  floor?: FloorKey;
  seen: boolean;
}

/** Live marker positions (replay XY) of the last update, for tests and the minimap overlay. */
export interface MarkerDebug {
  players: { index: number; visible: boolean; x: number; y: number; dim: number; yaw: number }[];
  deaths: { index: number; x: number; y: number }[];
  devices: number;
  defuser: boolean;
}

/**
 * Unit 111: a round change builds the markers after its frame (`engine.experiment({ markerDefer })`), not in the
 * round listeners' task; until then the layer still holds the old round and draws nothing for the new one.
 */
export const markerBuildFlags = { defer: true };

export class MarkerLayer {
  readonly group = new THREE.Group();
  private players: PlayerMarker[] = [];
  private devices = new Map<string, DeviceMarker>();
  private textures = new Map<string, THREE.Texture>();
  private ringTex = ringTexture();
  private defuser: THREE.Sprite;
  private round: RoundData | null = null;
  private colors: [string, string] = ['#2499FF', '#F58223'];
  private manifest: AssetManifest | null = null;
  private loadGen = 0;
  debug: MarkerDebug = { players: [], deaths: [], devices: 0, defuser: false };

  constructor() {
    this.group.name = 'tactical-markers';
    this.group.visible = false;
    this.defuser = new THREE.Sprite(spriteMat(this.cached('defuser', () => defuserTexture())));
    this.defuser.renderOrder = ORDER.defuser;
    this.defuser.center.set(DEFUSER_CENTER, DEFUSER_CENTER);
    this.defuser.visible = false;
    this.group.add(this.defuser);
  }

  private cached(key: string, make: () => THREE.Texture): THREE.Texture {
    let t = this.textures.get(key);
    if (!t) {
      t = make();
      this.textures.set(key, t);
    }
    return t;
  }

  private teamColor(team: TeamIndex | undefined): string {
    return team === undefined ? MUTED : this.colors[team];
  }

  /** (Re)build per-player markers for a round and team colours. */
  build(round: RoundData | null, colors: [string, string]): void {
    this.clearPlayers();
    this.round = round;
    this.colors = [...colors];
    if (!round) return;
    const labels = operatorLabels(round.players.map((p) => p.operator.name ?? p.operator.key));
    for (const p of round.players) {
      const color = this.teamColor(p.teamIndex);
      const disc = discTexture({ label: labels[p.index] ?? '?', color });
      const icon = new THREE.Sprite(spriteMat(disc));
      icon.renderOrder = ORDER.icon;
      const ring = new THREE.Sprite(spriteMat(this.ringTex));
      ring.renderOrder = ORDER.ring;
      const death = new THREE.Sprite(spriteMat(this.cached(`death:${color}`, () => deathTexture(color))));
      death.renderOrder = ORDER.death;
      const cone = new Cone(color, 0.9);
      const trail = new Trail(color);
      for (const o of [icon, ring, death]) {
        o.visible = false;
        o.raycast = () => undefined;
      }
      cone.mesh.visible = false;
      trail.mesh.visible = false;
      this.group.add(trail.mesh, cone.mesh, death, ring, icon);
      this.players[p.index] = { icon, disc, ring, cone, trail, death };
    }
    this.applyIcons();
  }

  /** Team colours changed: rebuild textures. */
  setColors(colors: [string, string]): void {
    if (colors[0] === this.colors[0] && colors[1] === this.colors[1]) return;
    this.build(this.round, colors);
    for (const d of this.devices.values()) d.key = '';
  }

  /** Asset manifest (extracted operator icons) arrived. */
  setManifest(manifest: AssetManifest | null): void {
    this.manifest = manifest;
    this.applyIcons();
  }

  private applyIcons(): void {
    const round = this.round;
    const manifest = this.manifest;
    if (!round || !manifest) return;
    const gen = ++this.loadGen;
    for (const p of round.players) {
      const uid = p.operator.roleImageUid;
      const tiers = uid ? manifest.operators[uid]?.tiers : undefined;
      const tier = tiers?.find((x) => x.w >= 64) ?? tiers?.[tiers.length - 1];
      if (!tier) continue;
      void loadImage(tier.url).then((img) => {
        const m = this.players[p.index];
        if (!img || gen !== this.loadGen || !m) return;
        drawDisc(m.disc, { label: '', color: this.teamColor(p.teamIndex), image: img });
      });
    }
  }

  private clearPlayers(): void {
    for (const m of this.players) {
      if (!m) continue;
      this.group.remove(m.icon, m.ring, m.death, m.cone.mesh, m.trail.mesh);
      m.icon.material.dispose();
      m.ring.material.dispose();
      m.death.material.dispose();
      m.disc.dispose();
      m.cone.dispose();
      m.trail.dispose();
    }
    this.players = [];
    for (const d of this.devices.values()) this.disposeDevice(d);
    this.devices.clear();
  }

  private disposeDevice(d: DeviceMarker): void {
    this.group.remove(d.sprite, d.ring, d.cone.mesh);
    d.sprite.material.dispose();
    d.ring.material.dispose();
    d.cone.dispose();
  }

  private deviceTexture(kind: DeviceKind, color: string): { tex: THREE.Texture; px: number } | null {
    switch (kind) {
      case 'drone':
        return { tex: this.cached(`drone:${color}`, () => droneTexture(color)), px: 16 };
      case 'camera':
      case 'blackEye':
        return { tex: this.cached(`camera:${color}`, () => cameraTexture(color)), px: 16 };
      case 'projectile':
        return { tex: this.cached('dot', () => dotTexture()), px: 8 };
      default:
        return null;
    }
  }

  /** Position and style every marker for one render (overhead or minimap). */
  update(input: MarkerInput, view: MarkerView): void {
    const { round, snapshot: snap } = input;
    if (!round || !snap || round !== this.round) {
      this.group.visible = false;
      return;
    }
    this.group.visible = true;
    const px = view.mpp;
    const iconSize = view.iconPx * px;
    const coneLen = clamp(view.conePx * px, 2.5, 14);
    const trailHw = Math.max(0.05, 1.6 * px);
    const deaths = deathMarks(round);
    const dbg: MarkerDebug = { players: [], deaths: [], devices: 0, defuser: false };

    for (const p of snap.players) {
      const m = this.players[p.index];
      if (!m) continue;
      const followed = p.index === view.followed;
      m.floor = floorAt(view.floors, p.pos[2], m.floor);
      const dim = floorDim(m.floor, view.floor);
      const z = markerZ(p.pos[2], view.clipZ);
      const live = p.present && p.alive;
      const yaw = yawOf(p.viewQ);
      // icon
      m.icon.visible = live;
      if (live) {
        const s = iconSize * (followed ? 1.25 : 1) * (dim < 1 ? 0.8 : 1);
        m.icon.position.set(p.pos[0], p.pos[1], z);
        m.icon.scale.set(s, s, 1);
        m.icon.material.opacity = dim * (p.dbno ? 0.7 : 1);
        m.icon.renderOrder = followed ? ORDER.followedIcon : ORDER.icon;
      }
      // ring: followed (white) or down-but-not-out (accent)
      m.ring.visible = live && (followed || p.dbno);
      if (m.ring.visible) {
        const s = iconSize * (followed ? 1.25 : 1) * (dim < 1 ? 0.8 : 1) * 1.32;
        m.ring.position.set(p.pos[0], p.pos[1], z);
        m.ring.scale.set(s, s, 1);
        m.ring.material.color.set(p.dbno ? ACCENT : '#ffffff');
        m.ring.material.opacity = dim;
        m.ring.renderOrder = followed ? ORDER.followedRing : ORDER.ring;
      }
      // view cone (hidden while the player looks through a device: the device gets the cone)
      m.cone.mesh.visible = live && !p.viewing;
      if (m.cone.mesh.visible) {
        m.cone.setAngle(horizontalFov(view.fovDeg / Math.max(1, p.zoom || 1)));
        m.cone.place(p.pos[0], p.pos[1], z, yaw, coneLen * (followed ? 1.2 : 1));
        (m.cone.mesh.material as THREE.MeshBasicMaterial).opacity = dim * (followed ? 1 : view.coneAlpha);
      }
      // trail
      m.trail.mesh.visible = view.trails && live;
      if (m.trail.mesh.visible) {
        const n = m.trail.update(round, p.index, input.time, z - 0.01, trailHw);
        (m.trail.mesh.material as THREE.MeshBasicMaterial).opacity = dim;
        m.trail.mesh.visible = n > 1;
      }
      // death X
      const dm = !p.alive ? deaths.get(p.index) : undefined;
      m.death.visible = !!dm && input.time >= dm.t;
      if (dm && m.death.visible) {
        m.deathFloor = floorAt(view.floors, dm.pos[2], m.deathFloor);
        const ddim = floorDim(m.deathFloor, view.floor);
        const s = iconSize * 0.75 * (ddim < 1 ? 0.8 : 1);
        m.death.position.set(dm.pos[0], dm.pos[1], markerZ(dm.pos[2], view.clipZ));
        m.death.scale.set(s, s, 1);
        m.death.material.opacity = ddim * 0.9;
        dbg.deaths.push({ index: p.index, x: dm.pos[0], y: dm.pos[1] });
      }
      dbg.players.push({ index: p.index, visible: live, x: p.pos[0], y: p.pos[1], dim, yaw });
    }

    // devices
    for (const d of this.devices.values()) d.seen = false;
    const fovCam = horizontalFov(view.fovDeg);
    for (const d of snap.devices) {
      const team = deviceTeam(round, d);
      const color = this.teamColor(team);
      const style = this.deviceTexture(d.kind, color);
      if (!style) continue;
      let dm = this.devices.get(d.entityId);
      if (!dm) {
        const sprite = new THREE.Sprite(spriteMat(style.tex));
        sprite.renderOrder = ORDER.device;
        sprite.raycast = () => undefined;
        const ring = new THREE.Sprite(spriteMat(this.ringTex));
        ring.renderOrder = ORDER.device;
        ring.raycast = () => undefined;
        const cone = new Cone(color, 0.7);
        dm = { sprite, ring, cone, key: '', seen: false };
        this.group.add(cone.mesh, sprite, ring);
        this.devices.set(d.entityId, dm);
      }
      const key = `${d.kind}:${color}`;
      if (dm.key !== key) {
        dm.key = key;
        dm.sprite.material.map = style.tex;
        dm.sprite.material.needsUpdate = true;
        (dm.cone.mesh.material as THREE.MeshBasicMaterial).color.set(color);
      }
      dm.seen = true;
      dm.floor = floorAt(view.floors, d.pos[2] - mountHeight(d.kind), dm.floor);
      const dim = floorDim(dm.floor, view.floor);
      const z = markerZ(d.pos[2], view.clipZ);
      const s = style.px * px * (dim < 1 ? 0.85 : 1);
      dm.sprite.visible = true;
      dm.sprite.position.set(d.pos[0], d.pos[1], z);
      dm.sprite.scale.set(s, s, 1);
      dm.sprite.material.opacity = dim;
      // dead defenders keep watching cameras, so viewers need not be alive
      const viewers = snap.players.filter((p) => p.viewing === d.entityId);
      const byFollowed = viewers.some((p) => p.index === view.followed);
      dm.ring.visible = byFollowed;
      if (byFollowed) {
        dm.ring.position.set(d.pos[0], d.pos[1], z);
        dm.ring.scale.set(s * 1.6, s * 1.6, 1);
        dm.ring.material.opacity = dim;
      }
      dm.cone.mesh.visible = viewers.length > 0 && !!d.q;
      if (dm.cone.mesh.visible && d.q) {
        dm.cone.setAngle(fovCam);
        dm.cone.place(d.pos[0], d.pos[1], z, yawOf(d.q), coneLen * 0.9);
        (dm.cone.mesh.material as THREE.MeshBasicMaterial).opacity = dim * 0.8;
      }
      dbg.devices++;
    }
    for (const [id, d] of this.devices) {
      if (d.seen) continue;
      // keep the pool small: drop devices that are gone
      this.disposeDevice(d);
      this.devices.delete(id);
    }

    // defuser
    const df = snap.defuser;
    const showDefuser =
      !!df.pos &&
      (df.state === 'planting' ||
        df.state === 'planted' ||
        df.state === 'defusing' ||
        df.state === 'defused');
    this.defuser.visible = showDefuser;
    if (showDefuser && df.pos) {
      const dfFloor = floorAt(view.floors, df.pos[2]);
      const dim = floorDim(dfFloor, view.floor);
      const armed = df.state === 'planted' || df.state === 'defusing';
      const pulse = armed ? 1 + 0.12 * Math.sin(input.time * 6) : 1;
      const s = iconSize * DEFUSER_SCALE * pulse;
      this.defuser.position.set(df.pos[0], df.pos[1], markerZ(df.pos[2], view.clipZ));
      this.defuser.scale.set(s, s, 1);
      this.defuser.material.opacity = dim * (df.state === 'defused' ? 0.5 : 1);
      dbg.defuser = true;
    }
    this.debug = dbg;
  }

  dispose(): void {
    this.clearPlayers();
    this.defuser.material.dispose();
    this.ringTex.dispose();
    for (const t of this.textures.values()) t.dispose();
    this.textures.clear();
    this.round = null;
  }
}
