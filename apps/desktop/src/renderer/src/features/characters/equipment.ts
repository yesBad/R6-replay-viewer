/**
 * Unit 93: the round's equipment prefetched while the loading screen is up (docs/units/93-equipment-prefetch.md).
 *
 * Before, gadget models, held items, shields and weapon attachments loaded on demand: a device showed its
 * proxy shape until its GLB arrived, a held gadget appeared empty-handed, and their programs were built in
 * play (0.06–0.25 s frames, docs/units/46-frame-cost.md "Not done"). Now, when a round arrives:
 *
 *  1. The set comes from the round (equipment/set.ts): device and barricade models start loading at once
 *     (one `assets:ensureGadgets` for all), the attachments with the optics library (unit 55), the muzzle
 *     lookup with the fx system (unit 59).
 *  2. Once the round's characters are in and the animation library is known, each loaded hero's fpanim.json
 *     names its held items (gadget-slot items, drone, phone, knife, shield): their models load too.
 *  3. Once the map and its lighting are in (the lit programs are keyed on the map's GI configuration), every
 *     loaded model is compiled the way it is drawn: device / barricade templates (shared by their instances),
 *     and every weapon and held item in a third-person holder (rim material) and in the viewmodel's (its
 *     material adapter), through the engine's `compilePrograms`, a few groups at a time.
 *  4. The fx and decal libraries the fx / decal systems fetch once the map is in must have settled.
 *
 * Compiled groups stay alive (their holders keep the programs) while the round uses them: a round switch on the
 * same map compiles only the items that are new, and the previous round's groups are released once the new
 * round's warm-up is through (so the weapons of operators no longer in the match can be freed). A map change
 * drops them all.
 *
 * Progress (`equipment/progress.ts`) feeds the loading screen's Equipment stage: items settled / total, then
 * shader groups compiled / planned. Nothing blocks forever (`equipmentCaps`, engine/warmFlags.ts): once the map
 * is in, the stage ends after `warmMs`, or when nothing (model, library, shader group, extraction job) has
 * progressed for `stallMs`; the rest keeps loading and compiling in the background. `registerWarmup('equipment')`
 * publishes the pending count in unit 94's warm-up registry (engine/warmups.ts). The Equipment stage gates the
 * reveal before the scene gate runs, and the count drops to 0 once the stage is complete (or capped), so the
 * loading screen counts this work once: in the Equipment stage, never again in "Compiling shaders (N left)".
 * Switches: `engine.experiment({ equipmentWarm, equipmentCaps })`. Test hook: `characters.equipment`.
 */
import type { RoundData } from '@r6/shared';
import * as THREE from 'three';
import { gadgetModel, instantiateGadget, loadGadgets, readyGadgetModel } from '../../data/gadgets';
import { useLoadSignals } from '../../data/loading';
import { registerTestHook } from '../../test/r6test';
import { type HoleStyle, holedClone } from '../destruction/barricadeHoles';
import type { BarricadeFrame } from '../destruction/barricades';
import { planksFromModel } from '../destruction/realBarricades';
import { cutReinforcementUids } from '../destruction/reinforcements';
import type { EngineContext } from '../engine/context';
import { equipmentCaps, warmFlags } from '../engine/warmFlags';
import { registerWarmup } from '../engine/warmups';
import {
  composeEquipment,
  type EquipmentPart,
  type EquipmentSignal,
  librarySettled,
  muzzleStatus,
  publishEquipment,
} from '../equipment/progress';
import { heldItemUids, type RoundEquipment, roundEquipment } from '../equipment/set';
import { enqueueRanked, WARM_RANK, type WarmRank } from '../equipment/warmOrder';
import type { OpticsLibrary } from '../optics';
import { animLibrary } from './anim';
import type { LoadedCharacter, LoadedPart, LoadedWeapon } from './assets';
import { WeaponHolder } from './character';
import { mergedDeviceSource, prepareDeviceInstance } from './deviceMerge';
import { accentProbe } from './devices';
import { fpAnims } from './fpanim';
import { itemWeapon } from './fpItems';
import { heldFlags } from './heldModels';
import { asViewmodelMaterial, cloneForCharacter, RENDER_ORDER, type RimUniforms } from './materials';
import { isMockRound } from './mockMelee';
import { shieldFlags, shieldModel } from './shields';
import { litNow } from './vmWarm';

