/**
 * Job dispatcher (FROZEN): JobRequest → the owning unit's entry point. Runs in the extract worker
 * (apps/desktop main/assets, unit 19). Results land in the asset cache dir (frozen layout in
 * @r6/shared contracts/assets.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { JobRequest } from '@r6/shared';
import { buildCharacter } from '../character';
import type { JobContext } from '../contracts';
import { runUiJob } from '../extract';
import { buildMapScene } from '../mapscene';
import { buildMediaIndex } from '../sound/media';
import { buildSoundMap } from '../sound/soundmap';

export async function runJob(req: JobRequest, ctx: JobContext): Promise<unknown> {
  switch (req.kind) {
    case 'index':
      // the index is (re)built by openForge(); nothing else to do here
      ctx.progress({ phase: 'index', done: 1, total: 1, message: `${ctx.forge.index.entryCount} entries` });
      return { entries: ctx.forge.index.entryCount };
    case 'ui':
      return runUiJob(ctx);
    case 'mapScene': {
      if (!req.key) throw new Error('mapScene job needs key = worldId');
      return buildMapScene(ctx, req.key);
    }
    case 'characters': {
      const heroes = (req.key ?? '').split(',').filter(Boolean);
      const out = [];
      for (let i = 0; i < heroes.length; i++) {
        ctx.progress({ phase: 'characters', done: i, total: heroes.length, message: heroes[i] });
        out.push(await buildCharacter(ctx, heroes[i]));
      }
      return out;
    }
    case 'sound': {
      const dir = path.join(ctx.cacheDir, 'sound');
      fs.mkdirSync(dir, { recursive: true });
      ctx.progress({ phase: 'media', done: 0, total: 2 });
      const media = await buildMediaIndex(ctx.forge);
      fs.writeFileSync(path.join(dir, 'media-index.json'), JSON.stringify(media));
      ctx.progress({ phase: 'soundmap', done: 1, total: 2 });
      const map = await buildSoundMap(ctx, media);
      fs.writeFileSync(path.join(dir, 'soundmap.json'), JSON.stringify(map));
      ctx.progress({ phase: 'done', done: 2, total: 2 });
      return map;
    }
    default:
      throw new Error(`unknown job kind ${(req as JobRequest).kind}`);
  }
}
