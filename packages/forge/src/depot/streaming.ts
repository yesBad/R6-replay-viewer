/**
 * Ubisoft's `streaminginstall.ini` (support depot 377237, 40 KB): `[MissionToChunk]` (install mission → chunk ids)
 * and `[FileToChunk]` (path with `/` → chunk id). It is the game's own grouping of files into install stages
 * (classify.ts summarises the live one). Not needed to select files; kept for evidence and for tools.
 */

export interface StreamingInstall {
  /** Mission id → chunk ids. */
  missions: Map<number, number[]>;
  /** Lower-case path with `\` separators → chunk id. */
  files: Map<string, number>;
}

export function parseStreamingInstall(text: string): StreamingInstall {
  const out: StreamingInstall = { missions: new Map(), files: new Map() };
  let section = '';
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sm = /^\[(.+)\]$/.exec(line);
    if (sm) {
      section = sm[1].toLowerCase();
      continue;
    }
    const eq = line.lastIndexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (section === 'missiontochunk')
      out.missions.set(
        Number(k),
        v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => /^\d+$/.test(s))
          .map(Number),
      );
    else if (section === 'filetochunk' && /^\d+$/.test(v))
      out.files.set(k.replace(/\//g, '\\').toLowerCase(), Number(v));
  }
  return out;
}

/** Install mission of a path (the mission whose chunk list holds the file's chunk), or undefined. */
export function streamingMissionOf(si: StreamingInstall, p: string): number | undefined {
  const chunk = si.files.get(p.replace(/\//g, '\\').toLowerCase());
  if (chunk === undefined) return undefined;
  for (const [m, chunks] of si.missions) if (chunks.includes(chunk)) return m;
  return undefined;
}