/** Warm-up groups compiled at once (each holds the GPU process while ANGLE translates its shaders). */
const WARM_INFLIGHT = 3;
/** After the reveal (a capped load), late groups compile one at a time this far apart. */
const LATE_GAP_MS = 150;
/** Extraction job states that are still working. */
const ACTIVE_JOB: ReadonlySet<string> = new Set(['queued', 'running']);
/** After completion, late models (loaded after a cap) are looked for this often. */
const LATE_PLAN_MS = 1000;
/** The stage's bar: loads fill this share, the shader warm-up the rest. */
const LOAD_SHARE = 0.6;

type LoadState = 'loading' | 'ready' | 'missing';

interface WarmJob {
  key: string;
  /** Unit 145: when it is drawn (equipment/warmOrder.ts): the queue compiles what a round shows first first. */
  rank: WarmRank;
  /** 'world': drawn in the world, so also in the overhead view and the minimap (clipped); 'never': viewmodel. */
  clipped: 'world' | 'never';
  build: () => { root: THREE.Object3D; dispose?: () => void } | null;
}

/** A compiled (or compiling) group: its holder keeps the programs alive while a round uses it. */
interface WarmGroup {
  /** Releases the holder (template groups have none: the gadget cache owns the template). */
  dispose?: () => void;
  /** Round generation that last used it; older ones are released when the current round's warm-up ends. */
  gen: number;
  /** Compile outcome (undefined while in flight). */
  ok?: boolean;
  done: Promise<boolean>;
  /** performance.now() when its compile started, and how long it took (stats only). */
  t0: number;
  ms?: number;
}

export interface EquipmentDeps {
  optics: OpticsLibrary;
  /** Rim uniforms of a team (the 3P holder's material adapter; the program key is team-independent). */
  rim: () => RimUniforms;
  /** A loaded character by hero. */
  character: (hero: string) => LoadedCharacter | undefined;
  /** Every hero of the round is loaded or known missing (the characters system's load finished). */
  charactersSettled: () => boolean;
  /** The map (or the ghost map) is attached; the lighting has applied its configuration. Default: readiness flags. */
  scene?: () => { map: boolean; lighting: boolean; ghost: boolean };
}

export interface EquipmentStats extends EquipmentSignal {
  enabled: boolean;
  gadgets: Record<string, LoadState>;
  held: Record<string, LoadState>;
  heldDerived: boolean;
  attachments: { done: number; total: number; missing: number };
  muzzles?: string;
  libraries: { fx: boolean; decals: boolean; required: boolean };
  warm: {
    queued: number;
    inflight: number;
    compiled: number;
    failed: number;
    keys: string[];
    groups: number;
    /** This round's compiled groups: first start after the map was in, span to the last end, slowest, mean (ms). */
    timing?: { startMs: number; spanMs: number; maxMs: number; meanMs: number };
  };
  /** Names of the materials planned or compiled for this map (spec 93 matches them against `engine.compileLog`). */
  materials: string[];
  /** What a scene gate would see (`registerWarmup('equipment')`). */
  pending: number;
  /** ms from the prefetch start to complete (undefined: not yet). */
  ms?: number;
}

export class EquipmentPrefetch {
  private round: RoundData | null = null;
  private set: RoundEquipment = roundEquipment(null);
  /**
   * Unit 114: reinforcement models a hard breach cuts this round (their metal-style holed clones), found again each
   * time more gadget models settle (a reinforcement is known by its manifest's category, else by a uid range).
   */
  private cutReinforcements: string[] = [];
  /** Gadget models settled when `cutReinforcements` was found (-1: not yet this round). */
  private cutSettled = -1;
  private gen = 0;
  /** Warm-up generation: compiles of an earlier round or map are not counted. */
  private warmGen = 0;
  private planAt = 0;
  private startedAt = 0;
  private readonly gadgets = new Map<string, LoadState>();
  private readonly held = new Map<string, LoadState>();
  /** Shield model uids → heroes carrying them (the baked shield is per hero). */
  private readonly shieldHeroes = new Map<string, Set<string>>();
  private heldDerived = false;
  /** The map (or the ghost map) attached, then also its lighting (or the lighting gave up). */
  private mapShownAt: number | undefined;
  private mapReadyAt: number | undefined;
  private ghost = false;
  private readonly planned = new Set<string>();
  private readonly materialNames = new Set<string>();
  private queue: WarmJob[] = [];
  private inflight = 0;
  private compiled = 0;
  private failed = 0;
  private nextAt = 0;
  /** Groups compiled for the current map, by key (dropped when the map changes). */
  private readonly groups = new Map<string, WarmGroup>();
  private groupsMap: unknown = null;
  private completeAt: number | undefined;
  /** Items + groups settled at the last check, and when that count last changed (the stall cap). */
  private progressMark = 0;
  private progressAt = 0;
  /** The stage's bar (never moves back within a round). */
  private progress = 0;
  private timedOut = 0;
  private signal: EquipmentSignal = composeEquipment([], { done: 0, total: 0 }, { startedAt: 0 });
  private readonly offs: (() => void)[];

