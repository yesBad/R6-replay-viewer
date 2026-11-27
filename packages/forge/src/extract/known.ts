/**
 * Operator image / hero uids known from @r6/game-data (unit 06 owns the table; field names are read
 * defensively so additions like `roleImageUid`, `roleImages`, `rolePortraitUids` all work). OWNER: unit 07.
 */
import { OPERATORS } from '@r6/game-data';

const UID_RE = /^(?:\d{1,20}|0x[0-9a-f]{1,16})$/i;

function collect(v: unknown, out: Set<string>): void {
  if (v === undefined || v === null) return;
  if (Array.isArray(v)) {
    for (const x of v) collect(x, out);
    return;
  }
  if (typeof v === 'bigint') out.add(v.toString());
  else if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) out.add(String(v));
  else if (typeof v === 'string' && UID_RE.test(v.trim())) out.add(BigInt(v.trim()).toString());
}

function fieldsMatching(re: RegExp): string[] {
  const out = new Set<string>();
  for (const op of OPERATORS as unknown as Record<string, unknown>[])
    for (const [k, v] of Object.entries(op)) if (re.test(k)) collect(v, out);
  out.delete('0');
  return [...out];
}

/** roleimage / roleportrait uids listed in the operator table (decimal strings). */
export function gameDataOperatorImageUids(): string[] {
  return fieldsMatching(/^role_?(image|portrait)/i);
}

/** Hero record uids (`heroNames`) listed in the operator table (decimal strings). */
export function gameDataHeroUids(): string[] {
  return fieldsMatching(/^hero_?names?$/i);
}
