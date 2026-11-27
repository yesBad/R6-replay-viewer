/** Wwise short ids: FNV-1 32-bit of the lower-case name (sound.md §3; `BNK_S_W_Assault_AK12` = 0x2A74EEDA). */
const encoder = new TextEncoder();

export function fnv1Lower(name: string): number {
  let h = 0x811c9dc5;
  for (const b of encoder.encode(name.toLowerCase())) {
    h = Math.imul(h, 0x01000193) >>> 0;
    h = (h ^ b) >>> 0;
  }
  return h;
}

/** Parse a wwnames-style list (one name per line; `#` comments) into id → name. */
export function parseNameList(text: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const name = line.split(/\s+#/)[0].trim();
    if (!name || /\s/.test(name)) continue;
    out.set(fnv1Lower(name), name);
  }
  return out;
}
