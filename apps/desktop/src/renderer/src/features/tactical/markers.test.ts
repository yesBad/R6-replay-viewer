import { createMockRound, MOCK_CAMERA, MOCK_FLOORS, MOCK_SITES } from '@r6/shared';
import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { getSceneAt } from '../playback/scene';
import { MarkerLayer, type MarkerView } from './markers';
import { deathMarks, horizontalFov, yawOf } from './transforms';

const round = createMockRound(1);
const COLORS: [string, string] = ['#2499FF', '#F58223'];

function view(over: Partial<MarkerView> = {}): MarkerView {
  return {
    floors: MOCK_FLOORS,
    floor: '1F',
    clipZ: 1.6,
    mpp: 0.05,
    followed: 0,
    iconPx: 30,
    conePx: 72,
    coneAlpha: 0.75,
    trails: true,
    fovDeg: 60,
    ...over,
  };
}

function layerAt(t: number, v: MarkerView = view()) {
  const layer = new MarkerLayer();
  layer.build(round, COLORS);
  layer.update({ round, snapshot: getSceneAt(round, t), time: t }, v);
  return layer;
}

/** Sprites / meshes of the layer by kind. */
function parts(layer: MarkerLayer) {
  const all = layer.group.children;
  const sprites = all.filter((o): o is THREE.Sprite => (o as THREE.Sprite).isSprite);
  const meshes = all.filter(
    (o): o is THREE.Mesh => (o as THREE.Mesh).isMesh && !(o as THREE.Sprite).isSprite,
  );
  return { sprites, meshes };
}

