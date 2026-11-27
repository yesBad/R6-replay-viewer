/**
 * Sound Lab tag overrides (`sound:saveTags`), persisted to `<userData>/sound-tags.json`:
 *   { "version": 1, "tags": { "event:<id>" | "media:<id>" | "bank:<id>": { category?, weaponKey?, note? } } }
 * A patch value of `null` deletes the key; an object replaces it (empty fields dropped).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SoundCategory, SoundTagPatch } from '@r6/shared';
import type { SoundTag, TagMap } from './catalog';

export const TAG_KEY_RE = /^(event|media|bank):\d{1,10}$/;
const MAX_TEXT = 200;

export interface TagStore {
  file: string;
  all(): TagMap;
  apply(patch: SoundTagPatch): void;
}

function clean(v: SoundTag): SoundTag | undefined {
  const out: SoundTag = {};
  if (typeof v.category === 'string' && v.category)
    out.category = v.category.slice(0, MAX_TEXT) as SoundCategory;
  if (typeof v.weaponKey === 'string' && v.weaponKey) out.weaponKey = v.weaponKey.slice(0, MAX_TEXT);
  if (typeof v.note === 'string' && v.note) out.note = v.note.slice(0, MAX_TEXT * 5);
  return Object.keys(out).length ? out : undefined;
}

export function createTagStore(file: string, log?: (msg: string) => void): TagStore {
  let tags: TagMap | undefined;
  const load = (): TagMap => {
    if (tags) return tags;
    tags = {};
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { tags?: TagMap };
      for (const [k, v] of Object.entries(j.tags ?? {})) {
        const c = TAG_KEY_RE.test(k) && v && typeof v === 'object' ? clean(v) : undefined;
        if (c) tags[k] = c;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        log?.(`sound tags unreadable (${String(e)}); starting empty`);
    }
    return tags;
  };
  return {
    file,
    all: load,
    apply(patch) {
      const entries = Object.entries(patch?.tags ?? {});
      // validate the whole patch first: a rejected patch changes nothing (memory or disk)
      for (const [k] of entries) if (!TAG_KEY_RE.test(k)) throw new Error(`bad sound tag key ${k}`);
      const next: TagMap = { ...load() };
      for (const [k, v] of entries) {
        const c = v && typeof v === 'object' ? clean(v) : undefined;
        if (c) next[k] = c;
        else delete next[k];
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, tags: next }, null, 2));
      fs.renameSync(tmp, file);
      tags = next;
    },
  };
}
