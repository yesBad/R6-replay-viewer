/**
 * `cli weapon-parts <dir…> [--out parts.json] [--code <build>]` (unit 129).
 *
 * Every loadout weapon of every round under `<dir>` (match folders or `.rec` files): the replay's build code,
 * the weapon slot and name, and its part uids by role (`Loadout.attachments`: weapon, sight, barrel, grip,
 * under-barrel, magazine; the equipped skin). Distinct weapons (same build, parts and skin) are listed once,
 * with how many rounds used them. The forge's `attachment coverage --parts parts.json` builds them all.
 * No player names are written (operators by their name only).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { weaponByHash } from '@r6/game-data';
import { ATTACHMENT_PARTS, type AttachmentRole, type Loadout } from '@r6/shared';
import { listRoundFiles } from '../core/summary';
import { parseRound } from '../match';

/** One distinct replay weapon. */
export interface ReplayWeaponParts {
  /** Build code of the replay (header `code`). */
  code: number;
  /** Header version (`Y11S3_Alpha04`). */
  season?: string;
  /** Inventory slot: 2 primary, 3 secondary. */
  slot: number;
  /** Weapon name (game-data, from the loadout's weapon hash), if known. */
  weapon?: string;
  weaponHash?: string;
  operator?: string;
  /** Part uids by role (decimal strings). */
  parts: Partial<Record<AttachmentRole, string>>;
  /** Equipped skin record (`33E7DDEF` part). */
  skin?: string;
  rounds: number;
}

export interface WeaponPartsReport {
  rounds: number;
  failedRounds: number;
  weapons: ReplayWeaponParts[];
}

type LoadoutWithAttachments = Loadout & { attachments?: { slot: number; part: string; uid: string }[] };

const roleKey = (p: Partial<Record<string, string>>) =>
  Object.entries(p)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([r, u]) => `${r}=${u}`)
    .join(',');

/** Distinct loadout weapons of the rounds' loadouts (pure). */
export function collectWeaponParts(
  rounds: {
    code: number;
    season?: string;
    loadouts: readonly Loadout[];
    operators?: ReadonlyMap<number, string>;
  }[],
): ReplayWeaponParts[] {
  const out = new Map<string, ReplayWeaponParts>();
  for (const r of rounds) {
    const seen = new Set<string>();
    for (const lo of r.loadouts as LoadoutWithAttachments[]) {
      const bySlot = new Map<number, ReplayWeaponParts>();
      for (const a of lo.attachments ?? []) {
        const role = ATTACHMENT_PARTS[a.part.toUpperCase()];
        if (!role || role === 'charm' || !/^\d+$/.test(a.uid) || /^0+$/.test(a.uid)) continue;
        let w = bySlot.get(a.slot);
        if (!w) {
          const item = lo.items.find((x) => x.slot === a.slot);
          const name = item?.name ?? weaponByHash(item?.weaponHash)?.name;
          w = {
            code: r.code,
            season: r.season,
            slot: a.slot,
            ...(name ? { weapon: name } : {}),
            ...(item?.weaponHash ? { weaponHash: item.weaponHash } : {}),
            ...(lo.playerIndex !== undefined && r.operators?.get(lo.playerIndex)
              ? { operator: r.operators.get(lo.playerIndex) }
              : {}),
            parts: {},
            rounds: 0,
          };
          bySlot.set(a.slot, w);
        }
        if (role === 'skin') w.skin ??= a.uid;
        else w.parts[role] ??= a.uid;
      }
      for (const w of bySlot.values()) {
        if (!w.parts.weapon) continue;
        const k = `${w.code}|${w.slot}|${roleKey(w.parts)}|${w.skin ?? ''}`;
        const prev = out.get(k);
        if (prev) {
          if (!seen.has(k)) prev.rounds++;
        } else out.set(k, { ...w, rounds: 1 });
        seen.add(k);
      }
    }
  }
  return [...out.values()].sort(
    (a, b) =>
      a.code - b.code ||
      (a.weapon ?? '~').localeCompare(b.weapon ?? '~') ||
      a.slot - b.slot ||
      roleKey(a.parts).localeCompare(roleKey(b.parts)),
  );
}

async function roundFiles(dir: string): Promise<string[]> {
  const st = await fs.stat(dir);
  if (st.isFile()) return [dir];
  const direct = await listRoundFiles(dir);
  if (direct.length) return direct;
  const out: string[] = [];
  for (const d of (await fs.readdir(dir)).sort()) {
    const p = path.join(dir, d);
    if ((await fs.stat(p)).isDirectory()) out.push(...(await listRoundFiles(p)));
  }
  return out;
}

export async function weaponPartsCli(args: string[]): Promise<number> {
  const take = (name: string) => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const outFile = take('--out');
  const code = take('--code');
  if (!args.length) {
    console.error('usage: weapon-parts <dir…> [--out parts.json] [--code <build>]');
    return 2;
  }
  const files: string[] = [];
  for (const d of args) files.push(...(await roundFiles(d)));
  const rounds: Parameters<typeof collectWeaponParts>[0] = [];
  let failed = 0;
  for (const f of files) {
    try {
      const r = await parseRound(f);
      if (code && String(r.header.code) !== code) continue;
      const operators = new Map<number, string>();
      for (const p of r.players) if (p.operator?.name) operators.set(p.index, p.operator.name.toUpperCase());
      rounds.push({ code: r.header.code, season: r.header.version, loadouts: r.loadouts ?? [], operators });
    } catch (e) {
      failed++;
      console.error(`${path.basename(f)}: ${e instanceof Error ? e.message : e}`);
    }
  }
  const report: WeaponPartsReport = {
    rounds: rounds.length,
    failedRounds: failed,
    weapons: collectWeaponParts(rounds),
  };
  const byCode = new Map<number, number>();
  for (const w of report.weapons) byCode.set(w.code, (byCode.get(w.code) ?? 0) + 1);
  console.error(
    `${report.rounds} rounds (${failed} failed), ${report.weapons.length} distinct weapons: ${[...byCode]
      .map(([c, n]) => `${c} ${n}`)
      .join(', ')}`,
  );
  const json = JSON.stringify(report, null, 1);
  if (outFile) await fs.writeFile(outFile, json);
  else console.log(json);
  return 0;
}
