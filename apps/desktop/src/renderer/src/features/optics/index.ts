/**
 * Optics (unit 55): the game's weapon attachments from the replay loadout — real sights with lens glass and
 * collimated reticles, magnified scopes, barrels, grips, lasers and magazines on the replay's own weapon, in
 * first and third person. The characters system asks `weapon(player, slot)` every frame; until the
 * attachment models are built and loaded (asset job `attachments`) it keeps the operator export with the
 * procedural rail optic.
 */
import type { AttachmentAsset, AttachmentRef, RoundData, Vec3 } from '@r6/shared';
import type * as THREE from 'three';
import { invoke } from '../../bridge';
import { assetBuildKey, assetBuildOptions } from '../../data/assetBuild';
import { type LoadedWeapon, loadPart } from '../characters/assets';
import type { WeaponKind } from '../characters/rig';
import { type ComposedWeapon, composeWeapon, type LoadedAttachment } from './compose';
import { loadoutUids, roundWeaponLoadouts, type WeaponLoadout, weaponKey } from './loadout';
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

  setRound(round: RoundData | null): void {
    const gen = ++this.gen;
    this.weapons.clear();
    this.loadouts = roundWeaponLoadouts(round);
    if (!this.loadouts.size) {
      this.state = 'none';
      return;
    }
    this.state = 'loading';
    this.load(gen).catch((e) => {
      console.warn('[optics] load failed', e instanceof Error ? e.message : e);
      if (gen === this.gen) this.state = 'ready';
    });
  }

  /** The replay weapon of a player's slot with its attachments, once loaded. */
  weapon(player: number, slot: number | undefined, kind: WeaponKind): LoadedWeapon | undefined {
    if (!this.enabled || kind === 'none' || slot === undefined) return undefined;
    return this.weapons.get(weaponKey(player, slot));
  }

  private async load(gen: number): Promise<void> {
    const build = assetBuildKey();
    if (build !== this.assetsBuild) {
      this.assets.clear();
      this.assetsBuild = build;
    }
    const want = loadoutUids(this.loadouts.values()).filter((u) => !this.assets.has(u));
    if (want.length) {
      let refs: Record<string, AttachmentRef | null> = {};
      try {
        refs = (await invoke('assets:ensureAttachments', want, assetBuildOptions(build))) ?? {};
      } catch (e) {
        console.warn('[optics] ensureAttachments failed', e instanceof Error ? e.message : e);
      }
      await Promise.all(
        want.map(async (u) => {
          const ref = refs[u];
          if (!ref) {
            this.assets.set(u, null);
            return;
          }
          try {
            const res = await fetch(ref.manifestUrl);
            if (!res.ok) throw new Error(`manifest ${res.status}`);
            const asset = (await res.json()) as AttachmentAsset;
            if (asset?.format !== 'r6-attachment') throw new Error('not an r6-attachment manifest');
            const part = asset.model?.url
              ? await loadPart(asset.model.url, ref.manifestUrl, `attachment ${u}`)
              : undefined;
            this.assets.set(u, { asset, part });
          } catch (e) {
            console.warn(`[optics] attachment ${u} unavailable`, e instanceof Error ? e.message : e);
            this.assets.set(u, null);
          }
        }),
      );
    }
    if (gen !== this.gen) return;
    const textures = new Map<string, THREE.Texture>();
    const urls = new Set<string>();
    for (const w of this.loadouts.values()) {
      const s = w.parts.sight ? this.assets.get(w.parts.sight)?.asset.sight : undefined;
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
      const weapon = w.parts.weapon ? this.assets.get(w.parts.weapon) : undefined;
      if (!weapon) continue;
      const atts: LoadedAttachment[] = [];
      for (const [role, uid] of Object.entries(w.parts)) {
        if (role === 'weapon' || !uid) continue;
        const a = this.assets.get(uid);
        if (a) atts.push(a);
      }
      const c = composeWeapon(w.slot, weapon, atts, textures);
      if (c) this.weapons.set(k, c);
    }
    this.state = 'ready';
  }

  stats(): OpticsStats {
    const weapons: OpticsWeaponStats[] = [];
    let failed = 0;
    for (const [k, w] of this.loadouts) {
      for (const [role, uid] of Object.entries(w.parts))
        if (uid && role !== 'weapon' && this.assets.get(uid) === null) failed++;
      const c = this.weapons.get(k);
      if (!c) continue;
      const sight = w.parts.sight ? this.assets.get(w.parts.sight)?.asset : undefined;
      weapons.push({
        player: w.player,
        slot: w.slot,
        sight: sight?.name,
        magnification: c.magnification,
        aim: c.aim?.map((x) => Math.round(x * 1e4) / 1e4) as Vec3 | undefined,
        sightHeight: Math.round(c.sightHeight * 1e4) / 1e4,
        ...c.stats,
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
    this.weapons.clear();
    this.assets.clear();
    clearReticleTextures();
  }
}
