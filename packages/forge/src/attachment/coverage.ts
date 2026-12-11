/**
 * Weapon and optic coverage of one install (unit 129): every replay weapon part goes through the app's own
 * path (`buildAttachment`: resolve, decode, GLB, manifest) and the output is validated. The parts come from
 * `bun run --cwd packages/rec-parser cli weapon-parts <MatchReplay> --out parts.json`; operators' own weapons
 * (the character export's `weapon_<slot>.glb`, what the app draws when a replay weapon is missing) are checked
 * through the same item → model → mesh chain (`checkOperatorWeapons`).
 *
 * Verdicts per part key: `ok`, `empty` (a "no attachment" item or a placeholder without a model: nothing to
 * draw, as in game), `fail` (the app would draw the proxy, or nothing, where the game draws a model).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AttachmentAsset, AttachmentRole } from '@r6/shared';
import { kindOf, readSub } from '../character/forgeRead';
import { KIND, scanU64Refs } from '../character/records';
import { collectModel, resolveOperator } from '../character/resolve';
import type { JobContext } from '../contracts';
import type { Forge } from '../core/forge';
import { readMeshPayload, tryDecodeMeshPayload } from '../mesh';
import { attachmentKey, buildAttachment } from './build';
import { recordStrings } from './records';

/** Weapon item → its display-name record (`7642A4E9`: "REMINGTON R4", then the description). */
export const KIND_WEAPON_NAME = 0x7642a4e9;

/** Names of the placeholder weapon items some operator records still point to. */
export const PLACEHOLDER_WEAPON = /NULL WEAPON|DO_NOT_USE/i;

/** The game's own name of a weapon item (`1C5C0E2D`), e.g. "REMINGTON R4" for the R4-C. */
export function weaponItemName(forge: Forge, itemUid: bigint): string | undefined {
  const it = readSub(forge, itemUid);
  if (!it) return undefined;
  const refs = scanU64Refs(
    it.payload,
    (v) => forge.index.has(v) && kindOf(forge, v) === KIND_WEAPON_NAME,
    itemUid,
  );
  for (const r of refs) {
    const s = readSub(forge, r);
    const name = s ? recordStrings(s.payload)[0] : undefined;
    if (name) return name;
  }
  return undefined;
}

/** One weapon of `cli weapon-parts` (rec-parser `ReplayWeaponParts`, kept structural: no package dependency). */
export interface CoverageWeapon {
  code: number;
  season?: string;
  slot: number;
  weapon?: string;
  weaponHash?: string;
  operator?: string;
  parts: Partial<Record<AttachmentRole, string>>;
  skin?: string;
  rounds: number;
}

export type Verdict = 'ok' | 'empty' | 'fail';

export interface GlbCheck {
  ok: boolean;
  error?: string;
  meshes: number;
  primitives: number;
  images: number;
}

/**
 * Structural check of a GLB: header, chunk table, every primitive's POSITION accessor and every buffer view
 * inside the BIN chunk: what three's GLTFLoader needs to turn the file into meshes.
 */
export function checkGlb(buf: Uint8Array): GlbCheck {
  const out: GlbCheck = { ok: false, meshes: 0, primitives: 0, images: 0 };
  const fail = (error: string): GlbCheck => ({ ...out, error });
  if (buf.length < 20) return fail(`GLB too short (${buf.length} B)`);
  const d = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (d.getUint32(0, true) !== 0x46546c67) return fail('not a GLB (magic)');
  if (d.getUint32(4, true) !== 2) return fail(`GLB version ${d.getUint32(4, true)}`);
  if (d.getUint32(8, true) !== buf.length)
    return fail(`GLB length ${d.getUint32(8, true)} ≠ file ${buf.length}`);
  const jsonLen = d.getUint32(12, true);
  if (d.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > buf.length) return fail('GLB JSON chunk');
  let gltf: {
    meshes?: { primitives?: { attributes?: Record<string, number>; indices?: number }[] }[];
    accessors?: { count?: number }[];
    bufferViews?: { byteOffset?: number; byteLength: number }[];
    images?: unknown[];
  };
  try {
    gltf = JSON.parse(new TextDecoder().decode(buf.subarray(20, 20 + jsonLen)));
  } catch (e) {
    return fail(`GLB JSON: ${(e as Error).message}`);
  }
  let binLen = 0;
  const binAt = 20 + jsonLen;
  if (binAt + 8 <= buf.length && d.getUint32(binAt + 4, true) === 0x004e4942)
    binLen = d.getUint32(binAt, true);
  if (binAt + 8 + binLen > buf.length) return fail('GLB BIN chunk past the end');
  for (const [i, v] of (gltf.bufferViews ?? []).entries())
    if ((v.byteOffset ?? 0) + v.byteLength > binLen) return fail(`buffer view ${i} past the BIN chunk`);
  out.meshes = gltf.meshes?.length ?? 0;
  out.images = gltf.images?.length ?? 0;
  for (const m of gltf.meshes ?? [])
    for (const p of m.primitives ?? []) {
      out.primitives++;
      const pos = p.attributes?.POSITION;
      const acc = pos !== undefined ? gltf.accessors?.[pos] : undefined;
      if (!acc?.count) return fail('primitive without positions');
      if (p.indices !== undefined && !gltf.accessors?.[p.indices]) return fail('primitive indices accessor');
    }
  if (!out.primitives) return fail('GLB without primitives');
  out.ok = true;
  return out;
}

