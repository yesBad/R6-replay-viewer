/**
 * Wwise names. Object/bank/event ids are FNV-1 32 of the lower-cased name; names come from a
 * wwnames-style list (one name per line, `#` comments), which the app downloads at first run into the
 * user's cache — the list is never bundled or committed (wwiser-utils has no licence). Banks add their
 * own names: STID bank names and the gunfire plugin's wav names in FxCustom params.
 */
import { fnv1Lower } from '@r6/shared';
import type { WwiseBank } from '../../contracts';
import { hex } from '../../core/bytes';
import type { ParsedBank } from './bank';
import { getObject } from './bank';
import { type FxObject, HIRC, type SoundObject } from './hirc';

/** Source of the Siege name list (downloaded at runtime with attribution: bnnm/wwiser-utils). */
export const WWNAMES_URL =
  "https://raw.githubusercontent.com/bnnm/wwiser-utils/master/wwnames/Tom%20Clancy's%20Rainbow%20Six%20Siege%20(PC).txt";

export const WWNAMES_ATTRIBUTION = 'Wwise name list: bnnm/wwiser-utils (wwnames), downloaded at runtime';

/** FNV-1 32 of the lower-cased name (Wwise short id). */
export function wwiseId(name: string): number {
  return fnv1Lower(name);
}

const EXPLICIT = /^(0x[0-9a-f]{1,8}|\d{3,10})\s*[:=\t ]\s*(\S.*)$/i;

function addName(out: Map<number, string>, id: number, name: string): void {
  if (!out.has(id)) out.set(id, name);
}

/**
 * id → name from wwnames-style text: one name per line; `#` starts a comment; blank lines ignored.
 * Lines of the form `<id> <name>` / `<id>: <name>` / `<id>=<name>` (decimal or 0x hex) map explicitly.
 * Pass `banks` to also add STID bank names and FxCustom wav names found in the banks.
 */
export function loadNames(
  text: string,
  banks?: Iterable<WwiseBank> | Map<number, WwiseBank>,
): Map<number, string> {
  const out = new Map<number, string>();
  for (const raw of text.split(/\r?\n/)) {
    const hash = raw.indexOf('#');
    const line = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (!line) continue;
    const m = EXPLICIT.exec(line);
    if (m) {
      const id = Number(m[1]) >>> 0;
      const name = m[2].trim();
      if (name) {
        addName(out, id, name);
        continue;
      }
    }
    addName(out, wwiseId(line), line);
  }
  if (banks) for (const [id, n] of bankNames(banks)) addName(out, id, n);
  return out;
}

/**
 * Names embedded in banks: STID (bank id → name) and the gunfire plugin wav names, keyed by the
 * FxCustom id (== the sound's sourceID), by each of its media ids and by the sound object ids that use it.
 */
export function bankNames(banks: Iterable<WwiseBank> | Map<number, WwiseBank>): Map<number, string> {
  const out = new Map<number, string>();
  const list = banks instanceof Map ? banks.values() : banks;
  for (const b of list) {
    const stid = (b as ParsedBank).bankNames;
    if (stid) for (const [id, n] of stid) addName(out, id, n);
    const wav = new Map<number, string>();
    for (const [id, e] of b.objects) {
      if (e.type !== HIRC.FxCustom) continue;
      const fx = getObject(b, id, false) as FxObject;
      if (!fx.wavName) continue;
      wav.set(id, fx.wavName);
      addName(out, id, fx.wavName);
      for (const m of fx.media) if (m.mediaId) addName(out, m.mediaId, fx.wavName);
    }
    if (!wav.size) continue;
    for (const [id, e] of b.objects) {
      if (e.type !== HIRC.Sound) continue;
      const s = getObject(b, id, false) as SoundObject;
      const n = s.source ? wav.get(s.source.sourceId) : undefined;
      if (n) addName(out, id, n);
    }
  }
  return out;
}

/** Display helper: name or `0xXXXXXXXX`. */
export function nameOf(names: Map<number, string> | undefined, id: number): string {
  return names?.get(id) ?? hex(id >>> 0, 8);
}
