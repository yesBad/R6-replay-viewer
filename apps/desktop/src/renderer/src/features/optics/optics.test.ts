import type { AttachmentAsset, AttachmentReticle, RoundData } from '@r6/shared';
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { describe, expect, it } from 'vitest';
import type { LoadedPart, RigidSource } from '../characters/assets';
import { composeWeapon, isTubeInterior, type LoadedAttachment, socketOf, splitFrontCap } from './compose';
import { loadoutUids, partKey, roundWeaponLoadouts } from './loadout';
import { reticleAlpha, reticleAperture, reticleAxis, reticleUv } from './reticle';

const round = {
  loadouts: [
    {
      playerIndex: 5,
      items: [],
      attachments: [
        { slot: 2, part: '486B73A0', uid: '403332439097' },
        { slot: 2, part: '9DCD3281', uid: '238373621657' },
        { slot: 2, part: '02302D3D', uid: '445716566863' },
        { slot: 2, part: '33E7DDEF', uid: '372370133927' }, // skin: built into every part (unit 85)
        { slot: 2, part: '40FCADEE', uid: '234390650796' }, // charm: not drawn
        { slot: 3, part: '486B73A0', uid: '238373620029' }, // a slot without its weapon part
      ],
    },
  ],
} as unknown as RoundData;

describe('optics loadouts', () => {
  it('groups the drawn parts per player weapon', () => {
    const l = roundWeaponLoadouts(round);
    expect([...l.keys()]).toEqual(['5:2']);
    expect(l.get('5:2')?.parts).toEqual({
      sight: '403332439097',
      barrel: '238373621657',
      weapon: '445716566863',
    });
    expect(loadoutUids(l.values(), false)).toEqual(['238373621657', '403332439097', '445716566863']);
    expect(roundWeaponLoadouts(null).size).toBe(0);
  });

  it('unit 85: carries the equipped skin and asks for `<uid>-<skin>` builds', () => {
    const w = roundWeaponLoadouts(round).get('5:2');
    expect(w?.skin).toBe('372370133927');
    expect(loadoutUids(roundWeaponLoadouts(round).values())).toEqual([
      '238373621657-372370133927',
      '403332439097-372370133927',
      '445716566863-372370133927',
    ]);
    expect(partKey({ skin: '372370133927' }, '1', false)).toBe('1');
    expect(partKey({}, '1')).toBe('1');
    // a zero skin record (no skin) keeps the default-skin key
    expect(partKey({ skin: '0' }, '1')).toBe('1');
  });
});

const RETICLE: AttachmentReticle = {
  color: [1, 0, 0],
  alphaCutoff: 0.99,
  center: [0, 0.03, 0.044],
  size: [0.006, 0.006],
  uv: { origin: [0, 0], du: [1 / 0.006, 0], dv: [0, 1 / 0.006] },
};

