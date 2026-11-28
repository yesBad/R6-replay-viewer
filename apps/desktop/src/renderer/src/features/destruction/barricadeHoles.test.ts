import type { GameEvent, RoundData } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { barricadeHoleEvents, paintMask, panelFrame, patchBarricadeShader } from './barricadeHoles';

describe('barricade holes', () => {
  it('collects hole events of the given barricade entities in time order, pellets included', () => {
    const events = [
      { kind: 'destruction', t: 5, action: 'hole', entityId: 'B1', pos: [0, 0, 1], radius: 0.009 },
      {
        kind: 'destruction',
        t: 2,
        action: 'hole',
        target: 'B1',
        pos: [0, 0, 1.2],
        radius: 0.43,
        cause: 'melee',
      },
      {
        kind: 'destruction',
        t: 3,
        action: 'hole',
        entityId: 'B1',
        pos: [0, 0, 1],
        radius: 0.008,
        points: [[0.1, 0, 1]],
      },
      { kind: 'destruction', t: 4, action: 'break', entityId: 'B1' },
      { kind: 'destruction', t: 4, action: 'hole', entityId: 'OTHER', pos: [0, 0, 1], radius: 0.01 },
      { kind: 'destruction', t: 4, action: 'hole', target: '4418', pos: [0, 0, 1], radius: 0.01 },
    ] as GameEvent[];
    const m = barricadeHoleEvents({ events } as RoundData, new Set(['B1']));
    expect([...m.keys()]).toEqual(['B1']);
    const l = m.get('B1') ?? [];
    expect(l.map((h) => h.t)).toEqual([2, 3, 3, 5]);
    expect(l[0]).toMatchObject({ radius: 0.43, cause: 'melee' });
    expect(l[2].pos).toEqual([0.1, 0, 1]);
    expect(barricadeHoleEvents(null, new Set(['B1'])).size).toBe(0);
  });

  it('maps a panel onto its two longest axes at about 1 cm per texel', () => {
    const f = panelFrame(new THREE.Box3(new THREE.Vector3(-0.5, -2, -0.03), new THREE.Vector3(0.5, 0, 0.03)));
    expect([f.a, f.b]).toEqual([0, 1]);
    expect(f.w).toBe(100);
    expect(f.h).toBe(200);
    const g = panelFrame(new THREE.Box3(new THREE.Vector3(-0.02, -1, -4), new THREE.Vector3(0.02, 1, 4)));
    expect([g.a, g.b]).toEqual([1, 2]);
    expect(g.h).toBe(256); // capped
  });

  it('paints a through-hole with a splintered rim; nothing elsewhere', () => {
    const f = panelFrame(new THREE.Box3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 2, 0.05)));
    const data = new Uint8Array(f.w * f.h * 2);
    paintMask(data, f, [{ u: 0.5, v: 1, r: 0.1 }]);
    const at = (u: number, v: number) => {
      const k = (Math.floor(v / 0.01) * f.w + Math.floor(u / 0.01)) * 2;
      return [data[k], data[k + 1]];
    };
    expect(at(0.5, 1)[0]).toBe(255);
    // just outside the ragged outline (at most 1.41 r): rim, not hole
    const rim = at(0.5 + 0.16, 1);
    expect(rim[0]).toBe(0);
    expect(rim[1]).toBeGreaterThan(0);
    expect(at(0.05, 0.05)).toEqual([0, 0]);
    // a bullet (0.9 cm) still opens at least one texel
    paintMask(data, f, [{ u: 0.305, v: 0.405, r: 0.009 }]);
    expect(data.filter((x, i) => i % 2 === 0 && x === 255).length).toBeGreaterThan(0);
    // repaint from scratch: no holes → empty mask
    paintMask(data, f, []);
    expect(data.every((x) => x === 0)).toBe(true);
  });

  it('patches the standard material shader (hole test after clipping, rim after colour)', () => {
    const lib = THREE.ShaderLib.physical;
    const shader = { vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
    expect(patchBarricadeShader(shader)).toBe(true);
    expect(shader.vertexShader).toContain('varying vec2 vR6BH;');
    expect(shader.vertexShader.indexOf('r6BHToLocal * vec4( transformed')).toBeLessThan(
      shader.vertexShader.indexOf('#include <project_vertex>'),
    );
    const f = shader.fragmentShader;
    expect(f.indexOf('if ( r6bh.r > 0.5 ) discard;')).toBeGreaterThan(
      f.indexOf('#include <clipping_planes_fragment>'),
    );
    expect(f.indexOf('r6bh.g * 0.8')).toBeGreaterThan(f.indexOf('#include <color_fragment>'));
    expect(patchBarricadeShader({ vertexShader: 'void main() {}', fragmentShader: 'void main() {}' })).toBe(
      false,
    );
  });
});
