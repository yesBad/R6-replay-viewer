/**
 * Unit 124: why a replay weapon or one of its attachments (sight, barrel, grip …) is not drawn from its own
 * model, as one fallback entry per part with the step that failed:
 *
 * - `resolve`: the id did not resolve in the game data (the attachment build's resolver error, or no model);
 * - `extract`: the extraction job failed (forge read or decode error, meshes not in this build, cannot extract);
 * - `glb`: the manifest or GLB was missing, or failed to load or parse in the renderer;
 * - `pending`: still loading when the round started (the loading screen was skipped or timed out);
 * - `part`: the attachment model has no socket on the weapon model.
 *
 * Each reason also names the game build the assets were read from and whether it was a downloaded build.
 * Names are game data names (weapon and item names); never player names.
 */
import type { AttachmentAsset, AttachmentRole, FallbackArea, RoundData } from '@r6/shared';
import { roundBuildKey } from '../../data/assetBuild';

export type PartStep = 'resolve' | 'extract' | 'glb' | 'pending' | 'part';

export const PART_STEP: Record<PartStep, string> = {
  resolve: 'the id did not resolve in the game data',
  extract: 'the extraction job failed',
  glb: 'the model file was missing or failed to load',
  pending: 'still loading when the round started',
  part: 'the part was not found on the weapon model',
};

export interface PartFailure {
  step: PartStep;
  detail: string;
}

const first = (e: unknown) =>
  (e instanceof Error ? e.message : String(e)).split('\n')[0]?.slice(0, 240) ?? '';

/** A built manifest without a model: why (undefined = it has a model, or there is nothing to draw by design). */
export function manifestFailure(asset: AttachmentAsset): PartFailure | undefined {
  if (asset.model?.url || asset.none) return undefined;
  const e = asset.error;
  if (e === 'model not installed')
    return { step: 'extract', detail: 'its meshes are not in the game files of this build' };
  if (e === 'meshes could not be decoded')
    return { step: 'extract', detail: 'its meshes could not be decoded (forge read or decode error)' };
  if (e) return { step: 'resolve', detail: e };
  return { step: 'resolve', detail: 'the game data names no model for it' };
}

/** The main process's answer (`assets:attachmentFailures`) for a key without a manifest. */
export function extractFailure(why: string | undefined): PartFailure {
  if (!why) return { step: 'extract', detail: 'no model was built' };
  if (why.startsWith('pending:')) return { step: 'pending', detail: why.slice('pending:'.length).trim() };
  return { step: 'extract', detail: why };
}

/** A manifest or GLB that failed in the renderer. */
export function glbFailure(e: unknown, what: 'manifest' | 'model'): PartFailure {
  return { step: 'glb', detail: `${what}: ${first(e)}` };
}

/** Where the round's assets came from: the installed game or a downloaded build (and why not its own). */
export function assetsSourceText(round: Pick<RoundData, 'build'> | null | undefined): string {
  const key = roundBuildKey(round as RoundData | null | undefined);
  if (key) return `assets of the downloaded build ${key}`;
  const b = round?.build;
  if (b && !b.available)
    return `assets of the installed game; the replay's own build (${b.version}${b.code ? `, code ${b.code}` : ''}) is not on this PC${b.missing ? ` (${b.missing} missing)` : ''}`;
  return `assets of the installed game${b?.version ? ` (replay ${b.version})` : ''}`;
}

/** `step: what failed: detail · source`, the entry's reason. */
export function failureReason(f: PartFailure, source: string): string {
  return `${f.step}: ${PART_STEP[f.step]}: ${f.detail} · ${source}`;
}

/** The registry entry of a part: area, item (weapon and part names, uid) and what is drawn instead. */
export function partEntry(
  weaponName: string | undefined,
  role: AttachmentRole,
  uid: string,
  partName?: string,
): { area: FallbackArea; item: string; fallback: string } {
  const weapon = weaponName || 'weapon';
  if (role === 'weapon')
    return {
      area: 'weapons',
      item: `${weapon} model${partName && partName !== weaponName ? ` ${partName}` : ''} (${uid})`,
      fallback: 'operator export gun (no attachments)',
    };
  return {
    area: role === 'sight' ? 'optics' : 'weapons',
    item: `${weapon} ${role}${partName ? ` ${partName}` : ''} (${uid})`,
    fallback: role === 'sight' ? 'no sight model' : 'left off the weapon',
  };
}
