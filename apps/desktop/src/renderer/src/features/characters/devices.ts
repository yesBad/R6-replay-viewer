/**
 * Drone / gadget proxies from `snapshot.devices` (gadget and drone meshes are not extracted yet, unit 13):
 * drone (body + spinning wheels + lens), Black Eye, security camera, generic gadget, projectile, unknown.
 * Accents use the owner's team colour (neutral amber when unowned). The device the followed player is
 * looking through (device camera mode) is hidden so it does not block the view.
 */
import type { DeviceKind, DeviceSnapshot, Vec3 } from '@r6/shared';
import * as THREE from 'three';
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
  };
  return shared;
}

interface Item {
  kind: DeviceKind;
  obj: THREE.Group;
  accent: THREE.MeshStandardMaterial;
  wheels: THREE.Mesh[];
  last?: Vec3;
  spin: number;
  seen: boolean;
}

function build(kind: DeviceKind, accentColor: THREE.Color): Item {
  const s = getShared();
  const accent = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: accentColor,
    emissiveIntensity: 1.4,
    roughness: 0.4,
  });
  const obj = new THREE.Group();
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
  obj.name = `device-${kind}`;
  return { kind, obj, accent, wheels, spin: 0, seen: true };
}

export class DeviceProxies {
  readonly group = new THREE.Group();
  private items = new Map<string, Item>();

  constructor() {
    this.group.name = 'devices';
  }

  get count(): number {
    let n = 0;
    for (const it of this.items.values()) if (it.obj.visible) n++;
    return n;
  }

  update(
    devices: readonly DeviceSnapshot[],
    colorOf: (owner: number | undefined) => THREE.Color,
    hideEntity: string | undefined,
  ): void {
    for (const it of this.items.values()) it.seen = false;
    for (const d of devices) {
      let it = this.items.get(d.entityId);
      if (!it || it.kind !== d.kind) {
        if (it) this.remove(d.entityId);
        it = build(d.kind, colorOf(d.owner));
        this.items.set(d.entityId, it);
        this.group.add(it.obj);
      }
      it.seen = true;
      it.obj.visible = d.active && d.entityId !== hideEntity;
      it.obj.position.set(d.pos[0], d.pos[1], d.pos[2]);
      if (d.q) it.obj.quaternion.set(d.q[0], d.q[1], d.q[2], d.q[3]);
      const c = colorOf(d.owner);
      if (!it.accent.color.equals(c)) {
        it.accent.color.copy(c);
        it.accent.emissive.copy(c);
      }
      if (it.wheels.length) {
        if (it.last) {
          const moved = Math.hypot(d.pos[0] - it.last[0], d.pos[1] - it.last[1]);
          if (moved < 2) it.spin += moved / 0.062;
        }
        it.last = [d.pos[0], d.pos[1], d.pos[2]];
        for (const w of it.wheels) w.rotation.x = it.spin;
      }
    }
    for (const [id, it] of this.items) if (!it.seen) this.remove(id);
  }

  private remove(id: string) {
    const it = this.items.get(id);
    if (!it) return;
    this.group.remove(it.obj);
    it.accent.dispose();
    this.items.delete(id);
  }

  clear(): void {
    for (const id of [...this.items.keys()]) this.remove(id);
  }

  dispose(): void {
    this.clear();
    if (shared) {
      for (const v of Object.values(shared)) (v as THREE.BufferGeometry | THREE.Material).dispose();
      shared = null;
    }
  }
}