  constructor(
    private readonly ctx: EngineContext,
    private readonly deps: EquipmentDeps,
  ) {
    this.offs = [
      registerWarmup('equipment', () => this.pending()),
      registerTestHook('characters.equipment', () => this.stats()),
      // the scene's users of these materials, then the gadget templates the warm-up compiled
      registerTestHook('characters.equipmentUsers', ((names: string[]) => [
        ...materialUsers(this.ctx.scene, new Set(names)),
        ...[...this.gadgets.keys()].flatMap((u) => {
          const t = readyTemplate(u);
          return t ? materialUsers(t, new Set(names)).map((x) => ({ ...x, path: `template ${x.path}` })) : [];
        }),
      ]) as unknown as () => unknown),
    ];
  }

  /** Groups still to compile, or 1 while the prefetch is not complete; 0 once complete or capped (counted once). */
  pending(): number {
    if (!this.round) return 0;
    const n = this.queue.length + this.inflight;
    return this.completeAt === undefined ? Math.max(1, n) : 0;
  }

  /** A new round: derive its set and start the loads that need nothing else. */
  setRound(round: RoundData | null): void {
    ++this.gen;
    this.round = round;
    this.set = roundEquipment(round);
    this.cutReinforcements = [];
    this.cutSettled = -1;
    this.startedAt = performance.now();
    this.gadgets.clear();
    this.held.clear();
    this.shieldHeroes.clear();
    this.heldDerived = false;
    this.mapShownAt = undefined;
    this.mapReadyAt = undefined;
    this.ghost = false;
    this.resetWarm();
    this.completeAt = undefined;
    this.timedOut = 0;
    this.progressMark = 0;
    this.progressAt = this.startedAt;
    this.progress = 0;
    if (!round) return;
    // mock rounds carry no first-person animation data: no held items to look up
    if (isMockRound(round)) this.heldDerived = true;
    this.loadModels(this.set.gadgets, this.gadgets, this.gen);
    this.publish();
  }

  /** Request models (one ensure for all, then the GLB of each that has a build) and track them in `into`. */
  private loadModels(uids: readonly string[], into: Map<string, LoadState>, gen: number): void {
    const todo = uids.filter((u) => !into.has(u));
    if (!todo.length) return;
    for (const u of todo) into.set(u, 'loading');
    void loadGadgets(todo).then(
      (assets) => {
        for (const u of todo) {
          // no manifest: no model (a second ensure per uid would only ask the main process again)
          if (!assets[u]?.model) {
            this.settle(into, u, 'missing', gen);
            continue;
          }
          void gadgetModel(u).then(
            (m) => this.settle(into, u, m ? 'ready' : 'missing', gen),
            () => this.settle(into, u, 'missing', gen),
          );
        }
      },
      () => {
        for (const u of todo) this.settle(into, u, 'missing', gen);
      },
    );
  }

  private settle(into: Map<string, LoadState>, uid: string, s: LoadState, gen: number): void {
    if (gen !== this.gen) return;
    into.set(uid, s);
    this.publish();
  }

  /** Per frame (characters system): derive the held items, queue and run warm-ups, publish. */
  step(): void {
    if (!this.round) return;
    const now = performance.now();
    const map = this.ctx.map?.root ?? null;
    if (map !== this.groupsMap) {
      this.groupsMap = map;
      this.dropGroups();
    }
    if (!this.heldDerived) this.deriveHeld();
    if (this.mapReadyAt === undefined) this.checkScene(now);
    if (this.mapReadyAt !== undefined && this.warmOn()) {
      // while loading every frame; after completion only now and then (late models), so play costs nothing
      if (now >= this.planAt) {
        this.plan();
        this.planAt = this.completeAt === undefined ? 0 : now + LATE_PLAN_MS;
      }
      this.run(now);
    }
    // after completion the signal changes only when a late group compiles (published there)
    if (this.completeAt === undefined) this.publish(now);
  }

  /**
   * The lit programs are keyed on the map's lighting configuration: compile once both are in. A lighting that
   * does not arrive within `stallMs` of the map does not hold the warm-up (it compiles with what there is).
   */
  private checkScene(now: number): void {
    const s = (this.deps.scene ?? defaultScene)(this.ctx);
    if (!s.map) {
      this.mapShownAt = undefined;
      return;
    }
    this.mapShownAt ??= now;
    if (s.lighting || now - this.mapShownAt > equipmentCaps.stallMs) {
      this.mapReadyAt = now;
      this.ghost = s.ghost;
    }
  }

