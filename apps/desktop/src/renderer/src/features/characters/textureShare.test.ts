import * as THREE from 'three';
import type { GLTFParser } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setMemoryFlags } from '../engine/memoryFlags';
import {
  clearSharedTextures,
  imageKey,
  releaseImageAfterUpload,
  releaseSharedTextures,
  sharedTextureCount,
  sharedTexturesPlugin,
} from './textureShare';

/** A parser whose texture i is embedded image bytes `images[i]`. */
function fakeParser(images: number[][]) {
  const loads: number[] = [];
  const parser = {
    json: {
      textures: images.map((_, i) => ({ source: i, sampler: 0 })),
      images: images.map((_, i) => ({ bufferView: i })),
      samplers: [{ wrapS: 10497 }],
    },
    getDependency: (_type: string, i: number) => Promise.resolve(new Uint8Array(images[i]).buffer),
    loadTextureImage: (i: number) => {
      loads.push(i);
      const t = new THREE.Texture();
      t.name = `img${i}`;
      return Promise.resolve(t);
    },
    textureLoader: null,
  } as unknown as GLTFParser;
  return { parser, loads };
}

afterEach(() => {
  clearSharedTextures();
  setMemoryFlags({ reset: true });
});

describe('shared character textures', () => {
  it('keys images by content and sampler', async () => {
    const a = new Uint8Array([1, 2, 3]).buffer;
    const b = new Uint8Array([1, 2, 4]).buffer;
    expect(await imageKey(a, { s: 1 })).toBe(await imageKey(a.slice(0), { s: 1 }));
    expect(await imageKey(a, { s: 1 })).not.toBe(await imageKey(b, { s: 1 }));
    expect(await imageKey(a, { s: 1 })).not.toBe(await imageKey(a, { s: 2 }));
  });

  it('hands GLBs with the same image one texture, disposed with its last user', async () => {
    const p1 = fakeParser([[1, 2, 3], [9]]);
    const p2 = fakeParser([[7], [1, 2, 3]]);
    const s1 = sharedTexturesPlugin(p1.parser);
    const s2 = sharedTexturesPlugin(p2.parser);
    const a = await s1.loadTexture?.(0);
    const b = await s2.loadTexture?.(1);
    await s1.loadTexture?.(1);
    await s2.loadTexture?.(0);
    expect(a).toBe(b);
    expect(p1.loads).toEqual([0, 1]);
    expect(p2.loads).toEqual([0]); // its copy of [1,2,3] came from the first GLB
    expect(sharedTextureCount()).toBe(3);
    const dispose = vi.fn();
    a?.addEventListener('dispose', dispose);
    releaseSharedTextures(s1.keys);
    await Promise.resolve();
    expect(dispose).not.toHaveBeenCalled();
    expect(sharedTextureCount()).toBe(2);
    releaseSharedTextures(s2.keys);
    await new Promise((r) => setTimeout(r, 0));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(sharedTextureCount()).toBe(0);
  });

  it('falls back to the loader when sharing is off', () => {
    setMemoryFlags({ shareCharacterTextures: false });
    const p = fakeParser([[1]]);
    expect(sharedTexturesPlugin(p.parser).loadTexture?.(0)).toBeNull();
  });

  it('closes the decoded image after upload and keeps its size', () => {
    const close = vi.fn();
    const t = new THREE.Texture({ width: 64, height: 32, close } as unknown as ImageBitmap);
    releaseImageAfterUpload(t);
    t.onUpdate?.(t);
    expect(close).toHaveBeenCalledTimes(1);
    expect(t.image).toMatchObject({ width: 64, height: 32, data: null });
    t.dispose();
    expect(t.version).toBe(0);
  });
});