describe('collimated reticle', () => {
  it('stays on the sight axis through the eye whatever the eye offset (no parallax)', () => {
    for (const eye of [
      [0, -0.25, 0.044],
      [0.004, -0.25, 0.041],
      [-0.006, -0.12, 0.05],
    ] as [number, number, number][]) {
      // the point of the aperture straight ahead of the eye along +Y shows the reticle centre
      const uv = reticleUv(RETICLE, eye, [eye[0], 0.03, eye[2]]);
      expect(uv?.[0]).toBeCloseTo(0.5, 6);
      expect(uv?.[1]).toBeCloseTo(0.5, 6);
    }
  });

  it('keeps the size the quad has at the eye distance, and nothing from behind', () => {
    const eye: [number, number, number] = [0, -0.27, 0.044];
    const edge = reticleUv(RETICLE, eye, [0.003, 0.03, 0.044]);
    expect(edge?.[0]).toBeCloseTo(1, 6);
    expect(reticleUv(RETICLE, [0, 0.1, 0.044], [0, 0.03, 0.044])).toBeNull();
  });

  it('uses the smallest lens as aperture', () => {
    expect(reticleAperture(RETICLE, [{ size: [0.043, 0.043] }, { size: [0.025, 0.025] }])).toEqual([
      0.025, 0.025,
    ]);
    expect(reticleAperture(RETICLE, [])).toEqual([0.024, 0.024]);
  });

  it('unit 56: puts the aim node (the 2.5x chevron tip), not the quad centre, on the sight axis', () => {
    // Outback's SCOPE 2.5x: the chevron quad sits above the stadia quad; the aim node is the chevron tip
    const chevron: Pick<AttachmentReticle, 'center' | 'size' | 'uv'> = {
      center: [0, 0.044586, 0.036469],
      size: [0.005981, 0.004883],
      uv: { origin: [0, 0.594238], du: [167.1837, 0], dv: [0, 83.1] },
    };
    const aim: [number, number, number] = [0, 0.02965, 0.03854];
    for (const eye of [
      [0, -0.2, 0.03854],
      [0.003, -0.16, 0.036],
    ] as [number, number, number][]) {
      const uv = reticleUv(chevron, eye, [eye[0], 0.044586, eye[2]], aim);
      expect(uv?.[0]).toBeCloseTo(0.5, 3);
      expect(uv?.[1]).toBeCloseTo(0.594238 + 83.1 * (0.03854 - (0.036469 - 0.004883 / 2)), 6); // ≈ 0.969
    }
    expect(reticleAxis(chevron, aim)).toEqual([0, 0.03854]);
    expect(reticleAxis(chevron)).toEqual([0, 0.036469]);
  });

  it('unit 56: keeps a minified line opaque where the 0.992 alpha test dropped it', () => {
    // a 7-texel holo ring line seen at 8 texels per pixel: the mip average is ~0.85 of the pixel
    expect(reticleAlpha(0.85, 8, 0.992, false)).toBe(0);
    expect(reticleAlpha(0.85, 8, 0.992, true)).toBe(1);
    // a thin 2-texel line at 8 texels per pixel (coverage 0.25) stays fully drawn, empty texels stay empty
    expect(reticleAlpha(0.25, 8, 0.992, true)).toBe(1);
    expect(reticleAlpha(0, 8, 0.992, true)).toBe(0);
    // magnified (≤ 1 texel per pixel): an antialiased edge at half alpha instead of the hard cutoff
    expect(reticleAlpha(1, 0.5, 0.992, true)).toBe(1);
    expect(reticleAlpha(0.2, 0.5, 0.992, true, 0.2)).toBe(0);
    expect(reticleAlpha(0.5, 0.5, 0.992, true, 0.2)).toBeCloseTo(0.5, 6);
    // soft masks (cutoff 0) keep their own alpha when magnified
    expect(reticleAlpha(0.4, 0.5, 0, true)).toBe(0.4);
  });
});