  private warmOn(): boolean {
    return warmFlags.equipment && !!this.ctx.compilePrograms;
  }

  /**
   * Held items: once the characters are in, each loaded hero's fpanim.json (fetched only with the animation
   * library's first-person section, as the per-frame code does: no 404 in mock mode) names them.
   */
  private deriveHeld(): void {
    if (!this.deps.charactersSettled()) return;
    const heroes = this.set.heroes.filter((h) => !!this.deps.character(h));
    if (!heroes.length) {
      this.heldDerived = true;
      return;
    }
    if (animLibrary.state === 'idle' || animLibrary.state === 'loading') return;
    if (!animLibrary.lib?.fp) {
      this.heldDerived = true; // no first-person section: no held-item clips, nothing is drawn in the hands
      return;
    }
    for (const h of heroes) fpAnims.poll(h);
    if (heroes.some((h) => fpAnims.state(h) === 'loading' || fpAnims.state(h) === 'idle')) return;
    this.heldDerived = true;
    const uids: string[] = [];
    for (const h of heroes) {
      const items = fpAnims.items(h, () => true);
      const players = this.set.players.filter((p) => p.hero === h);
      for (const ref of heldItemUids(items, players, {
        phone: heldFlags.phone,
        knife: heldFlags.knife,
        shields: shieldFlags.on,
      })) {
        uids.push(ref.uid);
        if (ref.kind === 'shield') {
          const s = this.shieldHeroes.get(ref.uid) ?? new Set<string>();
          s.add(h);
          this.shieldHeroes.set(ref.uid, s);
        }
      }
    }
    this.loadModels([...new Set(uids)].sort(), this.held, this.gen);
  }

  /** Queue the warm-up groups of everything loaded so far (each key once per round). */
  private plan(): void {
    const add = (job: WarmJob): boolean => {
      if (this.planned.has(job.key)) return false;
      this.planned.add(job.key);
      const have = this.groups.get(job.key);
      if (have) {
        // compiled (or compiling) for an earlier round on this map: this round uses it too
        have.gen = this.gen;
        this.track(have);
      } else enqueueRanked(this.queue, job);
      return true;
    };
    add({ key: 'accent', rank: WARM_RANK.first, clipped: 'world', build: () => accentProbe() });
    for (const [uid, st] of this.gadgets) {
      if (st !== 'ready') continue;
      const added = add({
        key: `tpl:${uid}`,
        rank: WARM_RANK.first,
        clipped: 'world',
        build: () => {
          const m = readyTemplate(uid);
          return m ? { root: m } : null;
        },
      });
      if (added) readyTemplate(uid)?.traverse((o) => this.noteMaterials((o as THREE.Mesh).material));
    }
    // a barricade once shot draws in holed clones of its materials (destruction/barricadeHoles.ts), and once broken
    // its loose planks (destruction/realBarricades.ts): own programs
    for (const uid of this.set.barricades)
      if (this.gadgets.get(uid) === 'ready') {
        add({
          key: `holes:${uid}`,
          rank: WARM_RANK.soon,
          clipped: 'world',
          build: () => holedGadget(uid, 'wood'),
        });
        add({
          key: `planks:${uid}`,
          rank: WARM_RANK.late,
          clipped: 'world',
          build: () => barricadePlanks(uid),
        });
      }
    // unit 114: a reinforcement a hard breach cuts this round draws in metal-style holed clones from the first cut
    // (destruction/reinforcements.ts): built in that frame before (real Chalet R04: two programs, 0.5 s)
    let settled = 0;
    for (const st of this.gadgets.values()) if (st !== 'loading') settled++;
    if (settled !== this.cutSettled) {
      this.cutSettled = settled;
      this.cutReinforcements = warmFlags.midround ? cutReinforcementUids(this.round) : [];
    }
    for (const uid of this.cutReinforcements)
      if (this.gadgets.get(uid) === 'ready')
        add({
          key: `rholes:${uid}`,
          rank: WARM_RANK.late,
          clipped: 'world',
          build: () => holedGadget(uid, 'metal'),
        });
    const weapons: LoadedWeapon[] = [];
    if (this.deps.optics.ready)
      for (const p of this.round?.players ?? []) weapons.push(...this.deps.optics.playerWeapons(p.index));
    for (const h of this.set.heroes) weapons.push(...(this.deps.character(h)?.weapons ?? []));
    // the players' weapons are drawn from the first frame (unit 145: queued before the held items)
    for (const w of weapons) this.addHolders(add, w, false, WARM_RANK.first);
    for (const [uid, st] of this.held) {
      if (st !== 'ready') continue;
      const heroes = this.shieldHeroes.get(uid);
      if (heroes) {
        for (const h of heroes) {
          const w = shieldModel(h, { state: 'carried', t: 0 });
          if (w) this.addHolders(add, w, true, WARM_RANK.soon);
        }
        continue;
      }
      const w = itemWeapon(uid);
      if (w) this.addHolders(add, w, false, WARM_RANK.soon);
    }
  }