export interface PartCheck {
  key: string;
  role: AttachmentRole | 'unknown';
  /** Role the loadout slot names (`parts` key). */
  expected: AttachmentRole;
  name?: string;
  verdict: Verdict;
  error?: string;
  /** Notes that are not failures (a skin the install doesn't hold, a model without textures). */
  notes: string[];
  triangles?: number;
  ms: number;
}

/**
 * Verdict of one built part (pure). `readFile` reads a file of the part's cache dir (`attachments/<key>/`):
 * the GLB and the reticle masks.
 */
export function judgePart(
  a: AttachmentAsset,
  expected: AttachmentRole,
  readFile: (name: string) => Uint8Array | undefined,
): Pick<PartCheck, 'verdict' | 'error' | 'notes'> {
  const notes: string[] = [];
  const fail = (error: string) => ({ verdict: 'fail' as const, error, notes });
  if (a.error) return fail(a.error);
  if (a.role !== expected) return fail(`role ${a.role}, the loadout slot is ${expected}`);
  if (a.equippedSkin?.missing) notes.push(`equipped skin: ${a.equippedSkin.missing} not installed`);
  const iron = a.role === 'sight' && a.sight?.category === 'iron';
  if (!a.model) {
    if (a.role === 'weapon') return fail('weapon without a model');
    if (a.role === 'sight' && !a.none && !iron && a.sight?.category)
      return fail(`${a.sight.category} sight without a model`);
    return { verdict: 'empty', notes };
  }
  const glb = readFile('model.glb');
  if (!glb) return fail('model.glb missing');
  const g = checkGlb(glb);
  if (!g.ok) return fail(g.error ?? 'bad GLB');
  if (!g.images) notes.push('no textures');
  if (a.role === 'weapon') {
    if (!a.weapon || !Object.keys(a.weapon.sockets).length) return fail('weapon without sockets');
  } else if (!a.mount) return fail('no mount socket');
  if (a.role === 'sight' && !iron && a.sight?.category) {
    if (!a.sight.aim) return fail('sight without an aim node');
    if (!a.sight.reticles.length) return fail('sight without a reticle');
    for (const r of a.sight.reticles) {
      const file = r.textureUrl?.split('/').pop();
      if (!file || !readFile(file)) return fail('reticle texture missing');
    }
    if (a.sight.category === 'magnifying' && !a.sight.lenses.some((l) => l.side === 'rear'))
      return fail('scope without an eyepiece lens');
  }
  return { verdict: 'ok', notes };
}

/** The keys the app asks for, per part: the plain uid, and `<uid>-<skin>` with the equipped skin (unit 85). */
export function coverageKeys(w: CoverageWeapon, skins: boolean): { key: string; role: AttachmentRole }[] {
  const out: { key: string; role: AttachmentRole }[] = [];
  for (const [role, uid] of Object.entries(w.parts) as [AttachmentRole, string][]) {
    if (!uid) continue;
    out.push({ key: uid, role });
    if (skins && w.skin) out.push({ key: `${uid}-${w.skin}`, role });
  }
  return out;
}

/** Build codes `coverage.real.test.ts` checks when `R6_COVERAGE_CODES` is unset: the Y11S3.3 corpus codes. */
export const DEFAULT_COVERAGE_CODES: readonly number[] = [10030685, 10048442];

/**
 * The weapons of a `cli weapon-parts` file to check for `R6_COVERAGE_CODES` (unit 141): build codes separated by
 * commas or spaces (`9429324,9636829`), or `all`; unset or blank = `DEFAULT_COVERAGE_CODES`. Throws on an entry
 * that is not a build code, and when any requested code has no weapon in the file (naming the codes the file has),
 * so a run pointed at old codes whose weapons are not in the file fails instead of checking less than asked.
 */
