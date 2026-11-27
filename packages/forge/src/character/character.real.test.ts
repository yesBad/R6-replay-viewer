/**
 * Real-data tests (R6_REAL=1): the installed game's operator records → skeleton manifest + GLBs.
 *
 * Geometry decoding belongs to unit 10 (`decodeMesh`). To validate the skinning path before that
 * lands, these tests inject `probeDecodeMesh`, a minimal TEST-ONLY reader for the skinned
 * CompiledMeshObject layout (float positions, unorm8 normals, half UVs, u8 joints / unorm8 weights,
 * u16 indices, 36-byte LOD records). Production code always uses `decodeMesh`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DecodedMesh, JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { boneHash } from './boneNames';
import { readSub } from './forgeRead';
import { buildCharacter } from './index';
import { KIND } from './records';
import { collectModel, resolveOperator, SLOT } from './resolve';

function half(h: number): number {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * 2 ** -14 * (m / 1024);
  if (e === 31) return m ? Number.NaN : s * Number.POSITIVE_INFINITY;
  return s * 2 ** (e - 15) * (1 + m / 1024);
}

/** TEST-ONLY skinned mesh reader (see file header). */
async function probeDecodeMesh(forge: Forge, uid: bigint): Promise<DecodedMesh | undefined> {
  const s = readSub(forge, uid);
  if (!s || s.kind !== KIND.mesh) return undefined;
  const p = s.payload;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const H = (i: number) => d.getUint32(12 + i * 4, true);
  if (H(0) !== 0xfc9e1595) return undefined;
  const stride = H(4);
  const vbBytes = H(5);
  const ibBytes = H(6);
  if (stride < 36 || vbBytes % stride) return undefined;
  const nv = vbBytes / stride;
  const vb = 96;
  const positions = new Float32Array(nv * 3);
  const normals = new Float32Array(nv * 3);
  const uv0 = new Float32Array(nv * 2);
  const joints = new Uint16Array(nv * 4);
  const weights = new Float32Array(nv * 4);
  for (let v = 0; v < nv; v++) {
    for (let k = 0; k < 3; k++) {
      positions[v * 3 + k] = d.getFloat32(vb + v * 12 + k * 4, true);
      normals[v * 3 + k] = p[vb + nv * 12 + v * 4 + k] / 127.5 - 1;
    }
    uv0[v * 2] = half(d.getUint16(vb + nv * 24 + v * 4, true));
    uv0[v * 2 + 1] = 1 - half(d.getUint16(vb + nv * 24 + v * 4 + 2, true));
    for (let k = 0; k < 4; k++) {
      joints[v * 4 + k] = p[vb + nv * (stride - 8) + v * 4 + k];
      weights[v * 4 + k] = p[vb + nv * (stride - 4) + v * 4 + k] / 255;
    }
  }
  const indices = new Uint32Array(ibBytes / 2);
  for (let i = 0; i < indices.length; i++) indices[i] = d.getUint16(vb + vbBytes + i * 2, true);
  let tab = vb;
  for (let i = 5; i <= 10; i++) tab += H(i);
  const lods: DecodedMesh['lods'] = [];
  for (let l = 0; l < H(14); l++) {
    const submeshes = [];
    for (let k = 0; k < H(16); k++) {
      const o = tab + (l * H(16) + k) * 36;
      if (o + 36 > p.length) break;
      submeshes.push({
        start: d.getUint32(o + 12, true) * 192,
        count: d.getUint32(o + 16, true) * 192,
        slot: d.getUint32(o + 20, true),
      });
    }
    lods.push({ submeshes });
  }
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < nv; v++)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], positions[v * 3 + k]);
      max[k] = Math.max(max[k], positions[v * 3 + k]);
    }
  return {
    uid,
    vertexCount: nv,
    positions,
    normals,
    uv0,
    joints,
    weights,
    indices,
    lods,
    bounds: { min, max },
  };
}

const THERMITE = '423855929';
const MORE = ['423855857', '423855921', '9147189187']; // Mute, Ash, Valkyrie