function box(
  min: [number, number, number],
  max: [number, number, number],
  material?: THREE.Material,
): LoadedPart {
  const g = new THREE.BoxGeometry(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  g.translate((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
  return {
    rigid: [
      { geometry: g, material: material ?? new THREE.MeshStandardMaterial(), matrix: new THREE.Matrix4() },
    ],
    skinned: [],
  };
}

const base = { format: 'r6-attachment', version: 1, kind: '', builtAt: '' } as const;

describe('compose weapon', () => {
  const weapon: LoadedAttachment = {
    asset: {
      ...base,
      uid: 'w',
      role: 'weapon',
      weapon: {
        itemUid: '1',
        sockets: {
          '7C0ED6ED': { p: [0, 0.0725, 0.1459], q: [0, 0, 0, 1] },
          A0DF02C8: { p: [0, 0.4149, 0.1099], q: [0, 0, 0, 1] },
        },
        muzzle: [0, 0.42, 0.11],
      },
    } as AttachmentAsset,
    part: box([-0.02, -0.25, -0.1], [0.02, 0.45, 0.14]),
  };
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x223322 });
  glassMat.userData = { r6: { optic: 'glass', side: 'rear' } };
  const holo: LoadedAttachment = {
    asset: {
      ...base,
      uid: 'h',
      role: 'sight',
      mount: '7C0ED6ED',
      sight: {
        category: 'nonMagnifying',
        magnification: 1,
        aim: [0, 0.0298, 0.0438],
        reticles: [{ ...RETICLE, textureUrl: 'r.png' }],
        lenses: [
          { side: 'rear', center: [0, 0.019, 0.044], size: [0.035, 0.027], color: [0.17, 0.19, 0.16] },
        ],
      },
    } as AttachmentAsset,
    part: {
      rigid: [
        ...box([-0.027, 0, -0.006], [0.025, 0.09, 0.063]).rigid,
        ...box([-0.017, 0.019, 0.03], [0.017, 0.0191, 0.057], glassMat).rigid,
      ],
      skinned: [],
    },
  };
  const suppressor: LoadedAttachment = {
    asset: {
      ...base,
      uid: 's',
      role: 'barrel',
      mount: 'A0DF02C8',
      nodes: { '092BA12D': { p: [0, 0.18, 0], q: [0, 0, 0, 1] } },
    } as AttachmentAsset,
    part: box([-0.02, 0, -0.02], [0.02, 0.18, 0.02]),
  };
  const tex = new Map([['r.png', new THREE.Texture()]]);

  it('mounts attachments at their sockets and takes the sight line from the aim node', () => {
    const c = composeWeapon(2, weapon, [holo, suppressor], tex);
    expect(c).toBeDefined();
    if (!c) return;
    expect(c.stats.real).toBe(2);
    expect(c.optic).toBeUndefined(); // no procedural optic: the real one is there
    expect(c.sightHeight).toBeCloseTo(0.1459 + 0.0438, 6);
    expect(c.aim?.[1]).toBeCloseTo(0.0725 + 0.0298, 6);
    expect(c.muzzle[1]).toBeCloseTo(0.4149 + 0.18, 6); // suppressor muzzle node
    expect(c.eyepiece).toBeCloseTo(0.0725 + 0.019, 6);
    // glass is drawn per holder, not in the shared part
    expect(c.part.rigid.length).toBe(3);
    const group = new THREE.Group();
    const undo = c.decorate?.(group, true, 1001);
    expect(group.children.map((o) => o.name).sort()).toEqual(['r6-lens', 'r6-reticle-vm']);
    undo?.();
    expect(group.children.length).toBe(0);
    expect(c.key).toBe('optics:w+h+s');
    expect(socketOf(weapon.asset, holo.asset)?.p[2]).toBe(0.1459);
  });

  it('flags a suppressor barrel by its item name (no muzzle flash), other barrels not', () => {
    const named = (name: string): LoadedAttachment => ({
      ...suppressor,
      asset: { ...suppressor.asset, name },
    });
    expect(composeWeapon(2, weapon, [holo, named('Suppressor')], tex)?.suppressed).toBe(true);
    expect(composeWeapon(2, weapon, [holo, named('Flash')], tex)?.suppressed).toBe(false);
    expect(composeWeapon(2, weapon, [holo], tex)?.suppressed).toBe(false);
  });

  it('unit 56: draws the scope tube interior unlit black (no environment sheen)', () => {
    const tubeMat = new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 0.9 });
    tubeMat.userData = { r6: { optic: 'tube' } };
    const scope: LoadedAttachment = {
      asset: holo.asset,
      part: {
        rigid: [...(holo.part?.rigid ?? []), ...box([-0.012, 0, 0.03], [0.012, 0.09, 0.057], tubeMat).rigid],
        skinned: [],
      },
    };
    const c = composeWeapon(2, weapon, [scope], tex);
    const mats = c?.part.rigid.map((r) => r.material as THREE.Material) ?? [];
    expect(mats).not.toContain(tubeMat);
    const tube = mats.find((m) => m.name === 'r6-tube') as THREE.MeshBasicMaterial | undefined;
    expect(tube?.isMeshBasicMaterial).toBe(true);
    expect(tube?.color.getHex()).toBe(0);
    expect(tube?.side).toBe(THREE.DoubleSide);
  });

  it('unit 56: recognises an unflagged tube wall by its inward normals', () => {
    // the 2.5x A's tube: an open cylinder along the sight axis (+Y), 9 cm long, normals facing in
    const wall = new THREE.CylinderGeometry(0.012, 0.012, 0.09, 24, 1, true);
    wall.translate(0, 0.045, 0.036);
    const outside = wall.clone();
    const n = wall.getAttribute('normal');
    for (let i = 0; i < n.count; i++) n.setXYZ(i, -n.getX(i), -n.getY(i), -n.getZ(i));
    const grey = new THREE.MeshStandardMaterial({ color: 0x656869 });
    expect(isTubeInterior(wall, grey)).toBe(true);
    // the same cylinder seen from outside (a housing), a textured wall, a short ring and a flat plate are not
    expect(isTubeInterior(outside, grey)).toBe(false);
    expect(isTubeInterior(wall, new THREE.MeshStandardMaterial({ map: new THREE.Texture() }))).toBe(false);
    const ring = new THREE.CylinderGeometry(0.012, 0.012, 0.01, 24, 1, true);
    const rn = ring.getAttribute('normal');
    for (let i = 0; i < rn.count; i++) rn.setXYZ(i, -rn.getX(i), -rn.getY(i), -rn.getZ(i));
    expect(isTubeInterior(ring, grey)).toBe(false);
    const plate = new THREE.PlaneGeometry(0.05, 0.09).rotateY(Math.PI / 2);
    expect(isTubeInterior(plate, grey)).toBe(false);
    // composed: drawn with the unlit tube material
    const scope: LoadedAttachment = {
      asset: holo.asset,
      part: { rigid: [{ geometry: wall, material: grey, matrix: new THREE.Matrix4() }], skinned: [] },
    };
    const c = composeWeapon(2, weapon, [scope], tex);
    const last = c?.part.rigid.at(-1)?.material as THREE.Material | undefined;
    expect(last?.name).toBe('r6-tube');
  });

  it('unit 56: draws a front cap over the sight opening from the front only', () => {
    // Lesion's red dot: a forward-facing (+Y) honeycomb disc across the front opening, in the
    // double-sided housing material, merged with the housing into one primitive
    const disc = (normalY: number, x = 0) => {
      const d = new THREE.CircleGeometry(0.014, 12).rotateX(normalY > 0 ? -Math.PI / 2 : Math.PI / 2);
      return d.translate(x, 0.08, 0.0438);
    };
    const housing = () => new THREE.BoxGeometry(0.05, 0.01, 0.05).translate(0, 0.005, 0.0438);
    const merged = mergeGeometries([housing(), disc(1)]);
    const mat = new THREE.MeshStandardMaterial({ map: new THREE.Texture(), side: THREE.DoubleSide });
    const sight = (g: THREE.BufferGeometry, m: THREE.Material = mat): LoadedAttachment => ({
      asset: holo.asset,
      part: { rigid: [{ geometry: g, material: m, matrix: new THREE.Matrix4() }], skinned: [] },
    });
    const c = composeWeapon(2, weapon, [sight(merged)], tex);
    const parts = c?.part.rigid.slice(-2) ?? [];
    expect(parts.length).toBe(2);
    const [rest, cap] = parts as [RigidSource, RigidSource];
    expect(rest.material).toBe(mat);
    expect(rest.geometry.index?.count).toBe(36); // the housing box
    expect(cap.geometry.index?.count).toBe(36); // the 12 disc triangles
    const capMat = cap.material as THREE.MeshStandardMaterial;
    expect(capMat.side).toBe(THREE.FrontSide);
    expect(capMat.map).toBe(mat.map);
    expect(cap.geometry.getAttribute('position')).toBe(merged.getAttribute('position'));
    // cached per primitive: a recompose reuses the split, freed with the source
    const again = composeWeapon(2, weapon, [sight(merged)], tex);
    expect(again?.part.rigid.at(-1)?.geometry).toBe(cap.geometry);
    let freed = 0;
    cap.geometry.addEventListener('dispose', () => freed++);
    merged.dispose();
    expect(freed).toBe(1);
    // a rear-facing disc, a disc off the axis, a single-sided material, a non-sight: left alone
    const axis = { x: 0, z: 0.0438, rearY: 0.019, radius: 0.022 };
    expect(splitFrontCap(disc(-1), new THREE.Matrix4(), axis)).toBeNull();
    expect(splitFrontCap(disc(1, 0.03), new THREE.Matrix4(), axis)).toBeNull();
    expect(splitFrontCap(disc(1), new THREE.Matrix4(), { ...axis, rearY: 0.07 })).toBeNull();
    const front = new THREE.MeshStandardMaterial({ side: THREE.FrontSide });
    expect(composeWeapon(2, weapon, [sight(disc(1), front)], tex)?.part.rigid.at(-1)?.material).toBe(front);
    const barrel = { ...sight(disc(1)), asset: suppressor.asset };
    expect(composeWeapon(2, weapon, [barrel], tex)?.part.rigid.at(-1)?.material).toBe(mat);
  });

  it('falls back to the procedural optic when the sight model is missing', () => {
    const c = composeWeapon(2, weapon, [{ asset: holo.asset }], tex);
    expect(c?.stats.fallbackOptic).toBe(true);
    expect(c?.optic).toBeDefined();
    expect(c?.aim).toBeUndefined();
  });

  it('aims a pistol over its own iron sight', () => {
    const pistol: LoadedAttachment = {
      asset: {
        ...weapon.asset,
        weapon: { itemUid: '2', sockets: {}, ironAim: [0, 0.163, 0.1] },
      } as AttachmentAsset,
      part: box([-0.015, -0.05, -0.1], [0.015, 0.2, 0.11]),
    };
    const iron = {
      asset: {
        ...base,
        uid: 'i',
        role: 'sight',
        sight: { category: 'iron', reticles: [], lenses: [] },
      } as AttachmentAsset,
    };
    const c = composeWeapon(3, pistol, [iron], tex);
    expect(c?.sightHeight).toBeCloseTo(0.1, 6);
    expect(c?.optic).toBeUndefined();
    expect(c?.stats.fallbackOptic).toBe(false);
  });

  it('needs the weapon model', () => {
    expect(composeWeapon(2, { asset: weapon.asset }, [holo], tex)).toBeUndefined();
  });
});
