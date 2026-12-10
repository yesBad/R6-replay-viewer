/**
 * Optics (unit 55): the game's weapon attachments from the replay loadout — real sights with lens glass and
 * collimated reticles, magnified scopes, barrels, grips, lasers and magazines on the replay's own weapon, in
 * first and third person. The characters system asks `weapon(player, slot)` every frame; until the
 * attachment models are built and loaded (asset job `attachments`) it keeps the operator export with the
 * procedural rail optic.
 */
import type { AttachmentAsset, AttachmentRef, AttachmentRole, RoundData, Vec3 } from '@r6/shared';
import type * as THREE from 'three';
import { invoke } from '../../bridge';
import { assetBuildKey, assetBuildOptions } from '../../data/assetBuild';
import { type LoadedWeapon, loadPart } from '../characters/assets';
import type { WeaponKind } from '../characters/rig';
import { recordFallback } from '../diagnostics/fallbacks';
import { onWarmupLoading } from '../engine/warmups';
import { type ComposedWeapon, composeWeapon, type LoadedAttachment } from './compose';
import {
  assetsSourceText,
  extractFailure,
  failureReason,
  glbFailure,
  manifestFailure,
  type PartFailure,
  partEntry,
} from './diagnose';
import { loadoutUids, partKey, roundWeaponLoadouts, type WeaponLoadout, weaponKey } from './loadout';
import { clearReticleTextures, loadReticleTexture } from './reticle';

export interface OpticsWeaponStats {
  player: number;
  slot: number;
  sight?: string;
  magnification?: number;
  aim?: Vec3;
  sightHeight: number;
  real: number;
  unplaced: number;
  fallbackOptic: boolean;
  draws: number;
  triangles: number;
  /** Unit 85: the equipped skin record of the weapon (loadout part `33E7DDEF`). */
  skin?: string;
  /** Parts drawn with the equipped skin (their build applied it), and why others kept the default. */
  skinned?: string[];
  skinMissing?: Record<string, string>;
  /** Extra skin meshes on the weapon (weapon part dressing). */
  dressing?: number;
}

export interface OpticsStats {
  state: 'idle' | 'loading' | 'ready' | 'none';
  /** Weapons in the replay loadouts / composed from real models. */
  loadouts: number;
  composed: number;
  /** Loadout weapons whose own model is missing (operator export + procedural optic stand in). */
  missingWeapons: number;
  /** Composed weapons drawing the procedural optic because their sight model failed. */
  fallbackOptics: number;
  attachments: { real: number; unplaced: number; failed: number };
  weapons: OpticsWeaponStats[];
}

export class OpticsLibrary {
  private gen = 0;
  private loadouts = new Map<string, WeaponLoadout>();
  private weapons = new Map<string, ComposedWeapon>();
  /** Loaded attachments across rounds of one game build (null = unavailable). */
  private assets = new Map<string, LoadedAttachment | null>();
  /** Game build `assets` came from (attachment models differ between seasons). */
  private assetsBuild: string | undefined;
  private state: OpticsStats['state'] = 'idle';
  /** A/B switch (test hook `optics.enabled`): off = the operator export with the procedural optic. */
  enabled = true;
  /** Unit 85 A/B switch (test hook `optics.skins`): off = every part in its default skin (unit 55). */
  private skins = true;
  private round: RoundData | null = null;
  /** Unit 124: why a part key has no model (the step that failed), per build like `assets`. */
  private failures = new Map<string, PartFailure>();
  private offReveal: (() => void) | undefined;

  /** Unit 85: draw the replay's equipped weapon skins (default on); a change reloads the round's weapons. */
  setSkins(on: boolean): void {
    if (on === this.skins) return;
    this.skins = on;
    this.setRound(this.round);
  }

  get skinsEnabled(): boolean {
    return this.skins;
  }

