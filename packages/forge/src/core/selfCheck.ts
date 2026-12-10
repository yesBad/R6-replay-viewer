/**
 * Unit 124: "Check game files". Small reads of representative resources, each answering pass / fail with what
 * was read or the error, so a broken Oodle DLL, a stale or lossy index, or a game build newer than the decoders
 * shows up in one place instead of as silent stand-ins (proxy guns, procedural clips). Every check reads a
 * handful of assets at most; none writes anything. The desktop app runs them one by one in a worker.
 */
import { resolveAttachment } from '../attachment/resolve';
import { collectModel, resolveOperator, SLOT } from '../character/resolve';
import { extractBankBlob } from '../sound/soundmap/forgeProvider';
import { parseBank } from '../sound/wwise';
import { KIND } from '../world/kinds';
import { toUid } from './bytes';
import type { Forge } from './forge';
import type { ForgeIndex } from './forgeIndex';

export interface SelfCheckResult {
  state: 'pass' | 'fail' | 'skip' | 'info';
  detail?: string;
}

/** The forges whose first block is decompressed: the data forge, the on-demand data, sound banks and media, one map. */
const MAIN_FORGE_RULES: RegExp[] = [
  /^datapc64\.forge$/i,
  /^datapc64_ondemand\.forge$/i,
  /_soundbank(?:_[\w-]+)?\.forge$/i,
  /_soundmedia(?:_[\w-]+)?\.forge$/i,
  /^datapc64_pvp\d+_/i,
];

/**
 * Names of the main forges present in the index (one per rule, in rule order). With the index data, only forges
 * the index holds an asset of count (sound media forges, for one, are read by the sound index, not listed here).
 */
export function mainForges(
  index: Pick<ForgeIndex, 'forges'> & { d?: { assetForge: ArrayLike<number> } },
): string[] {
  let held: Set<number> | undefined;
  if (index.d) {
    held = new Set<number>();
    const af = index.d.assetForge;
    for (let a = 0; a < af.length; a++) held.add(af[a] as number);
  }
  const names = index.forges.map((x) => x.name);
  const out: string[] = [];
  for (const rule of MAIN_FORGE_RULES) {
    const f = names.find((n, i) => rule.test(n) && (!held || held.has(i)) && !out.includes(n));
    if (f) out.push(f);
  }
  return out;
}

const KB = (n: number) => `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} KB`;
const err = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0] ?? 'error';

/** Decompress the first asset of a forge (the index's first TOC in it). */
export function checkForgeBlock(forge: Pick<Forge, 'index' | 'reader'>, name: string): SelfCheckResult {
  const fi = forge.index.forgeIndexOf(name);
  if (fi < 0) return { state: 'fail', detail: `${name} is not in the forge index` };
  const { assetForge } = forge.index.d;
  let asset = -1;
  for (let a = 0; a < assetForge.length; a++)
    if (assetForge[a] === fi) {
      asset = a;
      break;
    }
  if (asset < 0) return { state: 'fail', detail: `the index holds no asset of ${name}` };
  try {
    const a = forge.reader.readAsset(asset);
    return { state: 'pass', detail: `asset ${asset}: ${a.subs.length} sub-files, ${KB(a.data.length)}` };
  } catch (e) {
    return { state: 'fail', detail: `asset ${asset}: ${err(e)}` };
  }
}

/** Read a map's World resource (the first candidate the index holds). */
export function checkWorld(
  forge: Pick<Forge, 'has' | 'read'>,
  candidates: readonly { label: string; worldId: string }[],
): SelfCheckResult {
  const hit = candidates.find((c) => forge.has(c.worldId));
  if (!hit)
    return {
      state: 'fail',
      detail: `none of ${candidates.length} known maps is in the index (${candidates
        .slice(0, 3)
        .map((c) => c.label)
        .join(', ')}…)`,
    };
  try {
    const r = forge.read(hit.worldId);
    if (!r)
      return {
        state: 'fail',
        detail: `${hit.label}: World ${hit.worldId} indexed but not found in its asset`,
      };
    if (r.kind >>> 0 !== KIND.WORLD >>> 0)
      return { state: 'fail', detail: `${hit.label}: kind 0x${(r.kind >>> 0).toString(16)}, not a World` };
    return {
      state: 'pass',
      detail: `${hit.label} World ${hit.worldId}: ${KB(r.payload.length)} in ${r.location.forgeName}`,
    };
  } catch (e) {
    return { state: 'fail', detail: `${hit.label}: ${err(e)}` };
  }
}

