import { createMockRound, type RoundData } from '@r6/shared';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyJobProgress, resetLoadSignals } from '../../data/loading';
import type { EngineContext } from '../engine/context';
import { equipmentCaps, setEquipmentCaps, warmFlags } from '../engine/warmFlags';
import { warmupsByName } from '../engine/warmups';
import { equipmentSignal, reportLibrary, resetEquipmentProgress } from '../equipment/progress';
import type { OpticsLibrary } from '../optics';
import { EquipmentPrefetch } from './equipment';
import type { RimUniforms } from './materials';

/** Gadget models by uid: a template, null (no build), or never (a load that does not finish). */
const models = new Map<string, THREE.Object3D | null | 'never'>();
vi.mock('../../data/gadgets', () => ({
  // a manifest for every uid with a build (null: no build)
  loadGadgets: async (uids: string[]) =>
    Object.fromEntries(uids.map((u) => [u, models.get(u) === null ? null : { model: `${u}.glb` }])),
  gadgetModel: (uid: string) => {
    const m = models.get(uid);
    if (m === 'never') return new Promise(() => {});
    return Promise.resolve(m ? { template: m } : null);
  },
  readyGadgetModel: (uid: string) => {
    const m = models.get(uid);
    return m && m !== 'never' ? { template: m } : null;
  },
  instantiateGadget: (m: { template: THREE.Object3D }) => m.template.clone(true),
  gadgetInfo: () => undefined,
}));
vi.mock('../../test/r6test', () => ({ registerTestHook: () => () => {} }));

const flush = () => new Promise((r) => setTimeout(r, 0));

function roundWith(uids: string[]): RoundData {
  const r = createMockRound(1); // a mock round: no held items to look up
  return {
    ...r,
    loadouts: [],
    misc: [],
    devices: uids.map(
      (assetUid, i) =>
        ({
          entityId: `d${i}`,
          kind: 'gadget',
          t: new Float32Array(1),
          pos: new Float32Array(3),
          spawn: 0,
          assetUid,
        }) as RoundData['devices'][number],
    ),
  };
}

let clock = 0;
let scene = { map: false, lighting: false, ghost: false };
let compiled: THREE.Object3D[] = [];
/** The `clipped` option of each compile. */
let clips: (string | undefined)[] = [];
let ctx: EngineContext;
let eq: EquipmentPrefetch;

beforeEach(() => {
  clock = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  scene = { map: false, lighting: false, ghost: false };
  compiled = [];
  clips = [];
  models.clear();
  models.set('700', new THREE.Group());
  models.set('701', new THREE.Group());
  models.set('999', null);
  models.set('702', 'never');
  ctx = {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(),
    map: { root: new THREE.Group() },
    compilePrograms: async (root: THREE.Object3D, _cam: unknown, opts?: { clipped?: string }) => {
      compiled.push(root);
      clips.push(opts?.clipped);
      return root;
    },
  } as unknown as EngineContext;
  const optics = {
    ready: false,
    progress: () => ({ done: 0, total: 0, missing: 0 }),
    playerWeapons: () => [],
  } as unknown as OpticsLibrary;
  eq = new EquipmentPrefetch(ctx, {
    optics,
    rim: () => ({}) as RimUniforms,
    character: () => undefined,
    charactersSettled: () => true,
    scene: () => scene,
  });
});

afterEach(() => {
  eq.dispose();
  resetEquipmentProgress();
  warmFlags.equipment = true;
  warmFlags.equipmentClip = true;
  warmFlags.midround = true;
  setEquipmentCaps(null);
  resetLoadSignals();
  vi.restoreAllMocks();
});

/** Steps and lets the loads and compiles settle, a few times. */
async function settle(n = 3): Promise<void> {
  for (let i = 0; i < n; i++) {
    eq.step();
    await flush();
  }
}