  setRound(round: RoundData | null): void {
    this.round = round;
    const gen = ++this.gen;
    this.weapons.clear();
    this.loadouts = roundWeaponLoadouts(round);
    if (!this.loadouts.size) {
      this.state = 'none';
      return;
    }
    this.state = 'loading';
    // unit 124: weapons still loading when the round starts are drawn as the operator export gun meanwhile
    this.offReveal ??= onWarmupLoading((on) => {
      if (!on) this.notePendingAtStart();
    });
    this.load(gen).catch((e) => {
      console.warn('[optics] load failed', e instanceof Error ? e.message : e);
      recordFallback(
        'weapons',
        'replay weapons',
        'operator export guns (no attachments)',
        `${e instanceof Error ? e.message : String(e)} · ${assetsSourceText(this.round)}`,
      ); // unit 124
      if (gen === this.gen) this.state = 'ready';
    });
  }

  /** Unit 124: the loading screen went while the weapons were still loading (skipped, or the gate timed out). */
  private notePendingAtStart(): void {
    if (this.state !== 'loading' || !this.enabled) return;
    const source = assetsSourceText(this.round);
    for (const w of this.loadouts.values()) {
      const uid = w.parts.weapon;
      if (!uid) continue;
      const e = partEntry(w.name, 'weapon', uid);
      const f: PartFailure = { step: 'pending', detail: 'the replay weapons were still loading' };
      recordFallback(e.area, e.item, 'operator export gun until it loaded', failureReason(f, source));
    }
  }

  /** The replay weapon of a player's slot with its attachments, once loaded. */
  weapon(player: number, slot: number | undefined, kind: WeaponKind): LoadedWeapon | undefined {
    if (!this.enabled || kind === 'none' || slot === undefined) return undefined;
    return this.weapons.get(weaponKey(player, slot));
  }

  /** Every loaded replay weapon of a player (all slots; the viewmodel warm-up compiles them ahead). */
  playerWeapons(player: number): LoadedWeapon[] {
    if (!this.enabled) return [];
    const out: LoadedWeapon[] = [];
    for (const [k, w] of this.weapons) if (k.startsWith(`${player}:`)) out.push(w);
    return out;
  }

  /** Loading done (or nothing to load). */
  get ready(): boolean {
    return this.state === 'ready' || this.state === 'none';
  }

  /**
   * Unit 93: the round's weapon parts settled so far (the loading screen's Equipment stage): one per part key
   * of the round's loadouts; `missing` = parts without a model (the operator export stands in). Done once the
   * weapons are composed.
   */
  progress(): { done: number; total: number; missing: number } {
    if (!this.enabled || this.state === 'none' || this.state === 'idle')
      return { done: 0, total: 0, missing: 0 };
    const keys = loadoutUids(this.loadouts.values(), this.skins);
    let done = 0;
    let missing = 0;
    for (const k of keys) {
      if (!this.assets.has(k)) continue;
      done++;
      // a skinned build that failed falls back to the default-skin build of the part (unit 85)
      const base = k.split('-')[0];
      if (this.assets.get(k) === null && !this.assets.get(base)) missing++;
    }
    // composing (reticle textures) is the last step
    if (this.state !== 'ready') done = Math.min(done, keys.length - 1);
    return { done: Math.max(0, done), total: keys.length, missing };
  }

  /** A weapon part's loaded asset: its skinned build, else the default-skin build. */
  private part(w: WeaponLoadout, uid: string): LoadedAttachment | null | undefined {
    const a = this.assets.get(partKey(w, uid, this.skins));
    return a ?? this.assets.get(uid);
  }

  private async load(gen: number): Promise<void> {
    const build = assetBuildKey();
    if (build !== this.assetsBuild) {
      this.assets.clear();
      this.failures.clear();
      this.assetsBuild = build;
    }
    await this.fetchAssets(loadoutUids(this.loadouts.values(), this.skins));
    // unit 85: a skinned build that failed falls back to the part's default-skin build
    const fallback = new Set<string>();
    for (const w of this.loadouts.values())
      for (const u of Object.values(w.parts))
        if (u && partKey(w, u, this.skins) !== u && this.assets.get(partKey(w, u, this.skins)) === null)
          fallback.add(u);
    if (fallback.size) await this.fetchAssets([...fallback].sort());
    await this.compose(gen);
  }

