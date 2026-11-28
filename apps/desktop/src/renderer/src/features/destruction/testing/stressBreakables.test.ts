import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { loadMapSceneGroup } from '../../engine/mapLoader';
import { createStressMapScene } from '../../engine/testing/stressScene';
import { DestructionRuntime } from '../runtime';
import { addStressBreakables, stressEvents } from './stressBreakables';

function stubRenderer(): THREE.WebGLRenderer {
  return {
    getContext: () => ({ getExtension: () => null }),
    capabilities: { getMaxAnisotropy: () => 16 },
  } as unknown as THREE.WebGLRenderer;
}

describe('stress breakables (test-only generator)', () => {
  it('adds a valid breakables table the loader and the runtime accept', async () => {
    const s = createStressMapScene({ instances: 3000, meshes: 400, materials: 40, textureSize: 64 });
    const added = addStressBreakables(s, { objects: 200, pieces: 11 });
    expect(added.objects).toBe(200);
    expect(added.pieces).toBeGreaterThan(300);
    const h = await loadMapSceneGroup(s.manifest, {
      baseUrl: 'mem://',
      renderer: stubRenderer(),
      fetchBytes: async (uri) => {
        const f = s.files[uri];
        return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
      },
    });
    const d = h.destruction;
    expect(d.index.source).toBe('manifest');
    expect(d.index.objects).toHaveLength(200);
    expect(d.index.issues).toEqual({
      badPairs: 0,
      duplicatePairs: 0,
      orphanFragments: 0,
      intactOnFragment: 0,
    });
    expect(h.stats.breakables?.pieces).toBe(added.pieces);
    expect(h.stats.breakables?.pieceChunks).toBeGreaterThan(0);

    const rt = new DestructionRuntime(d);
    const ev = stressEvents(d.index.objects, 10);
    rt.bindRound(null, ev);
    expect(rt.stats.unresolved).toBe(0);
    rt.update(9);
    expect(d.chunks.filter((c) => c.pieces).every((c) => c.rt.stateHidden)).toBe(true);
    rt.update(10.2);
    const shown = d.index.objects.reduce((n, o) => n + o.pieces.filter((e) => d.visible[e]).length, 0);
    expect(shown).toBe(added.pieces);
    rt.bindRound(null);
    rt.update(10.2);
    expect(d.chunks.filter((c) => c.pieces).every((c) => c.rt.stateHidden)).toBe(true);
    h.dispose();
  });
});