export function selectCoverageWeapons(
  weapons: readonly CoverageWeapon[],
  spec: string | undefined,
): { codes: number[] | 'all'; weapons: CoverageWeapon[] } {
  const raw = (spec ?? '').trim();
  const has = [...new Set(weapons.map((w) => w.code))].sort((a, b) => a - b);
  if (raw.toLowerCase() === 'all') {
    if (!weapons.length) throw new Error('R6_COVERAGE_CODES=all: the parts file has no weapons');
    return { codes: 'all', weapons: [...weapons] };
  }
  const entries = raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
  const bad = entries.filter((e) => !/^[1-9]\d{0,9}$/.test(e));
  if (bad.length)
    throw new Error(
      `R6_COVERAGE_CODES: not build codes: ${bad.join(', ')} (want e.g. 9429324,9636829 or all)`,
    );
  const codes = entries.length ? [...new Set(entries.map(Number))] : [...DEFAULT_COVERAGE_CODES];
  const absent = codes.filter((c) => !has.includes(c));
  if (absent.length)
    throw new Error(
      `R6_COVERAGE_CODES ${codes.join(',')}: no weapon of build ${absent.join(', ')} in the parts file (it has ${has.join(', ') || 'none'})`,
    );
  return { codes, weapons: weapons.filter((w) => codes.includes(w.code)) };
}

export interface CoverageOptions {
  /** Also build every part with its weapon's equipped skin. */
  skins?: boolean;
  /** Called after each part (progress). */
  onPart?: (c: PartCheck, done: number, total: number) => void;
}

/** Build (forced) and judge every distinct part key of `weapons` into `ctx.cacheDir`. */
export async function checkParts(
  ctx: JobContext,
  weapons: readonly CoverageWeapon[],
  opts: CoverageOptions = {},
): Promise<Map<string, PartCheck>> {
  const want = new Map<string, AttachmentRole>();
  for (const w of weapons) for (const k of coverageKeys(w, !!opts.skins)) want.set(k.key, k.role);
  const out = new Map<string, PartCheck>();
  let done = 0;
  for (const [key, expected] of [...want].sort(([a], [b]) => a.localeCompare(b))) {
    const t0 = performance.now();
    let c: PartCheck;
    try {
      const a = await buildAttachment({ ...ctx, force: true }, key);
      const dir = path.join(ctx.cacheDir, 'attachments', attachmentKey(key));
      const read = (f: string) => {
        try {
          return new Uint8Array(fs.readFileSync(path.join(dir, f)));
        } catch {
          return undefined;
        }
      };
      const item = a.weapon?.itemUid;
      c = {
        key,
        role: a.role,
        expected,
        name: a.name ?? (item && /^\d+$/.test(item) ? weaponItemName(ctx.forge, BigInt(item)) : undefined),
        ...judgePart(a, expected, read),
        triangles: a.model?.triangles,
        ms: 0,
      };
    } catch (e) {
      c = {
        key,
        role: 'unknown',
        expected,
        verdict: 'fail',
        error: `threw: ${(e as Error).message}`,
        notes: [],
        ms: 0,
      };
    }
    c.ms = Math.round(performance.now() - t0);
    out.set(key, c);
    opts.onPart?.(c, ++done, want.size);
  }
  return out;
}

export interface CoverageRow {
  /** Weapon name (`primary of <operator>` when the replay's weapon hash has no name), or the sight's name. */
  what: string;
  kind: 'weapon' | 'optic';
  /** Loadout weapons that use it. */
  loadouts: number;
  /** Distinct part keys by verdict. */
  ok: number;
  empty: number;
  fail: number;
  /** One line per distinct error (at most 4). */
  errors: string[];
  notes: string[];
}

/** Row name of a weapon: game-data's name, else the game's own (`gameName`), else slot and operator. */
export function rowName(
  w: Pick<CoverageWeapon, 'weapon' | 'slot' | 'operator' | 'weaponHash'>,
  gameName?: string,
): string {
  return (
    w.weapon ??
    (gameName ? `"${gameName.replace(/^!+/, '')}"` : undefined) ??
    `${w.slot === 2 ? 'primary' : 'secondary'} of ${w.operator ?? '?'} (hash ${w.weaponHash ?? '?'})`
  );
}

/**
 * Rows per weapon name (its loadouts and the verdicts of its body, barrel, grip, under-barrel and magazine
 * parts) and per sight name (that sight's verdicts). Failing rows first, then weapons, then by name.
 */
