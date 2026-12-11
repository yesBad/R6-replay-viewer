/**
 * Kill-feed weapon icons (unit 150): `assets:weaponIcons(uids, opts)` → `ui/weapons/<uid>.png` of the request's
 * game build, decoded on demand in the fx worker (`call('weaponIcons', [env, uids])`, which opens the forge
 * read-only and closes it afterwards, like unit 59's muzzle lookup). A replay's weapon hash is the uid of the
 * weapon's GUI image object (see @r6/forge `catalog/weaponIcons.ts`).
 *
 * - Icons on disk are served as they are (a game update keeps a weapon's uid and art; clearing the UI cache
 *   removes them with the rest of `ui/`).
 * - Missing ones are decoded in one worker call per request; requests run one after another.
 * - A uid that did not decode (not an image in this build, no install, a failed call) is not retried for
 *   `cooldownMs`. The renderer shows the weapon name instead.
 * - R6_MOCK: original placeholder silhouettes (procedural, not game art), so the mock e2e sees icons.
 */
import fs from 'node:fs';
import path from 'node:path';
import { encodePng } from '@r6/forge';
import type { ImageEntry } from '@r6/shared';
import { weaponIconUrl } from '@r6/shared';
import { isU64 } from './cache';
import type { JobEnv } from './executors';
import type { AssetService } from './service';

export const WEAPON_ICONS_DIR = path.join('ui', 'weapons');

/** At most this many uids per request (a round has a few dozen weapons at most). */
const MAX_UIDS = 128;

export interface WeaponIconDeps {
  mock: boolean;
  /** The build's asset cache dir. */
  cacheDir(): string;
  /** The build's key for URLs (undefined = the live install). */
  buildKey?: string;
  canExtract(): ReturnType<AssetService['canExtract']>;
  /** The forge index in the cache is fresh (the worker opens it read-only). */
  indexFresh(): Promise<boolean>;
  /** Decode `uids` into `<env.cacheDir>/ui/weapons/` in the fx worker; null per uid that is not an icon. */
  extract?(env: JobEnv, uids: string[]): Promise<Record<string, { w: number; h: number } | null>>;
  log(msg: string): void;
  cooldownMs?: number;
  now?(): number;
}

/** Width and height from a PNG's IHDR (undefined when the file is missing or not a PNG). */
export function pngSize(file: string): { w: number; h: number } | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(24);
    if (fs.readSync(fd, b, 0, 24, 0) < 24) return undefined;
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('latin1', 12, 16) !== 'IHDR') return undefined;
    const w = b.readUInt32BE(16);
    const h = b.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** FNV-1a of a string: the mock silhouette's proportions. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * An original placeholder silhouette (white on transparent, 136×48 like the game's): stock, body, barrel,
 * magazine and grip boxes whose lengths vary with the uid. Not derived from any game art.
 */
export function mockWeaponIcon(uid: string): { w: number; h: number; png: Uint8Array } {
  const w = 136;
  const h = 48;
  const rgba = new Uint8Array(w * h * 4);
  const k = hash32(uid);
  const box = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++)
      for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) rgba.set([255, 255, 255, 255], (y * w + x) * 4);
  };
  const body = 40 + (k % 24);
  const barrel = 20 + ((k >>> 5) % 30);
  box(6, 16, 26, 28); // stock
  box(26, 14, 26 + body, 26); // receiver
  box(26 + body, 18, Math.min(w - 4, 26 + body + barrel), 22); // barrel
  box(34 + (k % 10), 26, 44 + (k % 10), 38); // grip
  box(50 + ((k >>> 3) % 16), 26, 60 + ((k >>> 3) % 16), 40); // magazine
  return { w, h, png: encodePng(rgba, w, h) };
}

export class WeaponIconService {
  private readonly failed = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: WeaponIconDeps) {}

  private file(uid: string): string {
    return path.join(this.d.cacheDir(), WEAPON_ICONS_DIR, `${uid}.png`);
  }

  private entry(uid: string): ImageEntry | null {
    const s = pngSize(this.file(uid));
    return s ? { url: weaponIconUrl(uid, this.d.buildKey), w: s.w, h: s.h } : null;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** Icons of `list` (weapon hashes), decoding the missing ones. Unknown / malformed uids answer null. */
  async ensure(list: unknown): Promise<Record<string, ImageEntry | null>> {
    const out: Record<string, ImageEntry | null> = {};
    const uids: string[] = [];
    for (const u of Array.isArray(list) ? list.slice(0, MAX_UIDS) : []) {
      if (typeof u !== 'string') continue;
      if (!isU64(u) || !/[1-9]/.test(u)) out[u] = null;
      else if (!uids.includes(u)) uids.push(u);
    }
    const missing: string[] = [];
    for (const u of uids) {
      out[u] = this.entry(u);
      if (!out[u]) missing.push(u);
    }
    if (!missing.length) return out;
    if (this.d.mock) {
      for (const u of missing) {
        const m = mockWeaponIcon(u);
        const file = this.file(u);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, m.png);
        out[u] = this.entry(u);
      }
      return out;
    }
    const cooldown = this.d.cooldownMs ?? 60_000;
    const now = this.now();
    const todo = missing.filter((u) => {
      const t = this.failed.get(u);
      return t === undefined || now - t >= cooldown;
    });
    if (!todo.length || !this.d.extract) return out;
    const run = this.queue.then(() => this.decode(todo));
    this.queue = run.catch(() => undefined);
    await run.catch(() => undefined);
    for (const u of missing) out[u] = this.entry(u);
    return out;
  }

  private async decode(uids: string[]): Promise<void> {
    // a request queued behind another may find its icons written meanwhile
    const todo = uids.filter((u) => !this.entry(u));
    if (!todo.length) return;
    const fail = (why: string) => {
      const t = this.now();
      for (const u of todo) if (!this.entry(u)) this.failed.set(u, t);
      if (why) this.d.log(`weapon icons unavailable: ${why}`);
    };
    const can = await this.d.canExtract();
    if (!can.ok) return fail(can.reason ?? 'cannot extract');
    if (!(await this.d.indexFresh())) return fail('the forge index is not built yet');
    try {
      await this.d.extract?.(can.env, todo);
      fail('');
    } catch (e) {
      fail(e instanceof Error ? e.message.split('\n')[0] : String(e));
    }
  }
}
