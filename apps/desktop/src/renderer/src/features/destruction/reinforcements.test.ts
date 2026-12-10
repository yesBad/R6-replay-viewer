import type { GameEvent, RoundData, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { panelFrame, patchBarricadeShader } from './barricadeHoles';
import {
  ACE_HALF,
  breachProfile,
  cutReinforcementUids,
  HIBANA_R,
  heatAt,
  isReinforcementUid,
  MAVERICK_R,
  paintCuts,
  placeCuts,
  ReinforcementHoles,
  reinforcementIds,
  reinforcementPlans,
  THERMITE_HALF,
} from './reinforcements';

// damage resources from the Y11S3 corpus (game-data destruction table)
const THERMITE = String(0x94688197c); // category 5, 2.293 m
const THERMITE_HATCH = String(0x7f1a5c26a); // category 5, 2.005 m
const HIBANA = String(0x9be7c7be6); // category 15
const ACE = String(0x4186fa2ef1); // category 26
const MAVERICK = String(0x27efaf08c0); // category 29
const BULLET = String(0x930b0ce3c); // category 0
const FRAG = String(0x5c9f2f26cd); // category 37

const R = '4026953291';

function ev(e: Partial<Record<string, unknown>>): GameEvent {
  return { kind: 'destruction', action: 'hole', entityId: R, ...e } as unknown as GameEvent;
}

describe('reinforcement breaches', () => {
  it('knows the hard breachers by damage category and the reinforcement uids', () => {
    expect(breachProfile(THERMITE)?.tool).toBe('thermite');
    expect(breachProfile(THERMITE_HATCH)?.tool).toBe('thermite');
    expect(breachProfile(HIBANA)?.tool).toBe('hibana');
    expect(breachProfile(ACE)?.tool).toBe('ace');
    expect(breachProfile(MAVERICK)?.tool).toBe('maverick');
    expect(breachProfile(BULLET)).toBeUndefined();
    expect(breachProfile(FRAG)).toBeUndefined();
    expect(breachProfile(undefined)).toBeUndefined();
    expect(isReinforcementUid('417911061563')).toBe(true);
    expect(isReinforcementUid('406076330074')).toBe(true);
    expect(isReinforcementUid('238373642425')).toBe(false); // the Exothermic Charge
    expect(isReinforcementUid('0')).toBe(false);
    const round = {
      devices: [
        { entityId: R, kind: 'gadget', assetUid: '417911061563' },
        { entityId: 'C', kind: 'gadget', assetUid: '238373642425' },
      ],
    } as unknown as RoundData;
    expect([...reinforcementIds(round)]).toEqual([R]);
  });

  it('lists the model uids of the reinforcements a hard breach cuts (unit 114 warm-up)', () => {
    const round = {
      devices: [
        { entityId: R, kind: 'gadget', assetUid: '417911061563' },
        { entityId: 'S', kind: 'gadget', assetUid: '417911061563' },
        { entityId: 'H', kind: 'gadget', assetUid: '406076330074' },
        { entityId: 'B', kind: 'gadget', assetUid: '417911062000' },
        { entityId: 'C', kind: 'gadget', assetUid: '238373642425' },
      ],
      events: [
        ev({ t: 70, damageUid: HIBANA, pos: [0, 0, 1] }),
        ev({ t: 71, entityId: 'S', damageUid: THERMITE, pos: [0, 0, 1] }),
        // a hatch only opened (no cut), a wall only shot (no visible effect), a charge's own hit
        ev({ t: 80, entityId: 'H', action: 'break', damageUid: THERMITE_HATCH }),
        ev({ t: 81, entityId: 'B', damageUid: BULLET, pos: [0, 0, 1] }),
        ev({ t: 82, entityId: 'C', damageUid: THERMITE, pos: [0, 0, 1] }),
      ],
    } as unknown as RoundData;
    expect(cutReinforcementUids(round)).toEqual(['417911061563']);
    expect(cutReinforcementUids(null)).toEqual([]);
    expect(cutReinforcementUids({ devices: [], events: [] } as unknown as RoundData)).toEqual([]);
  });

  it('plans cuts from hard-breach hits only, one per charge hit and one per pellet / torch point', () => {
    const events = [
      ev({ t: 9, damageUid: BULLET, pos: [0, 0, 1] }),
      ev({ t: 74.6, damageUid: THERMITE, pos: [1, 0, 1.4], normal: [0, 1, 0] }),
      ev({
        t: 70,
        damageUid: HIBANA,
        pos: [0, 0, 1],
        points: [
          [0.4, 0, 1],
          [0, 0, 1.3],
        ],
      }),
      ev({ t: 82, damageUid: ACE, pos: [-0.22, 0, 1.4], points: [[0, 0, 1.4]] }),
      ev({ t: 90, damageUid: MAVERICK, pos: [0, 0, 2] }),
      ev({ t: 120, action: 'break', damageUid: THERMITE_HATCH }),
      ev({ t: 50, entityId: 'other', damageUid: THERMITE, pos: [0, 0, 0] }),
    ];
    const plans = reinforcementPlans({ events } as RoundData, new Set([R]));
    expect([...plans.keys()]).toEqual([R]);
    const p = plans.get(R);
    expect(p?.ignored).toBe(1);
    expect(p?.breakAt).toBe(120);
    expect(p?.cuts.map((c) => [c.t, c.profile.tool])).toEqual([
      [70, 'hibana'],
      [70, 'hibana'],
      [70, 'hibana'],
      [74.6, 'thermite'],
      [82, 'ace'],
      [90, 'maverick'],
    ]);
    expect(p?.cuts[0].radius).toBe(HIBANA_R);
    expect(p?.cuts[5].radius).toBe(MAVERICK_R);
    // S.E.L.M.A.: one cut centred between its two points
    expect(p?.cuts[4].pos).toEqual([-0.11, 0, 1.4]);
  });

  it('places cuts on the panel only when they lie in its plane with a normal across it', () => {
    // a 2.1 × 3 × 0.5 m panel: thin axis z
    const f = panelFrame(
      new THREE.Box3(new THREE.Vector3(-1.05, 0, -0.25), new THREE.Vector3(1.05, 3, 0.25)),
    );
    expect([f.a, f.b]).toEqual([0, 1]);
    const id = new THREE.Matrix4();
    const prof = breachProfile(THERMITE);
    if (!prof) throw new Error('profile');
    const cut = (pos: Vec3, normal?: Vec3) => ({ t: 1, pos, normal, radius: 2.293, profile: prof });
    const placed = placeCuts(
      [
        cut([0.2, 1.45, -0.52], [0, 0, -1]), // on the wall: kept
        cut([1.06, 0.32, -0.86], [0, 1, 0]), // a hatch charge's sphere: normal along the panel
        cut([0, 1, -1.5], [0, 0, -1]), // too far from the plane
        cut([-3.5, 1.4, -0.5], [0, 0, -1]), // beside the panel
      ],
      f,
      id,
    );
    expect(placed.map((p) => !!p.cut)).toEqual([true, false, false, false]);
    expect(placed[0].cut).toMatchObject({
      shape: 'charge',
      hw: THERMITE_HALF[0],
      hh: THERMITE_HALF[1],
      hot: true,
    });
    expect(placed[0].cut?.u).toBeCloseTo(1.25);
    expect(placed[0].cut?.v).toBeCloseTo(1.45);
  });

  it('paints a charge opening, pellet discs and their rims; hot rims in B', () => {
    const f = panelFrame(new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(2, 2.56, 0.1)));
    const data = new Uint8Array(f.w * f.h * 4);
    const at = (u: number, v: number, ch: number) =>
      data[(Math.floor(v / (2.56 / f.h)) * f.w + Math.floor(u / (2 / f.w))) * 4 + ch];
    paintCuts(data, f, [
      { u: 1, v: 1.3, shape: 'charge', r: 2.293, hw: 0.6, hh: 0.9, exp: 4, hot: true },
      { u: 0.15, v: 0.15, shape: 'disc', r: 0.1, hw: 0.1, hh: 0.1, hot: false },
    ]);
    expect(at(1, 1.3, 0)).toBe(255); // centre of the opening
    expect(at(1.5, 2.0, 0)).toBe(255); // near the corner: squarer than an ellipse
    expect(at(1, 2.3, 0)).toBe(0); // above it
    expect(at(1.66, 1.3, 1)).toBeGreaterThan(0); // just outside: scorched rim …
    expect(at(1.66, 1.3, 2)).toBeGreaterThan(0); // … and hot
    expect(at(0.15, 0.15, 0)).toBe(255); // the disc
    expect(at(0.15, 0.27, 2)).toBe(0); // a cold cut has no hot rim
    expect(ACE_HALF[0]).toBeGreaterThan(ACE_HALF[1]);
  });

  it('cools a thermal cut over its heat time', () => {
    const prof = breachProfile(THERMITE);
    if (!prof) throw new Error('profile');
    const cuts = [{ t: 10, pos: [0, 0, 0] as Vec3, radius: 1, profile: prof }];
    expect(heatAt(cuts, 0, 12)).toBe(0);
    expect(heatAt(cuts, 1, 10)).toBe(1);
    expect(heatAt(cuts, 1, 10 + prof.heat / 2)).toBeCloseTo(0.5);
    expect(heatAt(cuts, 1, 10 + prof.heat + 1)).toBe(0);
  });

  it('patches the metal style with a scorched rim and a molten glow', () => {
    const s = {
      vertexShader: 'void main() {\n#include <project_vertex>\n}',
      fragmentShader:
        'void main() {\n#include <clipping_planes_fragment>\n#include <color_fragment>\n#include <emissivemap_fragment>\n}',
    };
    expect(patchBarricadeShader(s, 'metal')).toBe(true);
    expect(s.fragmentShader).toContain('uniform float r6BHHeat');
    expect(s.fragmentShader).toContain('vec4 r6bh = texture2D');
    expect(s.fragmentShader).toContain('totalEmissiveRadiance +=');
    const w = { ...s, fragmentShader: s.fragmentShader };
    w.fragmentShader = 'void main() {\n#include <clipping_planes_fragment>\n#include <color_fragment>\n}';
    w.vertexShader = 'void main() {\n#include <project_vertex>\n}';
    expect(patchBarricadeShader(w)).toBe(true);
    expect(w.fragmentShader).toContain('vec2 r6bh');
    expect(w.fragmentShader).not.toContain('r6BHHeat');
  });

  it('cuts the device model at the playhead, hides a broken hatch and restores on rebind', () => {
    const world = new THREE.Group();
    const devices = new THREE.Group();
    devices.name = 'devices';
    world.add(devices);
    const dev = new THREE.Group();
    dev.userData.entityId = R;
    const model = new THREE.Group();
    model.name = 'model';
    const mat = new THREE.MeshStandardMaterial();
    const panel = new THREE.Mesh(new THREE.BoxGeometry(2.1, 3, 0.1).translate(0, 1.5, 0), mat);
    model.add(panel);
    dev.add(model);
    devices.add(dev);
    const holes = new ReinforcementHoles(
      world,
      (id) => devices.children.find((c) => c.userData.entityId === id) ?? null,
    );
    const events = [
      ev({ t: 10, damageUid: THERMITE, pos: [0, 1.45, -0.3], normal: [0, 0, -1] }),
      ev({ t: 20, action: 'break' }),
    ];
    holes.bind(reinforcementPlans({ events } as RoundData, new Set([R])));
    holes.update(5);
    expect(panel.material).toBe(mat); // nothing cut yet: shared material
    holes.update(11);
    expect(panel.material).not.toBe(mat);
    expect(holes.summary(11)[0]).toMatchObject({
      cuts: 1,
      placed: 1,
      shown: 1,
      broken: false,
      tools: ['thermite'],
    });
    expect(holes.summary(11)[0].heat).toBeGreaterThan(0.8);
    holes.update(25);
    expect(model.visible).toBe(false);
    holes.update(15); // seek back
    expect(model.visible).toBe(true);
    expect(holes.summary(15)[0].shown).toBe(1);
    holes.bind(new Map());
    expect(panel.material).toBe(mat);
    holes.dispose();
  });
});
