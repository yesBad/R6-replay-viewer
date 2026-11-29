import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { releaseAfterUpload } from './textures';

const bc1 = () =>
  new THREE.CompressedTexture(
    [{ data: new Uint8Array(8), width: 4, height: 4 }] as never,
    4,
    4,
    THREE.RGBA_S3TC_DXT1_Format,
  );

describe('releaseAfterUpload', () => {
  it('drops the CPU copy after the upload, keeps it before', () => {
    const tex = bc1();
    tex.needsUpdate = true;
    releaseAfterUpload(tex);
    expect(tex.mipmaps).toHaveLength(1);
    tex.onUpdate?.(tex); // what three calls once the texture is on the GPU
    expect(tex.mipmaps).toHaveLength(0);
    expect(tex.onUpdate).toBeNull();
  });

  it('a released texture, once disposed, never asks three for another upload', () => {
    // three's shared shadow depth material can keep a disposed map texture bound; with version > 0 three
    // would re-upload it from the released (empty) mip list and throw
    const tex = bc1();
    tex.needsUpdate = true;
    releaseAfterUpload(tex);
    tex.onUpdate?.(tex);
    expect(tex.version).toBeGreaterThan(0);
    tex.dispose();
    expect(tex.version).toBe(0);
  });

  it('a texture disposed before its upload keeps its version (three never saw it)', () => {
    const tex = bc1();
    tex.needsUpdate = true;
    releaseAfterUpload(tex);
    tex.dispose();
    expect(tex.version).toBe(1);
    expect(tex.mipmaps).toHaveLength(1);
  });
});
