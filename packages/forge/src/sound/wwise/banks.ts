/**
 * Loading banks from the install. Preferred path: the media index of unit 14 (`MediaIndex.banks`, one
 * uid per bank, read through the forge reader which picks the newest forge). Fallback (while the media
 * index is unavailable, e.g. in the CLI): a direct scan of the soundbank forges for bank resources
 * (class 0x82688E42), deduplicated by (bank id, language) with the newest forge winning.
 */
import type { MediaIndex } from '../../contracts';
import { view } from '../../core/bytes';
import type { Forge } from '../../core/forge';
import { BANK_CLASS, LANGUAGE_SFX, type ParsedBank, parseBank } from './bank';

export interface BankRef {
  id: number;
  language: number;
  uid: bigint;
  forge: string;
  mtimeMs: number;
  /** Bank blob size (bytes from BKHD). */
  size: number;
}

/** Scan soundbank forges for Wwise bank resources (newest forge per (id, language)). ~3 s warm. */
export function scanBankRefs(
  forge: Forge,
  filter: (forgeName: string) => boolean = (n) => /soundbank/i.test(n),
): BankRef[] {
  const idx = forge.index;
  const best = new Map<string, BankRef>();
  for (let fi = 0; fi < idx.forges.length; fi++) {
    const f = idx.forges[fi];
    if (!filter(f.name)) continue;
    const assets = new Set<number>();
    for (const e of idx.entriesOfForge(fi)) assets.add(idx.d.entryAsset[e]);
    for (const a of assets) {
      const { subs } = forge.reader.readAsset(a);
      for (const s of subs) {
        if (s.kind !== BANK_CLASS || s.payload.length < 36) continue;
        const dv = view(s.payload);
        const id = dv.getUint32(4, true);
        const size = dv.getUint32(12, true);
        const language = dv.getUint32(16 + 8 + 8, true);
        const key = `${id}:${language}`;
        const prev = best.get(key);
        if (!prev || prev.mtimeMs < f.mtimeMs)
          best.set(key, { id, language, uid: s.uid, forge: f.name, mtimeMs: f.mtimeMs, size });
      }
    }
  }
  return [...best.values()].sort((a, b) => a.id - b.id || a.language - b.language);
}

/** Read + parse one bank resource by uid (forge payload or raw BKHD). */
export function readBank(forge: Forge, uid: bigint | string): ParsedBank | undefined {
  const r = forge.read(typeof uid === 'string' ? BigInt(uid) : uid);
  return r ? parseBank(r.payload) : undefined;
}

export interface LoadBanksOptions {
  /** Media index from unit 14; when it lists banks they are used instead of scanning. */
  media?: MediaIndex;
  /** Keep only banks of these languages (default: sfx + the first other language seen per id). */
  languages?: number[];
  onProgress?: (done: number, total: number) => void;
}

/**
 * Load every bank into a `Map<bankId, WwiseBank>` (for `resolveEvent`). With several languages per bank
 * id, the sfx bank wins, otherwise the first language in the list.
 */
export function loadBanks(forge: Forge, opts: LoadBanksOptions = {}): Map<number, ParsedBank> {
  const out = new Map<number, ParsedBank>();
  const fromIndex = opts.media?.banks ?? [];
  const refs: { uid: bigint; id: number; language?: number }[] = fromIndex.length
    ? fromIndex.map((b) => ({ uid: BigInt(b.uid), id: b.id }))
    : scanBankRefs(forge);
  let done = 0;
  for (const ref of refs) {
    opts.onProgress?.(done++, refs.length);
    if (ref.language !== undefined && opts.languages && !opts.languages.includes(ref.language)) continue;
    const prev = out.get(ref.id);
    if (prev && prev.language === LANGUAGE_SFX) continue;
    // another copy of an id already loaded is only worth reading when it may be the sfx bank
    if (prev && ref.language !== undefined && ref.language !== LANGUAGE_SFX) continue;
    const bank = readBank(forge, ref.uid);
    if (!bank) continue;
    if (opts.languages && !opts.languages.includes(bank.language)) continue;
    if (!prev || bank.language === LANGUAGE_SFX) out.set(bank.id, bank);
  }
  opts.onProgress?.(refs.length, refs.length);
  return out;
}
