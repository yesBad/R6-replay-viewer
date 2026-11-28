import type { AttachmentAsset, AttachmentReticle, RoundData } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { LoadedPart } from '../characters/assets';
import { composeWeapon, type LoadedAttachment, socketOf } from './compose';
import { loadoutUids, roundWeaponLoadouts } from './loadout';
import { reticleAperture, reticleUv } from './reticle';

const round = {
  loadouts: [
    {
      playerIndex: 5,
      items: [],
      attachments: [
        { slot: 2, part: '486B73A0', uid: '403332439097' },
        { slot: 2, part: '9DCD3281', uid: '238373621657' },
        { slot: 2, part: '02302D3D', uid: '445716566863' },
        { slot: 2, part: '33E7DDEF', uid: '372370133927' }, // skin: applied by the build, not drawn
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
    expect(loadoutUids(l.values())).toEqual(['238373621657', '403332439097', '445716566863']);
    expect(roundWeaponLoadouts(null).size).toBe(0);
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