  /** A weapon / held item in the third-person holder and in the viewmodel's. */
  private addHolders(add: (job: WarmJob) => boolean, w: LoadedWeapon, shield: boolean, rank: WarmRank): void {
    const key = w.key ?? `glb:${w.itemUid}:${w.slot}`;
    if (!this.planned.has(`tp:${key}`))
      for (let part: LoadedPart | undefined = w.part; part; part = part.lods)
        for (const src of [...part.skinned, ...part.rigid]) this.noteMaterials(src.material);
    add({
      key: `tp:${key}`,
      rank,
      clipped: 'world',
      build: () => {
        const rim = this.deps.rim();
        const h = new WeaponHolder(false, (m) => cloneForCharacter(m, rim), RENDER_ORDER.body);
        h.set('rifle', w);
        return { root: h.group, dispose: () => h.dispose() };
      },
    });
    add({
      key: `fp:${key}`,
      rank,
      clipped: 'never',
      build: () => {
        // characters/viewmodel.ts: the shield's window glass keeps its own (see-through) material
        const h = new WeaponHolder(
          true,
          (m) => (shield && m.userData.shieldGlass ? m.clone() : asViewmodelMaterial(m.clone())),
          RENDER_ORDER.viewmodel,
        );
        h.set('rifle', w);
        return { root: h.group, dispose: () => h.dispose() };
      },
    });
  }

  /** Count a group of this round: at once if its compile is over, else when it is. */
  private track(g: WarmGroup): void {
    if (g.ok !== undefined) {
      if (g.ok) this.compiled++;
      else this.failed++;
      return;
    }
    this.inflight++;
    const wgen = this.warmGen;
    void g.done.then((ok) => {
      if (wgen !== this.warmGen) return;
      this.inflight--;
      if (ok) this.compiled++;
      else this.failed++;
      this.nextAt = performance.now() + LATE_GAP_MS;
      this.publish();
    });
  }

  /** Compile queued groups: WARM_INFLIGHT at once while loading, one per LATE_GAP_MS after completion. */
  private run(now: number): void {
    const compile = this.ctx.compilePrograms;
    if (!compile) return;
    const late = this.completeAt !== undefined;
    const limit = late ? 1 : WARM_INFLIGHT;
    while (this.queue.length && this.inflight < limit && (!late || now >= this.nextAt)) {
      const job = this.queue.shift();
      if (!job) break;
      let built: ReturnType<WarmJob['build']>;
      try {
        built = job.build();
      } catch (e) {
        console.warn(`[equipment] warm-up ${job.key}`, e instanceof Error ? e.message : e);
        this.failed++;
        continue;
      }
      if (!built) {
        this.compiled++; // nothing to draw (model gone): counts as done
        continue;
      }
      // what the holder adds on top of the model (lens glass, reticles)
      built.root.traverse((o) => this.noteMaterials((o as THREE.Mesh).material));
      if (job.key !== 'accent' && !job.key.startsWith('tpl:')) litNow(built.root);
      const g: WarmGroup = {
        dispose: built.dispose,
        gen: this.gen,
        t0: now,
        done: compile(built.root, this.ctx.activeCamera ?? this.ctx.camera, { clipped: clipMode(job) }).then(
          () => true,
          () => false,
        ),
      };
      void g.done.then((ok) => {
        g.ok = ok;
        g.ms = performance.now() - g.t0;
      });
      this.groups.set(job.key, g);
      this.track(g);
      if (late) break;
    }
  }