const env = testEnv();
describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('characters (real game data)', () => {
  let forge: Forge;
  const out = path.join(scratchDir('13'), 'real-test');
  const logs: string[] = [];
  const ctx = (): JobContext => ({
    forge,
    cacheDir: out,
    jobId: 'test',
    kind: 'characters',
    force: true,
    textureTier: 1,
    progress: () => {},
    log: (m) => logs.push(m),
  });

  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.reader.close());

  it('resolves Thermite: 103-joint body binding, Hips at z 1.010', () => {
    const op = resolveOperator(forge, THERMITE);
    expect(op).toBeDefined();
    const body = op?.items.find((i) => i.slot === SLOT.body);
    expect(body?.itemKind).toBe(KIND.itemBody);
    const parts = collectModel(forge, body?.groups[0] ?? []);
    const main = parts.bindings.reduce((a, b) => (b.bones.length > a.bones.length ? b : a));
    expect(main.bones.length).toBe(103);
    const hips = parts.skeletons.flatMap((s) => s.nodes).find((n) => n.hash === boneHash('Hips'));
    expect(hips?.modelPos[2]).toBeCloseTo(1.01, 2);
    expect(op?.items.some((i) => i.itemKind === KIND.itemWeapon)).toBe(true);
  });

  it('builds Thermite (body / head / first-person / weapons) with valid GLBs', async () => {
    const asset = await buildCharacter(ctx(), THERMITE, {
      deps: { decodeMesh: probeDecodeMesh },
      previews: true,
    });
    const dir = path.join(out, 'characters', THERMITE);
    expect(asset.body?.bones).toBe(103);
    const bones = asset.skeleton.bones;
    expect(bones.length).toBeGreaterThanOrEqual(103);
    const by = (n: string) => bones.find((b) => b.name === n);
    expect(Math.abs((by('Hips')?.bindPos?.[2] ?? 0) - 1.01)).toBeLessThan(0.005);
    expect(by('Head')?.bindPos?.[2]).toBeGreaterThan(1.55);
    expect(Math.abs(by('LeftHand')?.bindPos?.[0] ?? 0)).toBeGreaterThan(0.3); // A-pose, arms out
    expect(by('LeftHand')?.bindPos?.[0]).toBeLessThan(0); // left = −X
    expect(asset.sockets).toEqual({ rightHand: 'RightHand', leftHand: 'LeftHand', head: 'Head' });
    for (const [i, b] of bones.entries()) expect(b.parent).toBeLessThan(i);
    expect(asset.heights?.head).toBeGreaterThan(1.7);
    expect(asset.heights?.head).toBeLessThan(1.95);
    expect(asset.weapons.length).toBeGreaterThanOrEqual(1);
    for (const w of asset.weapons) {
      expect(w.lengthM).toBeGreaterThan(0.1);
      expect(w.lengthM).toBeLessThan(1.5);
    }
    expect(asset.weapons.find((w) => w.slot === SLOT.primary)?.lengthM).toBeGreaterThan(0.5);

    const io = new NodeIO();
    for (const file of ['body.glb', 'head.glb', 'fparms.glb']) {
      const doc = await io.readBinary(new Uint8Array(fs.readFileSync(path.join(dir, file))));
      const root = doc.getRoot();
      const skins = root.listSkins();
      expect(skins.length).toBeGreaterThan(0);
      for (const s of skins) expect(s.getInverseBindMatrices()?.getCount()).toBe(s.listJoints().length);
      let zMin = Infinity;
      let zMax = -Infinity;
      for (const mesh of root.listMeshes())
        for (const prim of mesh.listPrimitives()) {
          const pos = prim.getAttribute('POSITION')?.getArray() as Float32Array;
          const nrm = prim.getAttribute('NORMAL')?.getArray() as Float32Array;
          const wgt = prim.getAttribute('WEIGHTS_0')?.getArray() as Float32Array;
          const idx = prim.getIndices()?.getArray() as Uint16Array | Uint32Array;
          const nv = pos.length / 3;
          let maxIdx = 0;
          for (const i of idx) if (i > maxIdx) maxIdx = i;
          expect(maxIdx).toBeLessThan(nv);
          for (let v = 0; v < nv; v += 97) {
            expect(Math.hypot(nrm[v * 3], nrm[v * 3 + 1], nrm[v * 3 + 2])).toBeCloseTo(1, 3);
            expect(wgt[v * 4] + wgt[v * 4 + 1] + wgt[v * 4 + 2] + wgt[v * 4 + 3]).toBeCloseTo(1, 4);
          }
          for (let v = 0; v < nv; v++) {
            zMin = Math.min(zMin, pos[v * 3 + 2]);
            zMax = Math.max(zMax, pos[v * 3 + 2]);
          }
        }
      // every part stands upright in the model frame (feet near 0, top below 2 m)
      expect(zMax).toBeLessThan(2.1);
      expect(zMin).toBeGreaterThan(file === 'head.glb' ? 1.2 : -0.1);
      if (file !== 'head.glb') expect(zMax - zMin).toBeGreaterThan(1.4);
      if (file === 'body.glb') expect(skins[0].listJoints().length).toBe(103);
    }
    expect(fs.statSync(path.join(dir, 'preview_front.png')).size).toBeGreaterThan(1000);
    expect(fs.statSync(path.join(dir, 'preview_side.png')).size).toBeGreaterThan(1000);
  });

  it('builds the skeleton manifest with the production decoder (geometry optional)', async () => {
    const asset = await buildCharacter({ ...ctx(), cacheDir: path.join(out, 'default-deps') }, THERMITE);
    expect(asset.skeleton.bones.length).toBeGreaterThanOrEqual(103);
    const hips = asset.skeleton.bones.find((b) => b.name === 'Hips');
    expect(Math.abs((hips?.bindPos?.[2] ?? 0) - 1.01)).toBeLessThan(0.005);
  });

  it.each(MORE)('builds operator %s in under 60 s', async (hero) => {
    const t0 = performance.now();
    const asset = await buildCharacter(ctx(), hero, {
      deps: { decodeMesh: probeDecodeMesh },
      previews: true,
    });
    expect(performance.now() - t0).toBeLessThan(60_000);
    expect(asset.body?.bones).toBeGreaterThan(50);
    expect(asset.head).toBeDefined();
    const hips = asset.skeleton.bones.find((b) => b.name === 'Hips');
    expect(hips?.bindPos?.[2]).toBeGreaterThan(0.85);
    expect(hips?.bindPos?.[2]).toBeLessThan(1.15);
    expect(Object.keys(asset.sockets).length).toBe(3);
  });
});
