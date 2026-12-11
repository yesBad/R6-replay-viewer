import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { cloneForCharacter, type RimUniforms } from '../characters/materials';
import { holedClone } from '../destruction/barricadeHoles';
import { planksFromModel } from '../destruction/realBarricades';
import { composePatch, type DestructionGpu } from '../destruction/shader';
import {
  applyLightingHook,
  hookedCount,
  hookTree,
  LIT_CLONES_DEFAULT,
  litCloneCount,
  litCloneFlags,
  programKeyCalls,
  setLitClones,
} from './lightingShader';

const rim = (): RimUniforms => ({
  uRimColor: { value: new THREE.Color(1, 0, 0) },
  uRimStrength: { value: 0.5 },
});
const lit = (k: string) => k.includes('r6lit-');
const hookedTemplate = () => {
  const m = new THREE.MeshStandardMaterial({ name: 'gadget' });
  applyLightingHook(m);
  return m;
};

afterEach(() => setLitClones(LIT_CLONES_DEFAULT));

describe('unit 151: clones of lit materials', () => {
  it('off: a plain clone of a hooked material keeps the flag and is never hooked (the old gap)', () => {
    setLitClones(false);
    const m = hookedTemplate();
    const c = m.clone();
    expect(c.userData.r6Lighting).toBe(true);
    expect(applyLightingHook(c)).toBe(true);
    expect(lit(c.customProgramCacheKey())).toBe(false);
    expect(litCloneCount()).toBe(0);
  });

  it('on: a plain clone is hooked once, with the same program key as its source', () => {
    setLitClones(true);
    const m = hookedTemplate();
    const c = m.clone();
    expect(applyLightingHook(c)).toBe(true);
    expect(c.customProgramCacheKey()).toBe(m.customProgramCacheKey());
    const k = c.customProgramCacheKey();
    expect(applyLightingHook(c)).toBe(true); // idempotent: the key is not extended again
    expect(c.customProgramCacheKey()).toBe(k);
    expect(litCloneCount()).toBeGreaterThanOrEqual(1);
  });

  it('on: a held gadget copy keys like a held weapon copy (shared rim + lit program)', () => {
    setLitClones(true);
    const r = rim();
    const gadget = cloneForCharacter(hookedTemplate(), r); // template hooked by the warm-up first
    const weapon = cloneForCharacter(new THREE.MeshStandardMaterial(), r); // weapon GLB material, never hooked
    applyLightingHook(gadget);
    applyLightingHook(weapon);
    expect(gadget.customProgramCacheKey()).toBe(weapon.customProgramCacheKey());
    expect(gadget.customProgramCacheKey()).toMatch(/^r6-rim\|r6lit-/);
  });

  it('on: clones that copied the hook themselves are not hooked twice', () => {
    setLitClones(true);
    const base = hookedTemplate();
    const holed = holedClone(
      base,
      new THREE.Texture(),
      new THREE.Matrix4(),
      new THREE.Vector4(),
      new THREE.Vector4(),
    );
    const k = holed.customProgramCacheKey();
    expect(lit(k)).toBe(true);
    const calls = programKeyCalls.n;
    expect(applyLightingHook(holed)).toBe(true);
    expect(programKeyCalls.n).toBe(calls); // the key check is no program derivation (unit 121 counter)
    expect(holed.customProgramCacheKey()).toBe(k);

    const variant = base.clone();
    composePatch(variant, base, { uniforms: {}, patchResult: null } as unknown as DestructionGpu, 'r6dest-x');
    const kv = variant.customProgramCacheKey();
    expect(applyLightingHook(variant)).toBe(true);
    expect(variant.customProgramCacheKey()).toBe(kv);
    expect(kv.match(/r6lit-/g)?.length).toBe(1);
  });

  it('switching off restores the copies it hooked; switching on hooks the copies passed over', () => {
    setLitClones(true);
    const m = hookedTemplate();
    const c = cloneForCharacter(m, rim());
    const before = hookedCount();
    applyLightingHook(c);
    expect(hookedCount()).toBe(before + 1);
    expect(lit(c.customProgramCacheKey())).toBe(true);
    const restored = setLitClones(false); // this copy and any earlier test's still alive
    expect(restored).toBeGreaterThanOrEqual(1);
    expect(c.customProgramCacheKey()).toBe('r6-rim');
    expect(hookedCount()).toBe(before + 1 - restored); // no longer recompiled by GI config changes
    const plain = m.clone();
    applyLightingHook(plain);
    expect(Object.hasOwn(plain, 'customProgramCacheKey')).toBe(false);
    expect(lit(m.customProgramCacheKey())).toBe(true); // the source keeps its own hook

    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), plain), new THREE.Mesh(new THREE.BoxGeometry(), c));
    expect(setLitClones(true)).toBe(restored + 1); // every copy seen while off (plus the plain clone), in a scene or not
    expect(lit(plain.customProgramCacheKey())).toBe(true);
    expect(c.customProgramCacheKey()).toMatch(/^r6-rim\|r6lit-/);
    expect(hookTree(root)).toBe(2); // counted, not wrapped again
    expect(c.customProgramCacheKey().match(/r6lit-/g)?.length).toBe(1);
  });

  it('break planks: lit at creation when on, the flagged unlit clone when off', () => {
    const model = () => {
      const o = new THREE.Group();
      o.add(new THREE.Mesh(new THREE.BoxGeometry(1, 2, 0.1), hookedTemplate()));
      return o;
    };
    const planksKey = () => {
      const o = model();
      const p = planksFromModel({ entityId: 'b1', frame: undefined as never }, o, o);
      const mesh = p?.pieces?.[0] as THREE.Mesh;
      const k = (mesh.material as THREE.Material).customProgramCacheKey();
      p?.dispose?.();
      return k;
    };
    setLitClones(true);
    expect(lit(planksKey())).toBe(true);
    setLitClones(false);
    expect(lit(planksKey())).toBe(false);
  });

  it('defaults to the documented state', () => {
    expect(litCloneFlags.on).toBe(LIT_CLONES_DEFAULT);
  });
});