  /** Item parts of the signal (loads), in the order the detail line names them. */
  private parts(): EquipmentPart[] {
    const count = (m: Map<string, LoadState>) => {
      let done = 0;
      let missing = 0;
      for (const s of m.values()) {
        if (s !== 'loading') done++;
        if (s === 'missing') missing++;
      }
      return { done, total: m.size, missing };
    };
    const parts: EquipmentPart[] = [{ label: 'Gadget models', ...count(this.gadgets) }];
    const att = this.deps.optics.progress();
    parts.push({ label: 'Weapon attachments', ...att });
    if (this.set.muzzles.weapons.length) {
      const st = muzzleStatus(this.round);
      parts.push({ label: 'Muzzle effects', done: st && st !== 'loading' ? 1 : 0, total: 1 });
    }
    parts.push({
      label: 'Held items',
      ...count(this.held),
      total: this.held.size + (this.heldDerived ? 0 : 1),
    });
    if (this.librariesRequired()) {
      parts.push({ label: 'Effects library', done: librarySettled('fx') ? 1 : 0, total: 1 });
      parts.push({ label: 'Decal library', done: librarySettled('decals') ? 1 : 0, total: 1 });
    }
    return parts;
  }

  /** The libraries are fetched once a real map is in (none for the ghost map). */
  private librariesRequired(): boolean {
    return this.mapReadyAt === undefined || !this.ghost;
  }

  private publish(now = performance.now()): void {
    if (!this.round) return;
    const parts = this.parts();
    const warmOn = this.warmOn();
    if (this.completeAt === undefined) this.checkComplete(parts, warmOn, now);
    const warm = warmOn
      ? { done: this.compiled + this.failed, total: this.planned.size }
      : { done: 0, total: 0 };
    const items = composeEquipment(parts, warm, { startedAt: this.startedAt });
    // loads fill LOAD_SHARE of the bar; the warm-up (planned once the map is in) the rest, so a growing plan
    // never moves the bar back
    const loads = items.total > 0 ? items.done / items.total : this.mapReadyAt !== undefined ? 1 : 0;
    const warmFrac = this.mapReadyAt === undefined ? 0 : warm.total > 0 ? warm.done / warm.total : 1;
    this.progress = Math.max(this.progress, LOAD_SHARE * loads + (1 - LOAD_SHARE) * warmFrac);
    const error = this.extractionError();
    this.signal = composeEquipment(parts, warm, {
      startedAt: this.startedAt,
      complete: this.completeAt !== undefined,
      timedOut: this.timedOut,
      progress: this.progress,
      ...(error ? { error } : {}),
    });
    publishEquipment(this.round, this.signal);
  }

  /** A failed `gadgets` / `attachments` extraction of this round's own models (not another lookup's). */
  private extractionError(): string | undefined {
    const mine = new Set<string>();
    const add = (u: string) => {
      for (const part of u.split('-')) mine.add(part.replace(/^0+(?=\d)/, ''));
    };
    for (const u of this.gadgets.keys()) add(u);
    for (const u of this.held.keys()) add(u);
    for (const u of this.set.attachments) add(u);
    for (const j of Object.values(useLoadSignals.getState().jobs)) {
      if (j.state !== 'error' || j.at < this.startedAt) continue;
      if (j.kind !== 'gadgets' && j.kind !== 'attachments') continue;
      const keys = (j.key ?? '').split(',').map((k) => k.trim().replace(/^0+(?=\d)/, ''));
      if (keys.some((k) => mine.has(k))) return j.message ?? 'unknown error';
    }
    return undefined;
  }

  /**
   * Complete once the map and its lighting are in, the loads and libraries have settled and every planned group is
   * compiled. Never blocks forever (`equipmentCaps`): once the map is in, it gives up after `warmMs`, or when
   * nothing has progressed for `stallMs` (a hung load or compile); a map that never arrives after `mapMs`.
   */
  private checkComplete(parts: readonly EquipmentPart[], warmOn: boolean, now: number): void {
    const left = (p: EquipmentPart) => p.total - Math.min(p.done, p.total);
    const loads = parts.reduce((n, p) => n + left(p), 0);
    const mark = parts.reduce((n, p) => n + Math.min(p.done, p.total), 0) + this.compiled + this.failed;
    if (mark !== this.progressMark) {
      this.progressMark = mark;
      this.progressAt = now;
    }
    // still working out the held items (operators loading or extracting, fpanim fetches): not a stall
    if (!this.heldDerived) this.progressAt = now;
    // a gadget or attachment extraction that reports progress is progress too (a cold cache builds for minutes)
    for (const j of Object.values(useLoadSignals.getState().jobs))
      if (
        (j.kind === 'gadgets' || j.kind === 'attachments') &&
        ACTIVE_JOB.has(j.state) &&
        j.at > this.progressAt
      )
        this.progressAt = Math.min(now, j.at);
    const finish = (pending: number) => {
      this.completeAt = now;
      this.timedOut = pending;
      if (pending) console.warn(`[equipment] continuing with ${pending} item(s) still loading or compiling`);
      this.releaseStale();
    };
    if (this.mapReadyAt === undefined) {
      // the map stage holds the loading screen meanwhile; this only guards a map that never arrives
      if (now - this.startedAt > equipmentCaps.mapMs) finish(loads + 1);
      return;
    }
    const since = Math.max(this.mapReadyAt, this.progressAt);
    const capped = now - this.mapReadyAt > equipmentCaps.warmMs || now - since > equipmentCaps.stallMs;
    // models that settled since the last step still get their groups planned before the end
    if (warmOn && !capped) this.plan();
    const warm = warmOn ? this.queue.length + this.inflight : 0;
    if (loads + warm === 0) finish(0);
    else if (capped) finish(loads + warm);
  }