describe('MarkerLayer (top-down marker transforms)', () => {
  it('places one operator disc per live player at its feet XY, under the clip plane', () => {
    const t = 60;
    const snap = getSceneAt(round, t);
    const layer = layerAt(t);
    expect(layer.group.visible).toBe(true);
    const dbg = layer.debug.players;
    expect(dbg).toHaveLength(10);
    for (const p of snap.players) {
      const d = dbg.find((x) => x.index === p.index);
      expect(d?.visible).toBe(p.present && p.alive);
      expect(d?.x).toBeCloseTo(p.pos[0], 5);
      expect(d?.y).toBeCloseTo(p.pos[1], 5);
      expect(d?.yaw).toBeCloseTo(yawOf(p.viewQ), 6);
    }
    const icons = parts(layer).sprites.filter((s) => s.renderOrder >= 30 && s.visible);
    expect(icons.length).toBeGreaterThanOrEqual(10); // 10 discs + the followed ring
    for (const s of parts(layer).sprites) if (s.visible) expect(s.position.z).toBeLessThan(1.6);
  });

  it('dims markers on other floors and highlights the followed player', () => {
    const layer = layerAt(60);
    const dims = new Map(layer.debug.players.map((p) => [p.index, p.dim]));
    expect(dims.get(0)).toBe(1); // 1F
    expect(dims.get(6)).toBe(1); // 1F defender
    expect(dims.get(8)).toBeLessThan(1); // Bandit on 2F
    expect(dims.get(9)).toBeLessThan(1);
    const on2F = layerAt(60, view({ floor: '2F', clipZ: 5 }));
    const dims2 = new Map(on2F.debug.players.map((p) => [p.index, p.dim]));
    expect(dims2.get(8)).toBe(1);
    expect(dims2.get(0)).toBeLessThan(1);
    // followed disc is larger than the others
    const discs = parts(layer)
      .sprites.filter((s) => s.visible && s.renderOrder >= 30)
      .map((s) => s.scale.x);
    expect(Math.max(...discs)).toBeGreaterThan(Math.min(...discs) * 1.2);
  });

  it('points view cones along the view yaw with the FOV angle', () => {
    const t = 60;
    const snap = getSceneAt(round, t);
    const layer = layerAt(t);
    const cones = parts(layer).meshes.filter((m) => m.renderOrder === 21 && m.visible);
    expect(cones.length).toBe(snap.players.filter((p) => p.present && p.alive && !p.viewing).length);
    const p0 = snap.players[0];
    const c0 = cones.find(
      (c) => Math.abs(c.position.x - p0.pos[0]) < 1e-4 && Math.abs(c.position.y - p0.pos[1]) < 1e-4,
    );
    expect(c0).toBeDefined();
    expect(c0?.rotation.z).toBeCloseTo(yawOf(p0.viewQ), 6);
    // fan spans the horizontal FOV: angle between first and last rim vertex
    const pos = c0?.geometry.getAttribute('position');
    if (!pos) throw new Error('no cone geometry');
    const span = () => {
      const a0 = Math.atan2(-pos.getX(1), pos.getY(1));
      const a1 = Math.atan2(-pos.getX(pos.count - 1), pos.getY(pos.count - 1));
      return a1 - a0;
    };
    expect(span()).toBeCloseTo(horizontalFov(60), 2);
    // a FOV change rewrites the same buffer in place
    layer.update({ round, snapshot: snap, time: t }, view({ fovDeg: 40 }));
    expect(c0?.geometry.getAttribute('position')).toBe(pos);
    expect(span()).toBeCloseTo(horizontalFov(40), 2);
  });

  it('draws short trails only for players that moved', () => {
    const layer = layerAt(60);
    const trails = parts(layer).meshes.filter((m) => m.renderOrder === 20);
    const visible = trails.filter((m) => m.visible);
    expect(visible.length).toBeGreaterThan(0);
    for (const m of visible) expect(m.geometry.drawRange.count).toBeGreaterThan(0);
    const none = layerAt(60, view({ trails: false }));
    expect(parts(none).meshes.filter((m) => m.renderOrder === 20 && m.visible)).toHaveLength(0);
  });

  it('marks deaths with an X at the kill position and shows the planted defuser', () => {
    const t = 162;
    const layer = layerAt(t, view({ floor: '2F', clipZ: 5 }));
    const marks = deathMarks(round);
    const expected = [...marks.entries()].filter(([, m]) => m.t <= t).map(([i]) => i);
    expect(layer.debug.deaths.map((d) => d.index).sort()).toEqual(expected.sort());
    for (const d of layer.debug.deaths) {
      const m = marks.get(d.index);
      expect(d.x).toBeCloseTo(m?.pos[0] ?? Number.NaN, 5);
      expect(d.y).toBeCloseTo(m?.pos[1] ?? Number.NaN, 5);
    }
    const xs = parts(layer).sprites.filter((s) => s.renderOrder === 24 && s.visible);
    expect(xs).toHaveLength(expected.length);
    expect(layer.debug.defuser).toBe(true);
    const defuser = parts(layer).sprites.find((s) => s.renderOrder === 33);
    expect(defuser?.visible).toBe(true);
    expect(defuser?.position.x).toBeCloseTo(MOCK_SITES.A.pos[0], 5);
    expect(defuser?.position.y).toBeCloseTo(MOCK_SITES.A.pos[1], 5);
    // badge sits to the upper right of its anchor (screen space)
    expect(defuser?.center.x).toBeLessThan(0.5);
    // no defuser before the plant
    expect(layerAt(100).debug.defuser).toBe(false);
  });

  it('shows drones and the security camera in team colours, cameras on the floor they watch', () => {
    const prep = layerAt(20);
    expect(prep.debug.devices).toBe(3); // 2 drones + camera
    const layer = layerAt(60);
    expect(layer.debug.devices).toBe(1); // drones despawned at 40 / 38
    const cam = parts(layer).sprites.find(
      (s) =>
        s.renderOrder === 25 &&
        s.visible &&
        Math.abs(s.position.x - MOCK_CAMERA.pos[0]) < 1e-4 &&
        Math.abs(s.position.y - MOCK_CAMERA.pos[1]) < 1e-4,
    );
    expect(cam).toBeDefined();
    // mounted at 2.6 m on 1F → not dimmed while viewing 1F
    expect(cam?.material.opacity).toBe(1);
    // the camera viewed by Kapkan (from 114 s) gets a view cone
    const viewed = layerAt(120, view({ floor: '1F' }));
    const camCones = parts(viewed).meshes.filter(
      (m) => m.renderOrder === 21 && m.visible && Math.abs(m.position.x - MOCK_CAMERA.pos[0]) < 1e-4,
    );
    expect(camCones).toHaveLength(1);
  });

  it('hides everything without a snapshot or for another round', () => {
    const layer = new MarkerLayer();
    layer.build(round, COLORS);
    layer.update({ round, snapshot: null, time: 0 }, view());
    expect(layer.group.visible).toBe(false);
    layer.update({ round: createMockRound(2), snapshot: getSceneAt(round, 60), time: 60 }, view());
    expect(layer.group.visible).toBe(false);
    layer.dispose();
  });

  it('rebuilds on team colour changes without leaking children', () => {
    const layer = layerAt(60);
    const n = layer.group.children.length;
    layer.setColors(['#FFC113', '#DB287F']);
    layer.update({ round, snapshot: getSceneAt(round, 60), time: 60 }, view());
    expect(layer.group.children.length).toBe(n);
  });
});
