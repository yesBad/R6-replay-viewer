/**
 * Real-data checks of the unit-37 material layout (R6_REAL=1): anchored layout coverage, slot meaning,
 * per-shader interpretation and the per-instance tint records, on Outback and Clubhouse.
 */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MaterialDef } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { catalogueMapForges } from '../world/index';
import { formatInfo } from './formats';
import { KIND_ENTITY, KIND_TEXTURE_MAP, parseTextureMapHeader, ROLE_NAMES } from './layout';
import { type ResolveStats, resolveMaterial } from './material';
import { forgeSource } from './source';
import { collectMapMaterials } from './sweep';
import { decodeTextureData, mipForSize, resolveTextureMap } from './texture';
import { isNeutralTint, parseMaterialTints, TINT_NEUTRAL, type TintSet } from './tints';

const env = testEnv();
const MAPS = { outback: '441825219764', clubhouse: '407193663917' } as const;
const hex = (v: bigint) => `0x${v.toString(16).toUpperCase().padStart(10, '0')}`;

interface MapReport {
  materials: number;
  stats: ResolveStats;
  /** Fully interpreted = every texture of the material has a use (no `uninterpreted`). */
  interpreted: number;
  byShader: Map<string, { n: number; interpreted: number; cls: number | undefined; flags: string }>;
  slotRoles: Record<string, Record<string, number>>;
  formats: Record<string, Record<string, number>>;
  srgb: Record<string, { srgb: number; linear: number }>;
  uninterpreted: Record<string, number>;
  defs: Map<bigint, MaterialDef>;
}

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)(
  'map materials (unit 37, real data)',
  () => {
    let forge: Forge;
    const reports = new Map<string, MapReport>();
    beforeAll(async () => {
      forge = await openForge({
        gameDir: env.gameDir,
        indexPath: env.forgeIndex,
        oodlePath: env.oodleDll,
        refresh: false,
      });
    });
    afterAll(() => forge?.close());

    async function report(name: keyof typeof MAPS): Promise<MapReport> {
      const have = reports.get(name);
      if (have) return have;
      const src = forgeSource(forge);
      const { uids } = await collectMapMaterials(forge, MAPS[name]);
      const stats: ResolveStats = { records: 0, emptyRecords: 0, unresolvedSpecs: 0 };
      const r: MapReport = {
        materials: 0,
        stats,
        interpreted: 0,
        byShader: new Map(),
        slotRoles: {},
        formats: {},
        srgb: {},
        uninterpreted: {},
        defs: new Map(),
      };
      const inc = (o: Record<string, number>, k: string) => {
        o[k] = (o[k] ?? 0) + 1;
      };
      const fmtSeen = new Set<bigint>();
      for (const uid of uids) {
        const def = resolveMaterial(src, uid, stats);
        if (!def) continue;
        r.materials++;
        r.defs.set(uid, def);
        const ok = !def.uninterpreted?.length;
        if (ok) r.interpreted++;
        const key = def.shader ? hex(def.shader) : 'none';
        const f = def.shaderFlags;
        const s = r.byShader.get(key) ?? {
          n: 0,
          interpreted: 0,
          cls: def.shaderClass,
          flags: f ? `${f.layered ? 'L' : '-'}${f.emissive ? 'E' : '-'}${f.tintable ? 'T' : '-'}` : '???',
        };
        s.n++;
        if (ok) s.interpreted++;
        r.byShader.set(key, s);
        for (const u of def.uninterpreted ?? []) inc(r.uninterpreted, u);
        for (const t of def.textures ?? []) {
          if (!t.use) continue;
          r.slotRoles[t.use] ??= {};
          inc(r.slotRoles[t.use], ROLE_NAMES[t.role] ?? `role${t.role}`);
          if (fmtSeen.has(t.map)) continue;
          fmtSeen.add(t.map);
          const h = src.read(t.map, KIND_TEXTURE_MAP);
          const th = h && parseTextureMapHeader(h.payload);
          if (!th) continue;
          r.formats[t.use] ??= {};
          inc(r.formats[t.use], formatInfo(th.formatCode)?.format ?? `code${th.formatCode}`);
          r.srgb[t.use] ??= { srgb: 0, linear: 0 };
          r.srgb[t.use][th.srgb ? 'srgb' : 'linear']++;
        }
      }
      reports.set(name, r);
      const lines = [...r.byShader]
        .sort((a, b) => b[1].n - a[1].n)
        .map(([k, v]) => `  ${k} class ${v.cls} ${v.flags}: ${v.n} (${v.interpreted} fully interpreted)`);
      console.log(
        `${name}: ${r.materials} materials, layout ${stats.layout ?? 0} / legacy ${stats.legacy ?? 0}, fully interpreted ${r.interpreted} (${((100 * r.interpreted) / r.materials).toFixed(1)} %)\n${lines.join('\n')}\n  slot roles ${JSON.stringify(r.slotRoles)}\n  formats ${JSON.stringify(r.formats)}\n  srgb ${JSON.stringify(r.srgb)}\n  uninterpreted ${JSON.stringify(r.uninterpreted)}`,
      );
      return r;
    }

    /** Every entity tint record of a map's forges, by target material. */
    const tintCache = new Map<string, Map<bigint, TintSet[]>>();
    function tintRecords(name: keyof typeof MAPS): Map<bigint, TintSet[]> {
      const have = tintCache.get(name);
      if (have) return have;
      const out = new Map<bigint, TintSet[]>();
      const info = catalogueMapForges(forge).find((m) => m.worldId === MAPS[name]);
      expect(info).toBeDefined();
      for (const f of info?.forges ?? []) {
        const fi = forge.index.forgeIndexOf(f);
        const assets = new Set<number>();
        for (const e of forge.index.entriesOfForge(fi)) assets.add(forge.index.d.entryAsset[e]);
        for (const a of assets) {
          let subs: { kind: number; payload: Uint8Array }[];
          try {
            subs = forge.reader.readAsset(a).subs;
          } catch {
            continue;
          }
          for (const s of subs) {
            if (s.kind >>> 0 !== KIND_ENTITY) continue;
            for (const [mat, set] of parseMaterialTints(s.payload))
              out.set(mat, [...(out.get(mat) ?? []), set]);
          }
        }
      }
      tintCache.set(name, out);
      return out;
    }

    for (const name of ['outback', 'clubhouse'] as const)
      it(`${name}: every material uses the anchored layout; ≥ 95 % fully interpreted`, async () => {
        const r = await report(name);
        expect(r.materials).toBeGreaterThan(300);
        expect(r.stats.layout).toBe(r.materials);
        expect(r.stats.unresolvedSpecs).toBe(0);
        expect(r.interpreted / r.materials).toBeGreaterThanOrEqual(0.95);
      }, 180_000);

    it('slot meaning: albedo / normal / spec slots hold their roles, normals and detail normals are BC5', async () => {
      for (const name of ['outback', 'clubhouse'] as const) {
        const r = await report(name);
        const share = (use: string, roles: string[]) => {
          const o = r.slotRoles[use] ?? {};
          const total = Object.values(o).reduce((a, b) => a + b, 0);
          return total ? roles.reduce((a, k) => a + (o[k] ?? 0), 0) / total : 1;
        };
        expect(share('A.albedo', ['albedo', 'detail'])).toBeGreaterThan(0.98);
        expect(share('A.normal', ['normal'])).toBeGreaterThan(0.98);
        expect(share('A.spec', ['spec'])).toBeGreaterThan(0.98);
        expect(share('B.albedo', ['albedo'])).toBeGreaterThan(0.95);
        const normalFmt = r.formats['A.normal'] ?? {};
        expect((normalFmt.bc5 ?? 0) / Object.values(normalFmt).reduce((a, b) => a + b, 0)).toBeGreaterThan(
          0.95,
        );
        // the spec pack is stored linear (no sRGB decode on R metal / G gloss / B reflectance)
        expect(r.srgb['A.spec']?.srgb ?? 0).toBe(0);
      }
    }, 180_000);

    it('layered materials carry a second layer; tint masks sit on tintable shaders', async () => {
      for (const name of ['outback', 'clubhouse'] as const) {
        const r = await report(name);
        const defs = [...r.defs.values()];
        const layered = defs.filter((d) => d.shaderFlags?.layered);
        expect(layered.length).toBeGreaterThan(10);
        expect(layered.filter((d) => d.layer2?.albedo).length / layered.length).toBeGreaterThan(0.9);
        expect(defs.filter((d) => !d.shaderFlags?.layered && d.layer2).length).toBe(0);
        const masked = defs.filter((d) => d.tintMask);
        expect(masked.length).toBeGreaterThan(5);
        expect(masked.every((d) => d.shaderFlags?.tintable)).toBe(true);
        // material default tints are neutral: the colour comes from the entities' tint records
        const tintable = defs.filter((d) => d.shaderFlags?.tintable);
        expect(tintable.filter((d) => d.defaultTints && isNeutralTint(d.defaultTints)).length).toBe(
          tintable.length,
        );
      }
    }, 180_000);

    it('outback: entity tint records target tintable materials (≥ 95 %)', async () => {
      const r = await report('outback');
      let records = 0;
      let nonNeutral = 0;
      let known = 0;
      let tintable = 0;
      const combos = new Set<string>();
      for (const [mat, sets] of tintRecords('outback')) {
        for (const set of sets) {
          records++;
          if (!isNeutralTint(set)) nonNeutral++;
          combos.add(`${mat}|${JSON.stringify(set)}`);
          const d = r.defs.get(mat);
          if (!d) continue;
          known++;
          if (d.shaderFlags?.tintable) tintable++;
        }
      }
      console.log(
        `outback tint records: ${records} (${nonNeutral} not neutral, ${combos.size} combos), ${known} on map materials, ${tintable} tintable`,
      );
      expect(records).toBeGreaterThan(1000);
      expect(nonNeutral).toBeGreaterThan(records * 0.3);
      expect(tintable / known).toBeGreaterThanOrEqual(0.95);
    }, 300_000);

    it('outback: tint masks are single-channel (0 / ½ / 1); mask 1 ↔ tint 0, mask 0 ↔ tint 1, tint 2 only on layered', async () => {
      const r = await report('outback');
      const src = forgeSource(forge);
      const recs = tintRecords('outback');
      const varies = (sets: TintSet[], k: number) =>
        sets.some((s) => s[k]?.slice(0, 3).some((v) => Math.abs(v - TINT_NEUTRAL) > 0.02));
      // per mask texture: greyscale (R = G = B) and its dominant level
      const maskInfo = new Map<bigint, { grey: boolean; level: 'lo' | 'hi' | 'mixed' } | null>();
      async function inspect(map: bigint) {
        if (maskInfo.has(map)) return maskInfo.get(map);
        const t = resolveTextureMap(src, map, 1);
        const img = t && (await decodeTextureData(t, mipForSize(t, 64)));
        let info: { grey: boolean; level: 'lo' | 'hi' | 'mixed' } | null = null;
        if (img) {
          const px = img.width * img.height;
          let diff = 0;
          let lo = 0;
          let hi = 0;
          for (let i = 0; i < px; i++) {
            const [cr, cg, cb] = [img.rgba[i * 4], img.rgba[i * 4 + 1], img.rgba[i * 4 + 2]];
            diff = Math.max(diff, Math.abs(cr - cg), Math.abs(cr - cb));
            if (cr < 64) lo++;
            else if (cr > 191) hi++;
          }
          info = { grey: diff < 24, level: hi > 0.9 * px ? 'hi' : lo > 0.9 * px ? 'lo' : 'mixed' };
        }
        maskInfo.set(map, info);
        return info;
      }
      // materials whose tint k varies between records, by the mask's dominant level
      const onWhite = [0, 0, 0];
      const onBlack = [0, 0, 0];
      const t2 = { layered: 0, flat: 0 };
      for (const [uid, d] of r.defs) {
        const sets = recs.get(uid) ?? [];
        if (varies(sets, 2)) t2[d.shaderFlags?.layered ? 'layered' : 'flat']++;
        const info = d.tintMask && (await inspect(d.tintMask));
        if (!info) continue;
        for (let k = 0; k < 3; k++) {
          if (info.level === 'hi' && varies(sets, k)) onWhite[k]++;
          if (info.level === 'lo' && varies(sets, k)) onBlack[k]++;
        }
      }
      const infos = [...maskInfo.values()].filter((x) => x !== null);
      const masks = infos.length;
      const grey = infos.filter((x) => x.grey).length;
      console.log(
        `outback tint masks: ${masks} (${grey} greyscale); materials varying tint 0/1/2 on all-1 masks ${onWhite.join('/')}, on all-0 masks ${onBlack.join('/')}; tint 2 varies on ${t2.layered} layered / ${t2.flat} flat materials`,
      );
      expect(masks).toBeGreaterThan(50);
      expect(grey).toBe(masks);
      expect(onWhite[0]).toBeGreaterThan(onWhite[1]);
      expect(onBlack[1]).toBeGreaterThan(onBlack[0]);
      expect(t2.flat).toBeLessThanOrEqual(t2.layered * 0.1);
    }, 300_000);
  },
);
