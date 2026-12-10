import { describe, expect, it } from 'vitest';
import type { MergedChunkData } from './batching';
import { shareChunkVertices } from './chunkShare';

/** A chunk of `nv` vertices (position x = `tag` + vertex), indices 0…nv-1, optionally with per-item LODs. */
function chunk(material: number, nv: number, tag: number, opts: { colors?: boolean; lod?: boolean } = {}) {
  const positions = new Float32Array(nv * 3);
  for (let v = 0; v < nv; v++) positions[v * 3] = tag + v;
  const index = new Uint16Array(nv);
  for (let v = 0; v < nv; v++) index[v] = nv - 1 - v;
  const d: MergedChunkData = {
    key: `${material}|main|${tag}#0`,
    material,
    category: 'main',
    cell: tag,
    positions,
    normals: new Int8Array(nv * 4).fill(tag % 100),
    uvs: new Float32Array(nv * 2).fill(tag),
    index,
    min: [0, 0, 0],
    max: [1, 1, 1],
    tris: nv / 3,
    placements: [tag],
  };
  if (opts.colors) d.colors = new Uint8Array(nv * 4).fill(tag % 200);
  if (opts.lod)
    d.lod = {
      fixed: new Uint16Array([0, 1, 2]),
      ranges: new Uint16Array([3, 4, 5]),
      start: new Uint32Array([0, 0, 0, 0]),
      count: new Uint32Array([3, 0, 0, 0]),
      levels: 4,
      sphere: new Float32Array(4),
      dist: new Float32Array(3),
      items: 1,
    };
  return d;
}

describe('shared chunk vertices', () => {
  it('moves a material’s chunks into one set of arrays: views, rebased indices and LOD ranges', () => {
    const a = chunk(7, 6, 0, { lod: true });
    const b = chunk(9, 3, 100);
    const c = chunk(7, 3, 200);
    const posA = Array.from(a.positions);
    const groups = shareChunkVertices([a, b, c], () => true);
    // material 9 has one chunk: left alone
    expect(groups.length).toBe(1);
    expect(b.share).toBeUndefined();
    const g = groups[0];
    expect([g.vertices, g.members]).toEqual([9, 2]);
    expect(a.share).toEqual({ group: 0, vbase: 0, nv: 6 });
    expect(c.share).toEqual({ group: 0, vbase: 6, nv: 3 });
    // the chunk's arrays are its range of the shared ones, with the same content
    expect(a.positions.buffer).toBe(g.positions.buffer);
    expect(c.positions.buffer).toBe(g.positions.buffer);
    expect(Array.from(a.positions)).toEqual(posA);
    expect(Array.from(g.positions.subarray(18, 21))).toEqual([200, 0, 0]);
    expect(Array.from(c.normals)).toEqual(new Array(12).fill(0));
    expect(Array.from(g.uvs.subarray(12))).toEqual(new Array(6).fill(200));
    // indices count from the chunk's first shared vertex
    expect(Array.from(a.index)).toEqual([5, 4, 3, 2, 1, 0]);
    expect(Array.from(c.index)).toEqual([8, 7, 6]);
    expect(Array.from(a.lod?.fixed ?? [])).toEqual([0, 1, 2]);
    expect(Array.from(a.lod?.ranges ?? [])).toEqual([3, 4, 5]);
  });

  it('LOD data of a later member is rebased too; groups past 65,535 vertices take 32-bit indices', () => {
    const a = chunk(1, 40000, 0);
    const b = chunk(1, 30000, 1, { lod: true });
    shareChunkVertices([a, b], () => true);
    expect(b.index).toBeInstanceOf(Uint32Array);
    expect(b.index[0]).toBe(40000 + 29999);
    expect(Array.from(b.lod?.fixed ?? [])).toEqual([40000, 40001, 40002]);
    expect(b.lod?.ranges).toBeInstanceOf(Uint32Array);
    expect(a.index).toBeInstanceOf(Uint32Array);
  });

  it('keys on vertex paint, skips ineligible and breakable-element chunks, caps a group’s vertices', () => {
    const painted = chunk(3, 3, 0, { colors: true });
    const plain = chunk(3, 3, 1);
    const painted2 = chunk(3, 3, 2, { colors: true });
    const skipped = chunk(3, 3, 3);
    const elems = chunk(3, 3, 4);
    elems.elems = new Uint16Array(3);
    const plain2 = chunk(3, 3, 5);
    const groups = shareChunkVertices([painted, plain, painted2, skipped, elems, plain2], (i) => i !== 3);
    expect(groups.length).toBe(2);
    expect([painted.share?.group, painted2.share?.group]).toEqual([0, 0]);
    expect(groups[0].colors).toBeDefined();
    expect([plain.share?.group, plain2.share?.group]).toEqual([1, 1]);
    expect(groups[1].colors).toBeUndefined();
    expect(skipped.share).toBeUndefined();
    expect(elems.share).toBeUndefined();
    // a cap of 6 vertices: three 3-vertex chunks make a group of two and a lone one
    const xs = [chunk(5, 3, 0), chunk(5, 3, 1), chunk(5, 3, 2)];
    const capped = shareChunkVertices(xs, () => true, 6);
    expect(capped.length).toBe(1);
    expect(xs.map((x) => x.share?.vbase)).toEqual([0, 3, undefined]);
  });
});