export function coverageRows(
  weapons: readonly CoverageWeapon[],
  parts: ReadonlyMap<string, PartCheck>,
  skins: boolean,
): CoverageRow[] {
  type Acc = CoverageRow & { seen: Set<string> };
  const rows = new Map<string, Acc>();
  const row = (what: string, kind: CoverageRow['kind']): Acc => {
    const k = `${kind}:${what}`;
    let r = rows.get(k);
    if (!r) {
      r = { what, kind, loadouts: 0, ok: 0, empty: 0, fail: 0, errors: [], notes: [], seen: new Set() };
      rows.set(k, r);
    }
    return r;
  };
  for (const w of weapons) {
    const wr = row(rowName(w, w.parts.weapon ? parts.get(w.parts.weapon)?.name : undefined), 'weapon');
    wr.loadouts++;
    const optics = new Set<Acc>();
    for (const { key, role } of coverageKeys(w, skins)) {
      const c = parts.get(key);
      if (!c) continue;
      const r =
        role === 'sight' && c.verdict !== 'empty' ? row(c.name ?? `sight ${key.split('-')[0]}`, 'optic') : wr;
      if (r !== wr) optics.add(r);
      if (r.seen.has(key)) continue;
      r.seen.add(key);
      r[c.verdict]++;
      if (c.error && r.errors.length < 4 && !r.errors.some((e) => e.endsWith(`: ${c.error}`)))
        r.errors.push(`${role} ${key}${c.name && r === wr ? ` (${c.name})` : ''}: ${c.error}`);
      for (const n of c.notes) if (!r.notes.includes(n)) r.notes.push(n);
    }
    for (const o of optics) o.loadouts++;
  }
  return [...rows.values()]
    .map(({ seen: _seen, ...r }) => r)
    .sort(
      (a, b) =>
        Number(b.fail > 0) - Number(a.fail > 0) ||
        b.kind.localeCompare(a.kind) ||
        a.what.localeCompare(b.what),
    );
}

export interface OperatorWeaponCheck {
  operator: string;
  heroName: string;
  slot: number;
  itemUid: string;
  verdict: Verdict;
  error?: string;
  bindings: number;
  triangles: number;
}

/**
 * The operators' own weapons (character export, unit 13): heroname → operator record → slot 2 / 3 item →
 * model → every binding's mesh decoded. What `weapon_<slot>.glb` is built from.
 */
export function checkOperatorWeapons(
  forge: Forge,
  operators: readonly { name: string; heroName: string }[],
): OperatorWeaponCheck[] {
  const out: OperatorWeaponCheck[] = [];
  for (const op of operators) {
    const base = { operator: op.name, heroName: op.heroName, bindings: 0, triangles: 0 };
    let res: ReturnType<typeof resolveOperator>;
    try {
      res = resolveOperator(forge, BigInt(op.heroName));
    } catch (e) {
      out.push({ ...base, slot: 0, itemUid: '', verdict: 'fail', error: (e as Error).message });
      continue;
    }
    if (!res) {
      out.push({ ...base, slot: 0, itemUid: '', verdict: 'fail', error: 'operator record not found' });
      continue;
    }
    for (const it of res.items) {
      if (it.slot !== 2 && it.slot !== 3) continue;
      const c: OperatorWeaponCheck = {
        ...base,
        slot: it.slot,
        itemUid: it.itemUid.toString(),
        verdict: 'ok',
      };
      out.push(c);
      if (it.itemKind !== KIND.itemWeapon) {
        // shields and gadgets in a weapon slot have their own builders
        c.verdict = 'empty';
        c.error = `item kind ${((it.itemKind ?? 0) >>> 0).toString(16).toUpperCase()}`;
        continue;
      }
      const g = it.groups.findIndex((x) => x.length);
      const bindings = g >= 0 ? collectModel(forge, it.groups[g]).bindings.filter((b) => b.meshUid) : [];
      c.bindings = bindings.length;
      if (!bindings.length) {
        // the operator record may name a placeholder ("!!NULL WEAPON", "POF9_DO_NOT_USE_YET"): nothing to draw
        const name = weaponItemName(forge, it.itemUid);
        c.verdict = name && PLACEHOLDER_WEAPON.test(name) ? 'empty' : 'fail';
        c.error = `${it.appearanceUid ? 'appearance without a model' : 'item without an appearance'}${name ? ` (${name})` : ''}`;
        continue;
      }
      for (const { meshUid } of bindings) {
        if (meshUid === undefined) continue;
        const r = readMeshPayload(forge, meshUid);
        const d = 'payload' in r ? tryDecodeMeshPayload(r.payload, meshUid) : r;
        if ('mesh' in d) {
          for (const sm of d.mesh.lods[0]?.submeshes ?? []) c.triangles += Math.round(sm.count / 3);
          continue;
        }
        c.verdict = 'fail';
        c.error = `mesh ${meshUid}: ${d.error}${'detail' in d && d.detail ? ` (${d.detail})` : ''}`;
        break;
      }
    }
  }
  return out;
}
