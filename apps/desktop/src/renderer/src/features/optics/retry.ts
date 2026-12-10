/**
 * Unit 129: which fetched weapon parts can't be drawn, and when a failed fetch is tried again. Unit 124's
 * diagnosis (./diagnose.ts) says why; this decides what happens next:
 *
 * - a part without a manifest (the extraction failed, was cancelled or is cooling down, or the asset service
 *   threw) or whose manifest or GLB didn't load may work on a later try: it is fetched again once `RETRY_MS`
 *   after the round's weapons composed, and again on the next round (before, it stayed missing all session);
 * - a manifest with a build error is final for that build (the build is retried by the asset service only
 *   when the error came from a failed forge read, in which case no manifest is written);
 * - a skinned build that is broken falls back to the part's default-skin build (before, only one that had no
 *   manifest at all did);
 * - placeholders (iron sight, horizontal grip) have nothing to draw and are not reported as fallbacks.
 */
import type { AttachmentAsset } from '@r6/shared';
import type { LoadedAttachment } from './compose';

/** A part that failed for a reason that may pass is fetched again this long after its round composed. */
export const RETRY_MS = 20_000;

/**
 * A fetched part key that can't be drawn: no manifest (null), a build error, or a model that didn't load.
 * Not fetched yet (undefined) and parts with nothing to draw by design (`none`, iron-sight placeholders) are
 * not broken.
 */
export function brokenAttachment(a: LoadedAttachment | null | undefined): boolean {
  if (a === undefined) return false;
  if (a === null) return true;
  return !!a.asset.error || (!!a.asset.model?.url && !a.part);
}

/**
 * A built part with nothing to draw by design, as in game: the "no attachment" item (`none`), and items without
 * a model or an error that aren't a real sight (the iron-sight and horizontal-grip placeholders). Not a fallback.
 */
export function nothingToDraw(a: AttachmentAsset): boolean {
  if (a.none) return true;
  if (a.error || a.model?.url) return false;
  return a.role !== 'sight' || !a.sight?.category || a.sight.category === 'iron';
}