/** Resolve an operator's body model (operator record → body item → appearance → model parts). */
export function checkOperatorBody(forge: Forge, op: { label: string; heroName: string }): SelfCheckResult {
  try {
    const r = resolveOperator(forge, op.heroName);
    if (!r) return { state: 'fail', detail: `${op.label}: no operator record for heroname ${op.heroName}` };
    const body = r.items.find((i) => i.slot === SLOT.body);
    const groups = body?.groups.find((g) => g.length);
    if (!groups) return { state: 'fail', detail: `${op.label}: the body item has no model` };
    const parts = collectModel(forge, groups);
    const meshes = parts.bindings.filter((b) => b.meshUid).length;
    if (!meshes) return { state: 'fail', detail: `${op.label}: the body model has no mesh` };
    return { state: 'pass', detail: `${op.label}: ${r.items.length} items, body ${meshes} meshes` };
  } catch (e) {
    return { state: 'fail', detail: `${op.label}: ${err(e)}` };
  }
}

/** Resolve an operator's default primary weapon model (operator record → primary item → model parts). */
export function checkOperatorWeapon(forge: Forge, op: { label: string; heroName: string }): SelfCheckResult {
  try {
    const r = resolveOperator(forge, op.heroName);
    if (!r) return { state: 'fail', detail: `${op.label}: no operator record for heroname ${op.heroName}` };
    const primary = r.items.find((i) => i.slot === SLOT.primary);
    if (!primary) return { state: 'fail', detail: `${op.label}: no primary weapon slot` };
    const groups = primary.groups.find((g) => g.length);
    if (!groups)
      return {
        state: 'fail',
        detail: `${op.label}: primary item ${primary.itemUid} has no model${primary.appearanceUid ? '' : ' (no appearance)'}`,
      };
    const meshes = collectModel(forge, groups).bindings.filter((b) => b.meshUid).length;
    if (!meshes) return { state: 'fail', detail: `${op.label}: the primary weapon model has no mesh` };
    return { state: 'pass', detail: `${op.label} primary ${primary.itemUid}: ${meshes} meshes` };
  } catch (e) {
    return { state: 'fail', detail: `${op.label}: ${err(e)}` };
  }
}

/** The first optic of `candidates` the index holds, resolved. */
export function checkOptic(
  forge: Forge,
  candidates: readonly { label: string; uid: string }[],
): SelfCheckResult {
  const hit = candidates.find((c) => forge.has(c.uid));
  if (!hit) return { state: 'fail', detail: `none of ${candidates.length} known optics is in the index` };
  return checkAttachment(forge, { ...hit, role: 'sight' });
}

/** Resolve a loadout attachment: a weapon must have a model, an optic its parts. */
export function checkAttachment(
  forge: Forge,
  a: { label: string; uid: string; role: 'weapon' | 'sight' },
): SelfCheckResult {
  try {
    if (!forge.has(a.uid)) return { state: 'fail', detail: `${a.label} ${a.uid} is not in the index` };
    const r = resolveAttachment(forge, toUid(a.uid));
    if (r.error) return { state: 'fail', detail: `${a.label}: ${r.error}` };
    if (r.role !== a.role)
      return { state: 'fail', detail: `${a.label}: resolved as ${r.role}, not ${a.role}` };
    if (a.role === 'weapon') {
      const meshes = r.weaponModel?.bindings.filter((b) => b.meshUid).length ?? 0;
      return {
        state: 'pass',
        detail: `${a.label}: ${meshes} meshes, ${r.weaponSkeletons?.length ?? 0} skeletons`,
      };
    }
    if (!r.bindings.length) return { state: 'fail', detail: `${a.label}: no model parts` };
    return { state: 'pass', detail: `${a.label}${r.name ? ` (${r.name})` : ''}: ${r.bindings.length} parts` };
  } catch (e) {
    return { state: 'fail', detail: `${a.label}: ${err(e)}` };
  }
}

/** Read and parse one Wwise bank. */
export function checkSoundBank(
  forge: Pick<Forge, 'read'>,
  bank: { uid: string; name?: string; forge?: string },
): SelfCheckResult {
  const label = bank.name ?? `bank ${bank.uid}`;
  try {
    const r = forge.read(bank.uid);
    if (!r) return { state: 'fail', detail: `${label}: not found in the index` };
    const blob = extractBankBlob(r.payload);
    if (!blob) return { state: 'fail', detail: `${label}: no BKHD in ${KB(r.payload.length)}` };
    const parsed = parseBank(blob);
    if (!parsed) return { state: 'fail', detail: `${label}: unreadable bank (${KB(blob.length)})` };
    return { state: 'pass', detail: `${label}: ${KB(blob.length)} in ${r.location.forgeName}` };
  } catch (e) {
    return { state: 'fail', detail: `${label}: ${err(e)}` };
  }
}
