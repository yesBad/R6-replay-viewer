/**
 * Unit 34: `MapSceneManifest.breakables` and hidden `fragment` groups from synthetic input — kinds,
 * surfaces, the [placementGroup, instanceIndex] pair invariant against the final placements, the
 * validator's breakable checks, and scenes without a breakables table.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type BreakableKind, createMockMapScene, type MapBreakable, type MapSceneManifest } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import {
  type BreakableMember,
  type BreakableObject,
  buildBreakables,
  classifyBreakable,
  orientedBox,
} from './breakables';
import { buildSceneData, type SceneWriter } from './builder';
import { optionsHash } from './cache';
import { decodeInstances, filesFromRecord, loadBuffers } from './files';
import { BREAKABLE, createSyntheticSource, SURFACE_TYPE, SYNTHETIC_WORLD_ID } from './fixture';
import {
  BREAKABLE_COLORS,
  breakablePreviewMeshes,
  scenePreviewMeshes,
  writeBreakablePreviews,
} from './preview';
import { type MapSceneBuildOptions, resolveBuildOptions } from './types';
import { validateMapScene } from './validate';

async function build(opts: MapSceneBuildOptions = {}, breakables = true) {
  const files: Record<string, Uint8Array> = {};
  const writer: SceneWriter = {
    write: (uri, chunks) => {
      const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
      let at = 0;
      for (const c of chunks) {
        out.set(c, at);
        at += c.length;
      }
      files[uri] = out;
    },
  };
  const source = createSyntheticSource({ breakables });
  const o = resolveBuildOptions({ cellSize: 16, ...opts }, 1);
  const built = await buildSceneData(source, SYNTHETIC_WORLD_ID, o, optionsHash(o), writer, {
    progress: () => {},
    log: () => {},
  });
  return { ...built, files, source };
}

const byEntity = (m: MapSceneManifest, uid: bigint) =>
  m.breakables?.find((b) => b.entityUid === uid.toString()) as MapBreakable;

const pairs = (flat: number[] | undefined) => {
  const out: [number, number][] = [];
  for (let k = 0; k + 1 < (flat?.length ?? 0); k += 2)
    out.push([(flat as number[])[k], (flat as number[])[k + 1]]);
  return out;
};

describe('mapscene breakables (unit 34)', () => {
  it('lists every object once with kinds from the data', async () => {
    const { manifest, report, source } = await build();
    const infoKey = (k: number) => source.instances.find((i) => i.breakableGroup === k)?.entityUid as bigint;
    const kind = (k: number) => byEntity(manifest, infoKey(k));
    expect(kind(BREAKABLE.softWall)).toMatchObject({ kind: 'wall', procedural: true });
    expect(kind(BREAKABLE.legacyA)).toMatchObject({ kind: 'wall', procedural: true });
    expect(kind(BREAKABLE.studs)).toMatchObject({ kind: 'wall', procedural: false });
    expect(kind(BREAKABLE.floor)).toMatchObject({ kind: 'floor', procedural: true });
    expect(kind(BREAKABLE.hatch)).toMatchObject({ kind: 'hatch', procedural: true });
    expect(kind(BREAKABLE.window)).toMatchObject({ kind: 'window', procedural: true });
    expect(kind(BREAKABLE.crateA)).toMatchObject({ kind: 'prop', procedural: false });
    expect(kind(BREAKABLE.bottle)).toMatchObject({ kind: 'glass', procedural: false });
    expect(kind(BREAKABLE.pieceless)).toMatchObject({ kind: 'prop', procedural: true });
    // the object whose only mesh is missing is dropped; ids are the array order
    expect(byEntity(manifest, infoKey(BREAKABLE.missing))).toBeUndefined();
    expect(manifest.breakables?.map((b) => b.id)).toEqual(manifest.breakables?.map((_, i) => i));
    expect(report.breakables).toMatchObject({
      objects: 11,
      dropped: 1,
      withPieces: 6,
      fragmentInstances: 17,
    });
    expect(report.breakables?.byKind).toMatchObject({
      wall: 4,
      floor: 1,
      hatch: 1,
      window: 1,
      glass: 1,
      prop: 3,
    });
    expect(kind(BREAKABLE.softWall).surfaceTypes).toEqual([SURFACE_TYPE.drywall.toString()]);
  });

  it('pairs name the final placements: intact in normal groups, pieces in fragment groups', async () => {
    const { manifest, files, source } = await build();
    const buffers = loadBuffers(manifest, filesFromRecord(files));
    const matrices = manifest.placements.map((p) => decodeInstances(buffers, p));
    const owned = new Set<string>();
    for (const b of manifest.breakables ?? []) {
      const src = source.instances.filter((i) => i.entityUid.toString() === b.entityUid);
      for (const [what, list] of [
        ['intact', b.intact],
        ['fragments', b.fragments],
      ] as const) {
        for (const [g, i] of pairs(list)) {
          const p = manifest.placements[g];
          expect(p.kind).toBe('breakable');
          expect(p.fragment === true).toBe(what === 'fragments');
          expect(i).toBeLessThan(p.count);
          expect(p.entityUids?.[i]).toBe(b.entityUid);
          const m = Array.from(matrices[g].subarray(i * 16, i * 16 + 16));
          // the instance is one of the object's own source instances (same entity matrix)
          expect(src.some((s) => s.matrix.every((v, k) => Math.abs(v - m[k]) < 1e-5))).toBe(true);
          const key = `${g}:${i}`;
          expect(owned.has(key)).toBe(false);
          owned.add(key);
        }
      }
    }
    // every breakable instance of the scene belongs to exactly one object
    const total = manifest.placements.filter((p) => p.kind === 'breakable').reduce((s, p) => s + p.count, 0);
    expect(owned.size).toBe(total);
    expect(validateMapScene(manifest, filesFromRecord(files)).errors).toEqual([]);
  });

  it('never merges pieces and instances them across objects', async () => {
    const { manifest, source } = await build({ merge: true, mergeSmallVertexBudget: 1e9 });
    const frag = manifest.placements.filter((p) => p.fragment);
    expect(frag.length).toBeGreaterThan(0);
    expect(frag.every((p) => p.kind === 'breakable')).toBe(true);
    expect(frag.reduce((s, p) => s + p.count, 0)).toBe(source.instances.filter((i) => i.fragment).length - 0);
    // the crates share their piece mesh: one fragment group holds pieces of both objects
    const crateUids = [BREAKABLE.crateA, BREAKABLE.crateB].map((k) =>
      source.instances.find((i) => i.breakableGroup === k)?.entityUid.toString(),
    );
    const shared = frag.find((p) => crateUids.every((u) => p.entityUids?.includes(u as string)));
    expect(shared?.count).toBe(8);
    expect(shared?.breakableGroup).toBeUndefined(); // two owners
    // single-owner groups name their object
    for (const p of manifest.placements.filter((x) => x.breakableGroup !== undefined)) {
      const b = manifest.breakables?.[p.breakableGroup as number];
      expect(p.entityUids?.every((u) => u === b?.entityUid)).toBe(true);
    }
  });

  it('fills surfaces from the authored frames (world space, canonical axes)', async () => {
    const { manifest, source } = await build();
    const of = (k: number) =>
      byEntity(manifest, source.instances.find((i) => i.breakableGroup === k)?.entityUid as bigint);
    const wall = of(BREAKABLE.softWall).surface;
    expect(wall?.center).toEqual([2, -2, 1.5]);
    expect(Math.abs(wall?.normal[1] ?? 0)).toBeCloseTo(1, 5);
    expect(wall?.size).toEqual([4, 3]);
    expect(wall?.thickness).toBeCloseTo(0.02, 5);
    expect(wall?.u?.[2]).toBe(0); // horizontal u on upright surfaces → size = (width, height)
    const floor = of(BREAKABLE.floor);
    expect(floor.surface).toMatchObject({
      center: [-4, -3, 3.51],
      normal: [0, 0, 1],
      size: [6, 4],
      outlineVertices: 8,
    });
    const hatch = of(BREAKABLE.hatch);
    expect(hatch.surfaces).toHaveLength(2);
    expect(hatch.surfaces?.map((s) => s.piece).sort()).toEqual([0, 1]); // the two boards
    expect(hatch.surfaces?.map((s) => s.normal[2]).sort()).toEqual([-1, 1]);
    expect(hatch.surface?.size).toEqual([1.97, 1.97]);
    const win = of(BREAKABLE.window).surface;
    expect(Math.abs(win?.normal[0] ?? 0)).toBeCloseTo(1, 5);
    expect(win?.size).toEqual([1.4, 1.1]);
    expect(win?.piece).toBe(0);
    // pieceless object without authored frames: surface from the visual's thin axis
    const legacy = of(BREAKABLE.legacyB).surface;
    expect(legacy).toMatchObject({ normal: [1, 0, 0], size: [6, 3.2] });
    expect(legacy?.thickness).toBeCloseTo(0.3, 4);
    // pre-fractured objects without authored surfaces have none
    expect(of(BREAKABLE.studs).surface).toBeUndefined();
    expect(of(BREAKABLE.crateA).surface).toBeUndefined();
  });

  it('previews colour the intact visuals by kind and leave fragment groups out', async () => {
    const { manifest, files } = await build();
    const f = filesFromRecord(files);
    const meshes = breakablePreviewMeshes(manifest, f);
    const intact = (manifest.breakables ?? []).reduce((s, b) => s + b.intact.length / 2, 0);
    expect(meshes.reduce((s, m) => s + (m.instances?.length ?? 0), 0)).toBe(intact);
    expect(new Set(meshes.map((m) => m.color))).toEqual(
      new Set(
        ['wall', 'floor', 'hatch', 'window', 'glass', 'prop'].map(
          (k) => BREAKABLE_COLORS[k as BreakableKind],
        ),
      ),
    );
    const pieces = breakablePreviewMeshes(manifest, f, { pieces: true });
    expect(pieces.reduce((s, m) => s + (m.instances?.length ?? 0), 0)).toBe(17);
    // the regular scene preview shows the intact scene only
    const all = scenePreviewMeshes(manifest, f).reduce((s, m) => s + (m.instances?.length ?? 0), 0);
    const visible = manifest.placements.filter((p) => !p.fragment).reduce((s, p) => s + p.count, 0);
    expect(all).toBe(visible);
    const dir = scratchDir('34-breakables-tests');
    const out = writeBreakablePreviews(
      { ...manifest, floors: undefined },
      f,
      path.join(dir, 'synthetic'),
      128,
    );
    expect(out.map((x) => path.basename(x))).toEqual([
      'synthetic-breakables-top.png',
      'synthetic-breakables-side.png',
    ]);
    for (const x of out) expect(fs.statSync(x).size).toBeGreaterThan(100);
  });

  it('derives objects from breakableGroup for sources without a table', async () => {
    const { manifest, files } = await build({}, false);
    expect(manifest.breakables).toHaveLength(2);
    expect(manifest.breakables?.every((b) => b.kind === 'wall' && b.procedural && !b.fragments)).toBe(true);
    expect(manifest.placements.some((p) => p.fragment)).toBe(false);
    expect(validateMapScene(manifest, filesFromRecord(files)).errors).toEqual([]);
  });

  it('validator: scenes without breakables load; broken tables are rejected', async () => {
    // the mock scene carries a breakables table (unit 35); with and without it, it validates
    const mock = createMockMapScene();
    expect(mock.manifest.breakables?.length).toBeGreaterThan(0);
    expect(validateMapScene(mock.manifest, filesFromRecord(mock.files)).errors).toEqual([]);
    const bare: MapSceneManifest = JSON.parse(JSON.stringify(mock.manifest));
    delete bare.breakables;
    for (const p of bare.placements) {
      delete p.fragment;
      delete p.breakableGroup;
    }
    expect(validateMapScene(bare, filesFromRecord(mock.files)).errors).toEqual([]);

    const { manifest, files } = await build();
    const f = filesFromRecord(files);
    const legacy: MapSceneManifest = JSON.parse(JSON.stringify(manifest));
    delete legacy.breakables;
    for (const p of legacy.placements) {
      delete p.fragment;
      delete p.breakableGroup;
    }
    expect(validateMapScene(legacy, f).errors).toEqual([]);

    const broken = (mutate: (m: MapSceneManifest) => void) => {
      const m: MapSceneManifest = JSON.parse(JSON.stringify(manifest));
      mutate(m);
      return validateMapScene(m, f).errors.join('\n');
    };
    const list = (m: MapSceneManifest) => m.breakables as MapBreakable[];
    const withPieces = (m: MapSceneManifest) => list(m).find((b) => b.fragments?.length) as MapBreakable;
    expect(broken((m) => list(m)[0].intact.push(9999, 0))).toMatch(/names no instance/);
    expect(broken((m) => list(m)[0].intact.push(...(withPieces(m).fragments?.slice(0, 2) ?? [])))).toMatch(
      /is a fragment group|already belongs/,
    );
    expect(broken((m) => list(m)[1].intact.push(...list(m)[0].intact.slice(0, 2)))).toMatch(
      /already belongs/,
    );
    expect(broken((m) => withPieces(m).fragments?.splice(0, 2))).toMatch(/belong to no breakable/);
    expect(
      broken((m) => {
        const p = m.placements.find((x) => x.kind === 'static');
        if (p) p.fragment = true;
      }),
    ).toMatch(/fragment on static/);
    expect(
      broken((m) => {
        const b = list(m).find((x) => x.surface) as MapBreakable;
        if (b.surface) b.surface.normal = [0, 0, 2];
        if (b.surfaces) b.surfaces[0] = b.surface as NonNullable<MapBreakable['surface']>;
      }),
    ).toMatch(/normal not a unit vector/);
    expect(broken((m) => (list(m)[0].kind = 'door' as MapBreakable['kind']))).toMatch(/kind door/);
    expect(broken((m) => (list(m)[2].id = 7))).toMatch(/id 7/);
    expect(broken((m) => (m.placements[0].breakableGroup = 999))).toMatch(/breakableGroup 999/);
  });
});

describe('breakable classification', () => {
  const member = (
    size: [number, number, number],
    at: [number, number, number],
    glass = false,
  ): BreakableMember => ({
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...at, 1],
    local: {
      min: size.map((s) => -s / 2) as [number, number, number],
      max: size.map((s) => s / 2) as [number, number, number],
    },
    aabb: {
      min: size.map((s, k) => at[k] - s / 2) as [number, number, number],
      max: size.map((s, k) => at[k] + s / 2) as [number, number, number],
    },
    triangles: 12,
    glassTriangles: glass ? 12 : 0,
    pair: [0, 0],
  });
  const obj = (o: Partial<BreakableObject>): BreakableObject => ({
    key: 0,
    entityUid: 1n,
    intact: [],
    fragments: [],
    pieceless: true,
    ...o,
  });

  it('oriented box follows the entity axes', () => {
    const b = orientedBox([member([2, 0.2, 3], [1, 2, 3])]);
    expect(b?.dims.map((v) => +v.toFixed(5))).toEqual([2, 0.2, 3]);
    expect(b?.center.map((v) => +v.toFixed(5))).toEqual([1, 2, 3]);
  });

  it('upright pre-fractured slabs ≥ 2 m are walls, smaller ones props, big volumes other', () => {
    const studs = obj({
      intact: [member([2, 0.17, 3], [0, 0, 1.5])],
      fragments: [member([0.1, 0.17, 3], [0, 0, 1.5])],
      pieceless: false,
    });
    expect(classifyBreakable(studs)).toMatchObject({ kind: 'wall', procedural: false, surfaces: [] });
    const panel = obj({
      intact: [member([1.2, 0.05, 1.5], [0, 0, 1])],
      fragments: [member([0.5, 0.05, 0.5], [0, 0, 1])],
      pieceless: false,
    });
    expect(classifyBreakable(panel).kind).toBe('prop');
    const car = obj({
      intact: [member([4.3, 2.6, 1.3], [0, 0, 1])],
      fragments: [member([1, 1, 1], [0, 0, 1])],
      pieceless: false,
    });
    expect(classifyBreakable(car).kind).toBe('other');
  });

  it('glass: upright panes are windows, the rest glass; flat pieceless slabs are floors', () => {
    expect(classifyBreakable(obj({ intact: [member([1.4, 0.02, 1.1], [0, 0, 1], true)] })).kind).toBe(
      'window',
    );
    expect(classifyBreakable(obj({ intact: [member([0.1, 0.1, 0.3], [0, 0, 1], true)] })).kind).toBe('glass');
    const flat = classifyBreakable(obj({ intact: [member([3, 2, 0.02], [0, 0, 4])] }));
    expect(flat).toMatchObject({ kind: 'floor', procedural: true });
    expect(flat.surfaces[0]).toMatchObject({ normal: [0, 0, 1], size: [3, 2], thickness: 0.02 });
  });

  it('buildBreakables drops objects without instances and counts rules', () => {
    const r = buildBreakables([
      obj({ key: 3, intact: [member([0.3, 0.3, 0.3], [0, 0, 0])] }),
      obj({ key: 5 }),
    ]);
    expect(r.breakables).toHaveLength(1);
    expect(r.idByKey.get(3)).toBe(0);
    expect(r.idByKey.has(5)).toBe(false);
    expect(r.stats).toMatchObject({ objects: 1, dropped: 1, procedural: 1 });
    expect(r.stats.rules['pieceless:prop']).toBe(1);
  });
});