  stats(): EquipmentStats {
    const rec = (m: Map<string, LoadState>) => Object.fromEntries(m);
    const st = muzzleStatus(this.round);
    return {
      ...this.signal,
      enabled: this.warmOn(),
      gadgets: rec(this.gadgets),
      held: rec(this.held),
      heldDerived: this.heldDerived,
      attachments: this.deps.optics.progress(),
      ...(st ? { muzzles: st } : {}),
      libraries: {
        fx: librarySettled('fx'),
        decals: librarySettled('decals'),
        required: this.librariesRequired(),
      },
      warm: {
        queued: this.queue.length,
        inflight: this.inflight,
        compiled: this.compiled,
        failed: this.failed,
        keys: [...this.planned],
        groups: this.groups.size,
        ...this.timing(),
      },
      materials: [...this.materialNames].sort(),
      pending: this.pending(),
      ...(this.completeAt !== undefined ? { ms: Math.round(this.completeAt - this.startedAt) } : {}),
    };
  }

  /** Compile timings of this round's groups (spec 93 reports them). */
  private timing(): { timing?: EquipmentStats['warm']['timing'] } {
    const gs = [...this.groups.values()].filter((g) => g.gen === this.gen && g.ms !== undefined);
    if (!gs.length || this.mapReadyAt === undefined) return {};
    const t0 = Math.min(...gs.map((g) => g.t0));
    const end = Math.max(...gs.map((g) => g.t0 + (g.ms ?? 0)));
    const ms = gs.map((g) => g.ms ?? 0);
    return {
      timing: {
        startMs: Math.round(t0 - this.mapReadyAt),
        spanMs: Math.round(end - t0),
        maxMs: Math.round(Math.max(...ms)),
        meanMs: Math.round(ms.reduce((a, b) => a + b, 0) / ms.length),
      },
    };
  }

  private noteMaterials(m: THREE.Material | THREE.Material[] | undefined): void {
    for (const x of Array.isArray(m) ? m : m ? [m] : []) if (x.name) this.materialNames.add(x.name);
  }

  /** Forget the planned and running warm-up (a new round, or a new map). */
  private resetWarm(): void {
    this.warmGen++;
    this.planned.clear();
    this.queue = [];
    this.inflight = 0;
    this.compiled = 0;
    this.failed = 0;
    this.nextAt = 0;
    this.planAt = 0;
  }

  /** The current round's warm-up is through: release the groups only earlier rounds used. */
  private releaseStale(): void {
    for (const [key, g] of this.groups) {
      if (g.gen === this.gen) continue;
      this.groups.delete(key);
      release(g);
    }
  }

  /**
   * The map changed (another map, or the same one reloaded): its programs are keyed on its lighting, so nothing
   * compiled before counts. Wait for the new map and lighting, then compile again (after completion: in the
   * background, one group at a time).
   */
  private dropGroups(): void {
    for (const g of this.groups.values()) release(g);
    this.groups.clear();
    this.materialNames.clear();
    this.resetWarm();
    this.mapShownAt = undefined;
    this.mapReadyAt = undefined;
  }

  dispose(): void {
    this.gen++;
    this.dropGroups();
    this.round = null;
    for (const off of this.offs) off();
  }
}

/** Release a group's holder (after its compile, if it is still running). */
function release(g: WarmGroup): void {
  if (!g.dispose) return;
  if (g.ok !== undefined) g.dispose();
  else void g.done.then(() => g.dispose?.());
}

/**
 * The map system's and the lighting's readiness (window.__r6test, always installed): the map (or the ghost map)
 * is attached; the lighting has applied its GI configuration, which keys the lit programs.
 */
function defaultScene(ctx: EngineContext): { map: boolean; lighting: boolean; ghost: boolean } {
  const api = typeof window !== 'undefined' ? window.__r6test : undefined;
  return {
    map: !!api?.isReady('map'),
    lighting: !!api?.isReady('lighting'),
    ghost: ctx.scene.userData.ghost === true,
  };
}