  private async fetchAssets(keys: string[]): Promise<void> {
    const build = this.assetsBuild;
    const want = keys.filter((u) => !this.assets.has(u));
    if (want.length) {
      let refs: Record<string, AttachmentRef | null> = {};
      let why: unknown = 'no model could be built for this attachment';
      try {
        refs = (await invoke('assets:ensureAttachments', want, assetBuildOptions(build))) ?? {};
      } catch (e) {
        console.warn('[optics] ensureAttachments failed', e instanceof Error ? e.message : e);
        why = e;
      }
      const unbuilt: string[] = [];
      await Promise.all(
        want.map(async (u) => {
          const ref = refs[u];
          if (!ref) {
            unbuilt.push(u);
            this.assets.set(u, null);
            return;
          }
          let manifest = true;
          try {
            const res = await fetch(ref.manifestUrl);
            if (!res.ok) throw new Error(`manifest ${res.status}`);
            const asset = (await res.json()) as AttachmentAsset;
            if (asset?.format !== 'r6-attachment') throw new Error('not an r6-attachment manifest');
            manifest = false;
            let glbError: string | undefined;
            const part = asset.model?.url
              ? await loadPart(asset.model.url, ref.manifestUrl, `attachment ${u}`, (err) => {
                  if (err) glbError = err;
                })
              : undefined;
            // unit 124: why this part draws nothing (the registry entry is written once the weapons compose)
            const f = glbError ? glbFailure(glbError, 'model') : part ? undefined : manifestFailure(asset);
            if (f) this.failures.set(u, f);
            this.assets.set(u, { asset, part });
          } catch (e) {
            console.warn(`[optics] attachment ${u} unavailable`, e instanceof Error ? e.message : e);
            this.failures.set(u, glbFailure(e, manifest ? 'manifest' : 'model'));
            this.assets.set(u, null);
          }
        }),
      );
      if (unbuilt.length) {
        // unit 124: ask the main process which extraction step failed for each key without a model
        let whyOf: Record<string, string> = {};
        try {
          whyOf = (await invoke('assets:attachmentFailures', unbuilt, assetBuildOptions(build))) ?? {};
        } catch {
          /* an older main process: the generic reason */
        }
        const fallbackWhy = why instanceof Error ? why.message : String(why);
        for (const u of unbuilt) this.failures.set(u, extractFailure(whyOf[u] ?? fallbackWhy));
      }
    }
  }

  /**
   * Unit 124: one fallback entry per replay weapon or part that is not drawn from its own model, with the step
   * that failed (diagnose.ts). Runs once per round, after composing (never per frame).
   */
  private reportFallbacks(): void {
    const source = assetsSourceText(this.round);
    const failureOf = (w: WeaponLoadout, uid: string): PartFailure =>
      this.failures.get(partKey(w, uid, this.skins)) ??
      this.failures.get(uid) ?? { step: 'extract', detail: 'no model was built' };
    for (const [k, w] of this.loadouts) {
      const uid = w.parts.weapon;
      if (!uid) continue;
      const weapon = this.part(w, uid);
      const name = w.name ?? weapon?.asset.name;
      if (!weapon?.part) {
        const e = partEntry(name, 'weapon', uid, weapon?.asset.name);
        recordFallback(e.area, e.item, e.fallback, failureReason(failureOf(w, uid), source));
        continue;
      }
      for (const [role, u] of Object.entries(w.parts) as [AttachmentRole, string | undefined][]) {
        if (role === 'weapon' || !u) continue;
        const a = this.part(w, u);
        if (a?.part || a?.asset.none) continue;
        const e = partEntry(name, role, u, a?.asset.name);
        recordFallback(e.area, e.item, e.fallback, failureReason(failureOf(w, u), source));
      }
      for (const a of this.weapons.get(k)?.unplacedParts ?? []) {
        const e = partEntry(name, a.role, a.uid, a.name);
        const f: PartFailure = {
          step: 'part',
          detail: a.mount
            ? `no socket ${a.mount} on the weapon model`
            : 'no mount socket on the weapon model',
        };
        recordFallback(e.area, e.item, e.fallback, failureReason(f, source));
      }
    }
  }