describe('EquipmentPrefetch', () => {
  it('loads the models, waits for the map, its lighting and the libraries, compiles, then completes', async () => {
    const r = roundWith(['700', '999']);
    eq.setRound(r);
    expect(equipmentSignal(r)).toMatchObject({
      total: 4,
      done: 0,
      complete: false,
      detail: 'Gadget models 0 / 2',
    });
    expect(warmupsByName().equipment ?? 0).toBe(1);
    await settle();
    expect(equipmentSignal(r)).toMatchObject({
      done: 2,
      missing: 1,
      complete: false,
      detail: 'Effects library',
    });
    expect(compiled).toHaveLength(0); // the map's lighting keys the programs: nothing compiles before it
    scene = { map: true, lighting: true, ghost: false };
    await settle();
    expect(compiled).toHaveLength(2); // the team light and the one model's template
    expect(equipmentSignal(r)?.complete).toBe(false); // the libraries
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    await settle();
    expect(equipmentSignal(r)).toMatchObject({
      total: 4,
      done: 4,
      missing: 1,
      warmTotal: 2,
      warmDone: 2,
      complete: true,
    });
    expect(equipmentSignal(r)?.timedOut).toBeUndefined();
    expect(warmupsByName().equipment ?? 0).toBe(0);
    const t = eq.stats().warm.timing;
    expect(t && t.startMs >= 0 && t.spanMs >= 0 && t.maxMs >= t.meanMs).toBe(true);
  });

  it('a round switch on the same map compiles only what is new; a new map compiles again', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    eq.setRound(roundWith(['700']));
    await settle();
    expect(compiled).toHaveLength(2);
    const r2 = roundWith(['700', '701']);
    eq.setRound(r2);
    await settle();
    expect(compiled).toHaveLength(3); // only 701's template
    expect(equipmentSignal(r2)).toMatchObject({ warmTotal: 3, warmDone: 3, complete: true });
    // the map is reloaded (another lighting): everything is compiled again, in the background
    (ctx as { map: unknown }).map = { root: new THREE.Group() };
    for (let i = 0; i < 6; i++) {
      clock += 200;
      await settle(1);
    }
    expect(compiled).toHaveLength(6);
  });

  it('never blocks: a model that does not load stops holding the screen once nothing progresses', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    const r = roundWith(['700', '702']);
    eq.setRound(r);
    await settle();
    expect(equipmentSignal(r)?.complete).toBe(false);
    // an extraction that reports progress keeps the screen up
    clock += equipmentCaps.stallMs - 1000;
    applyJobProgress({ jobId: 'j', kind: 'gadgets', state: 'running', phase: 'meshes', done: 1, total: 4 });
    clock += 2000;
    await settle(1);
    expect(equipmentSignal(r)?.complete).toBe(false);
    clock += equipmentCaps.stallMs;
    await settle(1);
    expect(equipmentSignal(r)).toMatchObject({ complete: true, timedOut: 1 });
    expect(warmupsByName().equipment ?? 0).toBe(0);
  });

  it('never blocks: a slow but steady warm-up ends at the warm cap', async () => {
    setEquipmentCaps({ warmMs: 5000, stallMs: 4000 });
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    const pending: (() => void)[] = [];
    (ctx as { compilePrograms: unknown }).compilePrograms = (root: THREE.Object3D) =>
      new Promise((res) => pending.push(() => res(root)));
    const r = roundWith(['700', '701']);
    eq.setRound(r);
    await settle();
    // one group finishes every 2 s (never a stall), but the warm-up as a whole is capped
    for (let i = 0; i < 2; i++) {
      clock += 2000;
      pending.shift()?.();
      await settle(1);
      expect(equipmentSignal(r)?.complete).toBe(false);
    }
    clock += 2000;
    await settle(1);
    expect(equipmentSignal(r)).toMatchObject({ complete: true, timedOut: 1 });
  });

  it('with the warm-up off the models still load, and nothing is compiled', async () => {
    warmFlags.equipment = false;
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    const r = roundWith(['700']);
    eq.setRound(r);
    await settle();
    expect(equipmentSignal(r)).toMatchObject({ done: 3, warmTotal: 0, complete: true });
    expect(compiled).toHaveLength(0);
  });

  it('releases the groups only an earlier round used, once the new round is through', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    eq.setRound(roundWith(['700', '701']));
    await settle();
    expect(eq.stats().warm.groups).toBe(3);
    const r2 = roundWith(['700']);
    eq.setRound(r2);
    await settle();
    expect(equipmentSignal(r2)?.complete).toBe(true);
    expect(eq.stats().warm.groups).toBe(2); // the team light and 700's template; 701's is gone
    expect(compiled).toHaveLength(3); // nothing compiled again
  });

  it('fails soft only on an extraction of its own models', async () => {
    scene = { map: true, lighting: true, ghost: true };
    const job = (jobId: string, key: string) =>
      applyJobProgress({
        jobId,
        kind: 'gadgets',
        key,
        state: 'error',
        phase: 'meshes',
        done: 0,
        total: 1,
        message: 'oodle failed',
      });
    const r = roundWith(['00700']);
    eq.setRound(r);
    job('x', '123'); // another lookup's job
    await settle();
    expect(equipmentSignal(r)).toMatchObject({ complete: true });
    expect(equipmentSignal(r)?.error).toBeUndefined();
    const r2 = roundWith(['00700']);
    eq.setRound(r2);
    job('y', '5,700'); // the round's own model (the main process drops leading zeros)
    await settle();
    expect(equipmentSignal(r2)).toMatchObject({ complete: true, error: 'oodle failed' });
  });

  it('a lighting that does not arrive does not hold the warm-up', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: false, ghost: false };
    const r = roundWith(['700']);
    eq.setRound(r);
    await settle();
    expect(compiled).toHaveLength(0);
    clock += equipmentCaps.stallMs + 1;
    await settle();
    expect(compiled).toHaveLength(2);
    expect(equipmentSignal(r)?.complete).toBe(true);
  });

  it('a barricade is also compiled holed and as its loose planks (the template keeps its material)', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    const wood = new THREE.MeshStandardMaterial({ name: 'g800_wood' });
    const tpl = new THREE.Group();
    tpl.add(new THREE.Mesh(new THREE.BoxGeometry(), wood));
    models.set('800', tpl);
    const q = { qx: 0, qy: 0, qz: 0, qw: 1 };
    const r: RoundData = {
      ...roundWith([]),
      misc: [{ kind: 'barricade', t: 0, pos: [1, 2, 3], entityId: 'b1', assetUid: '800', data: q }],
    };
    eq.setRound(r);
    await settle();
    expect(eq.stats().warm.keys).toEqual(['accent', 'tpl:800', 'holes:800', 'planks:800']);
    const holed = compiled[2].children[0] as THREE.Mesh;
    expect((holed.material as THREE.Material).name).toBe('g800_wood+holes');
    // planksFromModel's boards: a plain clone of the model's material (realBarricades.ts)
    const planks = compiled[3].children as THREE.Mesh[];
    expect(planks.length).toBeGreaterThan(1);
    expect(planks[0].name).toBe('plank0');
    const plank = planks[0].material as THREE.Material;
    expect(plank).not.toBe(wood);
    expect(plank.name).toBe('g800_wood');
    expect((tpl.children[0] as THREE.Mesh).material).toBe(wood);
    expect(eq.stats().materials).toContain('g800_wood+holes');
    expect(equipmentSignal(r)).toMatchObject({ warmTotal: 4, warmDone: 4, complete: true });
  });

  it('a reinforcement a hard breach cuts this round is compiled holed, metal style (unit 114)', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    const steel = new THREE.MeshStandardMaterial({ name: 'g417_steel' });
    const tpl = new THREE.Group();
    tpl.add(new THREE.Mesh(new THREE.BoxGeometry(), steel));
    const W = '417911061563'; // a wall reinforcement (forge name range)
    models.set(W, tpl);
    models.set('417911061564', new THREE.Group());
    const thermite = String(0x94688197c); // Exothermic Charge, damage category 5
    const r = roundWith([W, '417911061564']);
    r.events = [
      { kind: 'destruction', action: 'hole', t: 40, entityId: 'd0', damageUid: thermite, pos: [0, 0, 1] },
      { kind: 'destruction', action: 'hole', t: 41, entityId: 'd1', damageUid: '1', pos: [0, 0, 1] },
    ] as unknown as RoundData['events'];
    eq.setRound(r);
    await settle();
    expect(eq.stats().warm.keys).toContain(`rholes:${W}`);
    expect(eq.stats().warm.keys).not.toContain('rholes:417911061564'); // only shot: no cut
    expect(eq.stats().materials).toContain('g417_steel+holes');
    const holed = compiled.find((c) =>
      c.children.some(
        (m) => ((m as THREE.Mesh).material as THREE.Material | undefined)?.name === 'g417_steel+holes',
      ),
    );
    expect(holed).toBeDefined();
    // the template keeps its material
    expect((tpl.children[0] as THREE.Mesh).material).toBe(steel);
    // switched off: nothing of the kind is planned for the next round
    warmFlags.midround = false;
    eq.setRound({ ...r });
    await settle();
    expect(eq.stats().warm.keys.filter((k) => k.startsWith('rholes:'))).toEqual([]);
  });

  it('world groups compile their overhead (clipped) variants now, or later as the map does when switched off', async () => {
    reportLibrary('fx', 'off');
    reportLibrary('decals', 'loaded');
    scene = { map: true, lighting: true, ghost: false };
    eq.setRound(roundWith(['700']));
    await settle();
    expect(clips).toEqual(['now', 'now']);
    warmFlags.equipmentClip = false;
    eq.setRound(roundWith(['701']));
    await settle();
    expect(clips.slice(2)).toEqual(['later']); // the team light is reused; 701's template is new
  });

  it('the ghost map needs no libraries', async () => {
    scene = { map: true, lighting: true, ghost: true };
    const r = roundWith([]);
    eq.setRound(r);
    await settle();
    expect(equipmentSignal(r)).toMatchObject({ total: 0, complete: true });
  });
});