/**
 * How a group compiles (engine `compilePrograms`). World items are also drawn clipped (overhead view, minimap):
 * real Chalet / Villa R04 still built those variants in the first minute while they waited in the program gate's
 * background queue behind the map's own, so they compile now (`warmFlags.equipmentClip`), else later as the map's.
 */
function clipMode(job: WarmJob): 'now' | 'later' | 'never' {
  if (job.clipped === 'never') return 'never';
  return warmFlags.equipmentClip ? 'now' : 'later';
}

/** A loaded gadget template (devices and barricades instantiate it; its materials are theirs). */
function readyTemplate(uid: string): THREE.Object3D | null {
  return readyGadgetModel(uid)?.template ?? null;
}

/**
 * Spec 93 (`characters.equipmentUsers`): the scene's meshes that draw materials of these names, with what selects
 * their program besides the material (skinning, alpha test, sides) and the names of their ancestors.
 */
function materialUsers(scene: THREE.Object3D, names: Set<string>) {
  const out: { material: string; skinned: boolean; alphaTest: number; side: number; path: string }[] = [];
  scene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || out.length >= 40) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!m || !names.has(m.name)) continue;
      const path: string[] = [];
      for (let p: THREE.Object3D | null = o; p && path.length < 6; p = p.parent) path.push(p.name || p.type);
      out.push({
        material: m.name,
        skinned: (o as THREE.SkinnedMesh).isSkinnedMesh === true,
        alphaTest: m.alphaTest,
        side: m.side,
        path: path.join(' < '),
      });
    }
  });
  return out;
}

let holeMask: THREE.DataTexture | null = null;

/**
 * A barricade (`wood`) or reinforcement (`metal`) instance as destruction/barricadeHoles.ts and reinforcements.ts
 * draw it once hit: an instance of the template, lit as the lighting rig lights the devices layer's instances,
 * then every mesh in a holed clone of its material (the clone keeps the lighting hook and adds the holes patch to
 * the program key). Unit 114: the devices layer draws the merged copy of the model (characters/deviceMerge.ts),
 * whose meshes can differ in program inputs from the parts (attributes): both shapes are compiled. Never drawn.
 */
function holedGadget(uid: string, style: HoleStyle): { root: THREE.Object3D; dispose: () => void } | null {
  const model = readyGadgetModel(uid);
  if (!model) return null;
  const root = instantiateGadget(model);
  const merged = warmFlags.midround
    ? mergedDeviceSource(model.template, {
        skinned: model.asset?.model?.skinned,
        spinNodes: model.asset?.model?.spin?.map((s) => s.node),
      })
    : null;
  if (merged) {
    const inst = merged.clone(true);
    prepareDeviceInstance(inst);
    root.add(inst);
  }
  litNow(root);
  holeMask ??= new THREE.DataTexture(new Uint8Array(2), 1, 1, THREE.RGFormat, THREE.UnsignedByteType);
  const mask = holeMask;
  const axis = new THREE.Vector4(1, 0, 0, 0);
  const heat = { value: 0 };
  const clones: THREE.Material[] = [];
  const holed = (m: THREE.Material) => {
    const c = holedClone(m, mask, new THREE.Matrix4(), axis, axis, style, heat);
    clones.push(c);
    return c;
  };
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || o.name === 'team-light') return;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(holed) : holed(mesh.material);
  });
  return {
    root,
    dispose: () => {
      for (const c of clones) c.dispose();
    },
  };
}

/**
 * The loose planks a broken barricade drops, made by the destruction layer's own `planksFromModel` from a lit
 * instance (boards in a plain clone of the model's first material: lit since unit 151's `litClones`, three's own
 * lighting without it), so the warm-up builds the program the planks draw with, whatever it is. Never drawn.
 */
function barricadePlanks(uid: string): { root: THREE.Object3D; dispose: () => void } | null {
  const model = readyGadgetModel(uid);
  if (!model) return null;
  const inst = instantiateGadget(model);
  litNow(inst);
  const planks = planksFromModel({ entityId: `warm:${uid}`, frame: NO_FRAME }, inst, inst);
  if (!planks) return null;
  const root = new THREE.Group();
  for (const p of planks.pieces ?? []) root.add(p);
  return { root, dispose: planks.dispose };
}

/** `planksFromModel` reads only the request's entity id; the doorway frame is the destruction layer's. */
const NO_FRAME: BarricadeFrame = {
  base: [0, 0, 0],
  right: [1, 0, 0],
  normal: [0, 0, 1],
  width: 1,
  height: 1,
  fitted: { floor: false, jambs: false, header: false, yaw: false },
};