  private async compose(gen: number): Promise<void> {
    if (gen !== this.gen) return;
    const textures = new Map<string, THREE.Texture>();
    const urls = new Set<string>();
    for (const w of this.loadouts.values()) {
      const s = w.parts.sight ? this.part(w, w.parts.sight)?.asset.sight : undefined;
      for (const r of s?.reticles ?? []) if (r.textureUrl) urls.add(r.textureUrl);
    }
    await Promise.all(
      [...urls].map(async (url) => {
        const t = await loadReticleTexture(url);
        if (t) textures.set(url, t);
      }),
    );
    if (gen !== this.gen) return;
    for (const [k, w] of this.loadouts) {
      const weapon = w.parts.weapon ? this.part(w, w.parts.weapon) : undefined;
      if (!weapon) continue;
      const atts: LoadedAttachment[] = [];
      for (const [role, uid] of Object.entries(w.parts)) {
        if (role === 'weapon' || !uid) continue;
        const a = this.part(w, uid);
        if (a) atts.push(a);
      }
      const c = composeWeapon(w.slot, weapon, atts, textures);
      if (c) this.weapons.set(k, c);
    }
    this.state = 'ready';
    if (this.enabled) this.reportFallbacks();
  }

  stats(): OpticsStats {
    const weapons: OpticsWeaponStats[] = [];
    let failed = 0;
    for (const [k, w] of this.loadouts) {
      for (const [role, uid] of Object.entries(w.parts))
        if (uid && role !== 'weapon' && !this.part(w, uid)) failed++;
      const c = this.weapons.get(k);
      if (!c) continue;
      const sight = w.parts.sight ? this.part(w, w.parts.sight)?.asset : undefined;
      const skinned: string[] = [];
      const skinMissing: Record<string, string> = {};
      let dressing = 0;
      for (const [role, uid] of Object.entries(w.parts)) {
        const eq = uid ? this.part(w, uid)?.asset.equippedSkin : undefined;
        if (eq?.applied) skinned.push(role);
        else if (eq?.missing) skinMissing[role] = eq.missing;
        dressing += eq?.dressing ?? 0;
      }
      weapons.push({
        player: w.player,
        slot: w.slot,
        sight: sight?.name,
        magnification: c.magnification,
        aim: c.aim?.map((x) => Math.round(x * 1e4) / 1e4) as Vec3 | undefined,
        sightHeight: Math.round(c.sightHeight * 1e4) / 1e4,
        ...c.stats,
        ...(w.skin && this.skins ? { skin: w.skin, skinned, skinMissing, dressing } : {}),
      });
    }
    return {
      state: this.state,
      loadouts: this.loadouts.size,
      composed: this.weapons.size,
      missingWeapons: this.state === 'ready' ? this.loadouts.size - this.weapons.size : 0,
      fallbackOptics: weapons.filter((w) => w.fallbackOptic).length,
      attachments: {
        real: weapons.reduce((a, w) => a + w.real, 0),
        unplaced: weapons.reduce((a, w) => a + w.unplaced, 0),
        failed,
      },
      weapons,
    };
  }

  dispose(): void {
    this.gen++;
    this.offReveal?.();
    this.offReveal = undefined;
    this.weapons.clear();
    this.assets.clear();
    this.failures.clear();
    clearReticleTextures();
  }
}
