/**
 * Operator icon / portrait extraction (forge-format.md §5). OWNER: unit 07.
 * Chain: roleimage/roleportrait uid (0x87CE3D94) → 0x07CA0C90 descriptor (tiers) → GUI texture tiers.
 * SCAFFOLD STUB: signature only.
 */
import type { ImageEntry } from '@r6/shared';
import type { Forge } from '../core/forge';

export interface OperatorImageResult {
  uid: string;
  tiers: (ImageEntry & { file: string })[];
}

/** Extract every tier of an operator image uid to `<cacheDir>/ui/operators/<uid>_<tier>.png`. */
export async function extractOperatorImage(
  _forge: Forge,
  uid: string,
  _cacheDir: string,
): Promise<OperatorImageResult> {
  return { uid, tiers: [] };
}
