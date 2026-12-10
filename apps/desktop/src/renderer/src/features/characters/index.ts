/**
 * Characters (unit 26): tiered operator bodies, first-person viewmodel and aim overlays.
 *
 *   T0 capsule (team colour) · T1 static GLB mesh with stance poses · T2 procedural rig (GLB skinned mesh
 *   or proxy mannequin): leg IK to replay foot targets / procedural gait, spine pitch + lean roll + head
 *   look, weapon in the hands (RightHand/LeftHand IK), crouch / prone / DBNO crawl / death fall.
 *   Team outlines: rim light + outline hull + x-ray through walls (`settings.render.outlines`).
 *   First person (fpv): arms + weapon on the camera with bob, sway, recoil on shots, ADS, reload dip.
 *   Overlays: aim indicator rays (`hud.elements.aimIndicators`), muzzle flashes, kill lines, name tags
 *   (`hud.elements.nameTags`), drone / gadget proxies from `snapshot.devices`.
 *   Melee (unit 39): wind-up + thrust on the rig and the viewmodel, victim flinch (timeline `meleeAt`).
 *   Game animations (unit 45): with the animation library in the asset cache, T2 bodies play the game's
 *   melee clips (move × posture × hit / miss) aligned on the replay melee events (anim.ts). The library
 *   is fetched once a round has melee events.
 * The followed player's own body is hidden in fpv. Test hooks: `__r6test.call('characters')`,
 * `characters.animReload` (unit 45);
 * `characters.mockMelee` adds local mock melee events to a mock round (until unit 35's mock has them).
 */
import {
  type AnimClipData,
  type PlayerSnapshot,
  type Quat,
  type RoundData,
  type Settings,
  sampleStep,
  sampleVec3,
  type Vec3,
  type WeaponTrack,
} from '@r6/shared';
import * as THREE from 'three';
import { assetBuildKey } from '../../data/assetBuild';
import { markReady, registerTestHook } from '../../test/r6test';
import { eyeHeight, sampleView } from '../camera';
import { registerQualityStep } from '../engine/AdaptiveQuality';
import type { EngineContext } from '../engine/context';
import { minimapTuning, profileMark } from '../engine/EngineProfile';
import { afterNextFrame, roundPart, roundWork } from '../engine/EngineRoundCost';
import { registerSystem } from '../engine/registry';
import { warmFlags } from '../engine/warmFlags';
import { registerWarmup, trackWarmup, warmupState } from '../engine/warmups';
import { setFlashSpriteProvider } from '../fx/muzzle';
import { OpticsLibrary } from '../optics';
import { adsPolish, adsPolishHook } from './adsPolish';
import { animLibrary, clipSkeleton, type MeleePlay, meleeLayer, meleePosture } from './anim';
import { animActionsHook, deathInfo, downStateAt, reviveTail } from './animActions';
import {
  advanceLocoPhase,
  animatePose,
  animLocoHook,
  deathClip,
  footMarks,
  footPhase,
  type LocoInfo,
  type LocoInfoAction,
  LocoLibraryPoll,
} from './animLoco';
import {
  clearGltfCache,
  evictStaleCharacters,
  type LoadedCharacter,
  type LoadedWeapon,
  releaseCharacter,
} from './assets';
import {
  CharacterView,
  disposeCapsuleGeometry,
  disposeSharedMannequins,
  disposeSharedWeaponResources,
  showFlash,
} from './character';
import { DeviceProxies } from './devices';
import {
  type DriveOptions,
  type DriveResult,
  type DriveState,
  drivePlayer,
  newDriveState,
  stepDrive,
  weaponIndex,
} from './drive';
import { type AimEntry, AimIndicators, KILL_LINE_S, type KillLine, KillLines, NameTag } from './effects';
import { EquipmentPrefetch } from './equipment';
import {
  animFpHook,
  type FpFrame,
  type FpPose,
  type FpRig,
  type FpWeaponClips,
  fpAnims,
  fpRig,
  fpStats,
  overrideWeight,
  reloadClipAt,
  reloadLayer,
  solveFp,
  sprintAt,
  THROW_LEAD,
} from './fpanim';
import {
  fpItemFlags,
  type HeldItemState,
  heldItemAt,
  heldSizes,
  itemClips,
  itemClips3p,
  itemWeapon,
} from './fpItems';
import { type FpKick, fpKickAt, fpRecoilFlags, kickClassOf } from './fpRecoil';
import {
  heldFlags,
  heldStats,
  knifeFrame3p,
  knifeFrameFp,
  knifeModel,
  recordKnife,
  resetHeldStats,
  socketModel,
} from './heldModels';
import { HeroRetry } from './heroRetry';
import { CharacterLodPicker } from './lod';
import {
  createTeamMaterials,
  disposeTeamMaterials,
  setOutlines,
  setTeamColor,
  type TeamMaterials,
} from './materials';
import { clamp, qrot } from './math3';
import { isMockRound, mockMeleeEvents } from './mockMelee';
import { releaseOutlines } from './outlineShare';
import {
  isBodyVisible,
  isSelfHidden,
  selectPoseKind,
  selectTier,
  stanceIndex,
  type Tier,
  tierKey,
} from './pose';
import { poseAudit, poseAuditHook, recordPose } from './poseAudit';
import {
  ANIM_RATE_STEP,
  animRateEvery,
  animRateOn,
  type CharCpuFlags,
  charCpuFlags,
  charCpuStats,
  DYING_S,
  EDGE_MARGIN_PX,
  PoseCuller,
  poseSkipOf,
  TAG_MARGIN_PX,
} from './poseSkip';
import { rappelPose, rappelStats } from './rappel';
import {
  bodyYawOf,
  hookAt,
  type RappelAt,
  rappelAt,
  rappelEye,
  ropeHips,
  ropeVelocity,
  standInOffset,
} from './rappelState';
import { characterLoadSignal, setCharacterLoad } from './readiness';
import { blendPose, type RigInput, type RigPose, solveRig, solveViewmodel, staticInput } from './rig';
import { RopeMeshes } from './rope';
import { loadRound } from './roundLoad';
import { replaceStale, roundViewFlags, runSliced, sameView, type ViewIdentity } from './roundViews';
import {
  clearShieldCache,
  type PawnShieldState,
  pawnShieldSpans,
  pawnShieldStateAt,
  resetShieldStats,
  type ShieldPose,
  shieldCacheSize,
  shieldFlags,
  shieldFrame3p,
  shieldFrameFp,
  shieldFramePawn3p,
  shieldItem,
  shieldModel,
  shieldMount,
  shieldMountOverride,
  shieldPoseAt,
  shieldSlot,
  shieldStats,
  shieldSwitchTimes,
} from './shields';
import { type RigSkeleton, resolveSkeleton } from './skeleton';
import { disposeSharedTextures, type TagContent } from './textures';
import {
  buildTimeline,
  FLASH_TIME,
  flashAt,
  lastShot,
  meleeClipAt,
  type PlayerTimeline,
  type RoundTimeline,
} from './timeline';
import {
  leanAt,
  MIRROR_MIN,
  mirrorAt,
  mirrorPairs,
  type TpAimInput,
  type TpAimResult,
  type TpSwitchLayer,
  tpAimCategory,
  tpAimFlags,
  tpAimHook,
  tpAimLayer,
  tpAimRecord,
  tpAimStats,
} from './tpAim';
import { HAND_GAP_MAX, tpItemFlags, tpItemLayer, tpItemPlan, tpStats } from './tpItems';
import { switchPhaseAt, tpWeaponFlags, tpWeaponsHook } from './tpSwitch';
import { Viewmodel, vmPass } from './viewmodel';
import { probeSight } from './vmProbe';
import { litNow, ViewmodelWarm, vmWarmFlags, type WarmStats } from './vmWarm';

export { solveTwoBone } from './ik';
export { selectPoseKind, selectTier } from './pose';

const TAG_FADE_NEAR = 45;
const TAG_FADE_FAR = 65;
/** Where a hidden tag is placed (read only; unit 120: not a new array per call). */
const TAG_HIDDEN: Vec3 = [0, 0, 0];
/** Unit 111: main-thread ms a slice of the models' view rebuild may take (one view at least). */
const VIEW_SLICE_MS = 8;

export interface CharactersStats {
  players: number;
  tiers: Tier[];
  visible: number;
  poses: string[];
  viewmodel: { visible: boolean; flash: number; weapon: string; melee: number };
  flashes: number;
  /** Drawn characters mid melee swing / flinching from a melee hit (unit 39). */
  melees: number;
  /** Unit 45: animation library state and drawn characters playing a game clip this frame. */
  animLibrary: string;
  animClips: number;
  /** Unit 49: drawn characters posed by the game's locomotion / death clips this frame. */
  animLoco: number;
  /** Unit 51: of those, posed by a death-machine clip / a DBNO or revive clip. */
  animActions: { death: number; down: number };
  flinches: number;
  aimRays: number;
  killLines: number;
  devices: number;
  nameTags: number;
  assets: number;
  /** Character LODs (./lod.ts): the level each player's body draws (-1: hidden or a capsule). */
  lods: number[];
  /** Unit 46: viewmodel warm-up (./vmWarm.ts). */
  vmWarm: WarmStats;
  /**
   * Unit 103 (./poseSkip.ts): players posed this frame, pose skipped off screen / by the animation rate, and
   * the running count of pose writes skipped / done because the pose was unchanged.
   */
  cpu: { posed: number; culled: number; rated: number; boneSkips: number; boneWrites: number };
  /** Unit 111: proxy-rig program warm-ups started (`proxyWarm`). */
  proxyWarms?: number;
  /**
   * Unit 127: players on a rope this frame: posed by the rappel clips / hung as an upright stand-in, and the
   * ropes drawn.
   */
  rappel?: { posed: number; clips: number; standIn: number; ropes: number };
}

/** Unit 103: what the pose skip of a frame reads (./poseSkip.ts). */
interface SkipFrame {
  /** Either skip switch is on. */
  on: boolean;
  /** The switches in effect this frame (the animation rate: the switch or Target 60 fps's step). */
  flags: Pick<CharCpuFlags, 'poseCull' | 'animRate'>;
  /** Another view draws the characters this frame. */
  otherViews: boolean;
  /** Seconds after death a body is always posed. */
  dyingFor: number;
  /** Animation-rate frame counter. */
  frame: number;
  drive: Pick<DriveOptions, 'dt' | 'snap'>;
}

/** The viewmodel's drawn materials (ids), to prepare its programs when they change. */
function viewmodelSignature(root: THREE.Object3D): string {
  let sig = '';
  root.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (!m) return;
    for (const x of Array.isArray(m) ? m : [m]) sig += `${x.id},`;
  });
  return sig;
}

class CharacterSystem {
  private readonly group = new THREE.Group();
  private readonly overlay = new THREE.Group();
  private views: CharacterView[] = [];
  private tags: NameTag[] = [];
  private drive: DriveState[] = [];
  private timeline: RoundTimeline | null = null;
  private weapons = new Map<string, WeaponTrack>();
  /** Unit 126: scratch kick of the procedural viewmodel. */
  private readonly kickTmp: FpKick = { pitch: 0, back: 0, drop: 0, roll: 0 };
  /** Unit 68: players with a primary (slot 2) weapon track; the others carry a shield in its place. */
  private primaryOwners = new Set<number>();
  /** Loaded characters by hero, kept across rounds (operators repeat within a match). */
  private loaded = new Map<string, LoadedCharacter>();
  private unavailable = new Set<string>();
  /** Unit 92: what failed to load per hero (files or the whole operator), a note for later rounds. */
  private failed = new Map<string, string[]>();
  /** Unit 92: why an earlier round found no animation library (a note for later rounds, not a failure). */
  private animMissing: string | undefined;
  /** Game build `loaded` came from: a round on another build (older season) reloads its characters. */
  private loadedBuild: string | undefined;
  /** Unit 145: failed operator loads, retried by a later round after a backoff (bounded). */
  private readonly retry = new HeroRetry();
  /** Unit 145: characters a retry replaced; released once the next round's views no longer show them. */
  private retired: LoadedCharacter[] = [];
  private readonly team: [TeamMaterials, TeamMaterials];
  private colours: string;
  /** Unit 120: the team colours `colours` was last checked against. */
  private colourSeen: readonly string[] = [];
  private quality: string;
  /** Unit 120: the `charSkinShare` state the views were built with. */
  private skinShare = charCpuFlags.skinShare;
  /** Unit 111: the views the round's models replace are built a slice per frame (`rebuildViewsSliced`). */
  private viewSlice = { gen: 0, pending: false };
  /** Unit 111: the map and quality the proxy rig's programs were compiled for (`warmProxyPrograms`). */
  private proxyWarmed: { map: unknown; quality: string } | null = null;
  /** Proxy warm-ups started (stats / tests). */
  private proxyWarms = 0;
  private aim: AimIndicators | null = null;
  private readonly kills = new KillLines();
  /** Unit 127: the rappel ropes (one instanced mesh) and per-frame scratch. */
  private readonly ropes = new RopeMeshes(16);
  private readonly ropeVel: Vec3 = [0, 0, 0];
  private readonly ropeOff: Vec3 = [0, 0, 0];
  private readonly ropeTop: Vec3 = [0, 0, 0];
  private readonly devices = new DeviceProxies();
  private readonly viewmodel = new Viewmodel();
  /** Unit 46: every player's viewmodel programs compiled ahead (./vmWarm.ts). */
  private readonly vmWarm = new ViewmodelWarm();
  private vmWarmTick = 0;
  /** Materials the viewmodel showed when last prepared (`viewmodelSignature`). */
  private vmSig = '';
  private gen = 0;
  private lastTime = Number.NaN;
  /** Character LODs: per-frame projection (./lod.ts). */
  private readonly lodPicker = new CharacterLodPicker();
  /** Unit 103: the main view for the pose skip (./poseSkip.ts), the frame counter of the animation rate. */
  private readonly poseCuller = new PoseCuller();
  private poseFrame = 0;
  private readonly skipFrame: SkipFrame = {
    on: false,
    flags: { poseCull: true, animRate: false },
    otherViews: true,
    dyingFor: DYING_S,
    frame: 0,
    drive: { dt: 0, snap: true },
  };
  /** Unit 120: `drivePlayer`'s options, filled per frame (it keeps nothing of them). */
  private readonly driveOpts: DriveOptions = { dt: 0, snap: true, weapons: new Map() };
  /** The library `skipFrame.dyingFor` was read from. */
  private dyingLib: unknown;
  /** Unit 103: per-frame scratch (no allocations per player). */
  private readonly camPos = new THREE.Vector3();
  private readonly tagPos = new THREE.Vector3();
  /** Unit 120: the name tag's input, filled per player (`NameTag.set` copies what it keeps). */
  private readonly tagIn: TagContent = { name: '', operator: '', color: '', state: 'alive' };
  private readonly aims: AimEntry[] = [];
  private readonly aimPool: AimEntry[] = [];
  private readonly locoInfo: LocoInfo & LocoInfoAction = { clips: 0, phase: 'feet' };
  private readonly clipAimInput = {} as RigInput;
  private readonly meleeInput = {} as RigInput;
  private readonly meleeWeapon = {} as RigInput['weapon'];
  private readonly tpAimIn: TpAimInput = { pitch: 0, aimYaw: 0, lean: 0, prone: 0, ads: 0, aim: 0 };
  private seeked = true;
  private fp: { p: PlayerSnapshot; d: DriveResult } | null = null;
  private offs: (() => void)[] = [];
  private readonly defaultSkeleton = resolveSkeleton();
  private flashes = 0;
  private melees = 0;
  private animClips = 0;
  /** The round's own events have a melee (the animation library is fetched only then). */
  private roundMelee = false;
  private animLoco = 0;
  private animDeath = 0;
  private animDown = 0;
  private readonly locoPoll = new LocoLibraryPoll();
  private flinches = 0;
  /** Unit 55: the replay weapons with their real attachments. */
  private readonly optics = new OpticsLibrary();
  /** Unit 93: the round's equipment prefetched and compiled under the loading screen (./equipment.ts). */
  private readonly equipment: EquipmentPrefetch;
  /** Unit 93: the round's operator models have loaded (or are known missing). */
  private heroesSettled = true;
  /** Unit 56: how the last first-person frame was drawn (`characters.vmSight`). */
  private vmLast: {
    path: 'clip' | 'procedural' | 'hidden' | 'item';
    reason?: string;
    weapon?: DriveResult['weapon'];
    layers?: Record<string, number>;
    hipFrom?: string;
    /** View-frame aim shift of the clip pose (m). */
    shift?: Vec3;
  } = { path: 'hidden', reason: 'no frame' };
  private fpWeaponHipFrom: string | undefined;
  private fpShift: Vec3 | undefined;
  /** Unit 58: the last first-person item frame (`characters.fpGadgets`). */
  private itemLast:
    | (HeldItemState & {
        item?: string;
        itemKind?: string;
        modelUid?: string;
        drawn: boolean;
        layers?: Record<string, number>;
      })
    | null = null;
  /** Unit 61: the last 3P item frame per player and weapon / socket pitch samples (`characters.tpItems`). */
  private tpLast: Record<number, Record<string, unknown>> = {};
  private readonly tpPitches: { gun: [number, number][]; item: [number, number][] } = { gun: [], item: [] };
  /** Unit 58: item frames drawn and their solve time (ms). */
  private itemFrames = 0;
  private itemMs = 0;
  private tagCount = 0;

  constructor(private readonly ctx: EngineContext) {
    this.group.name = 'characters';
    this.overlay.name = 'character-overlays';
    this.team = [createTeamMaterials(ctx.teamColors[0]), createTeamMaterials(ctx.teamColors[1])];
    this.colours = ctx.teamColors.join();
    this.quality = tierKey(ctx.settings.render.quality);
    this.overlay.add(this.kills.group, this.devices.group);
    this.group.add(this.ropes.mesh);
    this.equipment = new EquipmentPrefetch(ctx, {
      optics: this.optics,
      rim: () => this.team[0].rim,
      character: (hero) => this.loaded.get(hero),
      charactersSettled: () => this.heroesSettled,
    });
    // unit 94: a warm-up the loading screen waits for (engine/warmups.ts)
    this.devices.warm = (template) => {
      const clipped = warmFlags.scene ? 'load' : 'later';
      const p = ctx.compilePrograms?.(template, ctx.activeCamera ?? ctx.camera, { clipped });
      if (p) void trackWarmup('gadgets', p).catch(() => undefined);
    };
    ctx.world.add(this.group, this.overlay);
    ctx.scene.add(this.viewmodel.root, this.viewmodel.light);
    // unit 59: fx asks for the third-person flash sprites through this provider (not a scan by name); while
    // it draws the game's flash mesh at their positions it hides them (the object stays visible, so its
    // position still counts)
    let flashHidden = false;
    const thirdPerson: THREE.Sprite[] = [];
    setFlashSpriteProvider({
      thirdPerson: () => {
        thirdPerson.length = 0;
        for (const v of this.views) {
          (v.flash.material as THREE.SpriteMaterial).visible = !flashHidden;
          thirdPerson.push(v.flash);
        }
        return thirdPerson;
      },
      setHidden: (h) => {
        flashHidden = h;
        for (const v of this.views) (v.flash.material as THREE.SpriteMaterial).visible = !h;
      },
    });
    this.offs.push(() => setFlashSpriteProvider(null));
    this.offs.push(registerWarmup('viewmodels', () => this.viewmodelsPending()));
    // unit 111: the loading screen waits for the views the round's models replace
    this.offs.push(registerWarmup('characterViews', () => (this.viewSlice.pending ? 1 : 0)));
    // unit 103's animation rate as a Target 60 fps CPU step (unit 102), after the minimap refresh
    this.offs.push(registerQualityStep(ANIM_RATE_STEP, { after: 'minimap' }));
    this.offs.push(
      ctx.on('round', (r) => this.setRound(r)),
      ctx.on('seek', () => {
        this.seeked = true;
        this.aim?.invalidate();
      }),
      // everything runs after the camera controller so visibility, tags and device hiding use this
      // frame's view and camera (systems update before the controller)
      ctx.on('frame', () => {
        try {
          profileMark('chars');
          this.update();
          profileMark('chars:vm');
          this.frame();
        } catch (e) {
          console.error('[characters] frame', e);
        } finally {
          profileMark('frame-event');
        }
      }),
      registerTestHook('characters', () => this.stats()),
      // unit 92: the round's operator load as the loading screen sees it
      registerTestHook('characters.load', () => characterLoadSignal()),
      // unit 55: attachment stats + the viewmodel's sight line; `optics.enabled` switches real attachments (A/B)
      registerTestHook('optics', () => ({
        ...this.optics.stats(),
        viewmodel: { visible: this.viewmodel.visible, info: this.viewmodel.weapon.info },
      })),
      registerTestHook('optics.enabled', (on?: boolean) => {
        if (typeof on === 'boolean') this.optics.enabled = on;
        return this.optics.enabled;
      }),
      // unit 85: equipped weapon skins on / off (A/B); a change rebuilds the round's replay weapons
      registerTestHook('optics.skins', (on?: boolean) => {
        if (typeof on === 'boolean') this.optics.setSkins(on);
        return this.optics.skinsEnabled;
      }),
      registerTestHook('characters.mockMelee', () => this.injectMockMelee()),
      // unit 45: re-read the animation library from the cache now (e2e before / after a library appears)
      registerTestHook('characters.animReload', () => animLibrary.load()),
      // unit 49: clip locomotion on / off (A/B shots) and its cost counters
      registerTestHook('characters.animLoco', animLocoHook),
      // unit 136: the pose audit (pose paths, foot and aim errors) of the animation triage
      registerTestHook('characters.poseAudit', poseAuditHook as () => unknown),
      // unit 54: first-person clips on / off (A/B shots) and their cost / layer counters
      registerTestHook('characters.animFp', animFpHook),
      // unit 56: ADS polish switches (A/B shots) and the first-person sight diagnostics of this frame
      registerTestHook('characters.adsPolish', adsPolishHook),
      registerTestHook('characters.vmSight', () => this.vmSight()),
      // unit 58: held items and the viewmodel's own near plane on / off (A/B shots), last item frame
      registerTestHook('characters.fpGadgets', (flags?: { items?: boolean; ownNear?: boolean }) => {
        if (typeof flags?.items === 'boolean') fpItemFlags.items = flags.items;
        if (typeof flags?.ownNear === 'boolean') vmPass.ownNear = flags.ownNear;
        return {
          items: fpItemFlags.items,
          ownNear: vmPass.ownNear,
          swaps: this.viewmodel.swaps,
          frames: this.itemFrames,
          ms: Math.round(this.itemMs * 100) / 100,
          last: this.itemLast,
        };
      }),
      // unit 61: 3P held items on / off (A/B shots), their counters, last frame per player, pitch samples
      registerTestHook('characters.tpItems', (flags?: { items?: boolean; reset?: boolean }) => {
        if (typeof flags?.items === 'boolean') tpItemFlags.items = flags.items;
        if (flags?.reset) {
          Object.assign(tpStats, { frames: 0, ms: 0, drawn: 0, roles: {} });
          this.tpLast = {};
          this.tpPitches.gun.length = 0;
          this.tpPitches.item.length = 0;
        }
        return {
          items: tpItemFlags.items,
          ...tpStats,
          ms: Math.round(tpStats.ms * 100) / 100,
          last: this.tpLast,
          pitch: { gun: [...this.tpPitches.gun], item: [...this.tpPitches.item] },
        };
      }),
      // unit 71: knife / phone model on / off (A/B), counters, the held-model sizes
      registerTestHook(
        'characters.heldModels',
        (f?: { knife?: boolean; phone?: boolean; reset?: boolean }) => {
          if (typeof f?.knife === 'boolean') heldFlags.knife = f.knife;
          if (typeof f?.phone === 'boolean') heldFlags.phone = f.phone;
          if (f?.reset) resetHeldStats();
          return {
            ...heldFlags,
            ...heldStats,
            ms: Math.round(heldStats.ms * 1000) / 1000,
            sizes: Object.fromEntries(heldSizes),
          };
        },
      ),
      // unit 83: carried shields on / off and the fold on / off (A/B), counters, last frame per player
      registerTestHook(
        'characters.shields',
        (f?: {
          on?: boolean;
          fold?: boolean;
          /** Force the fold state (null: the replay's). */
          force?: 'carried' | 'extended' | null;
          /** Unit 83b: force a pawn-rooted shield's state (null: the replay's). */
          pawn?: PawnShieldState | null;
          reset?: boolean;
          clear?: boolean;
          /** Per held-model mount overrides (null: back to the shipped mount). */
          mount?: Record<string, [number, number, number, number] | null>;
        }) => {
          if (typeof f?.on === 'boolean') shieldFlags.on = f.on;
          for (const [uid, q] of Object.entries(f?.mount ?? {})) shieldMountOverride[uid] = q ?? undefined;
          if (typeof f?.fold === 'boolean') shieldFlags.fold = f.fold;
          if (f && 'force' in f) shieldFlags.force = f.force ?? undefined;
          if (f && 'pawn' in f) shieldFlags.pawn = f.pawn ?? undefined;
          if (f?.reset) resetShieldStats();
          if (f?.clear) clearShieldCache();
          return {
            ...shieldFlags,
            ...shieldStats,
            ms: Math.round(shieldStats.ms * 1000) / 1000,
            bakeMs: Math.round(shieldStats.bakeMs * 10) / 10,
            cached: shieldCacheSize(),
            carriers: this.shieldCarriers(),
          };
        },
      ),
      // unit 64: the game's 3P aim / lean / ADS clips on / off (A/B shots), counters, weapon pitch samples
      registerTestHook('characters.tpAim', (on?: boolean) => {
        const r = tpAimHook(on);
        return { ...r, ms: Math.round(r.ms * 100) / 100 };
      }),
      // unit 68: holster / draw, damped mirror, shield sweep and mirrored reload on / off (A/B shots)
      registerTestHook('characters.tpWeapons', (f?: Partial<typeof tpWeaponFlags>) => tpWeaponsHook(f)),
      // unit 51: death / DBNO / revive clips on / off (A/B shots) and the death clips chosen
      registerTestHook('characters.animActions', (on?: boolean) => ({
        ...animActionsHook(on),
        version: animLibrary.lib?.version ?? 0,
        deaths: animLibrary.lib?.deaths?.length ?? 0,
      })),
    );
    this.loadFonts();
    this.setRound(ctx.round);
  }

  private loadFonts() {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    if (!fonts?.load) return;
    Promise.all([fonts.load('700 50px "Barlow Condensed"'), fonts.load('600 30px "Barlow Condensed"')])
      .then(() => {
        for (const t of this.tags) t.refresh();
      })
      .catch(() => undefined);
  }

  // ── round / assets ──

  private setRound(round: RoundData | null) {
    const gen = ++this.gen;
    const build = assetBuildKey();
    if (build !== this.loadedBuild) {
      // unit 99: the engine outlives the open, so the other build's operators are released, not just dropped
      for (const c of this.loaded.values()) releaseCharacter(c);
      this.loaded.clear();
      this.viewmodel.forget(); // unit 115: the kept arms rigs were built from them
      this.unavailable.clear();
      this.failed.clear();
      this.retry.forget();
      this.animMissing = undefined;
      this.loadedBuild = build;
    }
    this.timeline = round ? buildTimeline(round) : null;
    this.roundMelee = !!round?.events.some((e) => e.kind === 'melee');
    this.weapons = round ? weaponIndex(round) : new Map();
    this.primaryOwners = new Set(
      (round?.weapons ?? []).flatMap((w) =>
        w.slot === 2 && w.ownerPlayerIndex !== undefined ? [w.ownerPlayerIndex] : [],
      ),
    );
    this.optics.setRound(round);
    this.viewmodel.forgetWeapons(); // unit 115: the replay weapons are composed per round
    this.equipment.setRound(round);
    this.vmWarm.reset();
    this.drive = (round?.players ?? []).map(() => newDriveState());
    this.fp = null;
    this.seeked = true;
    this.lastTime = Number.NaN;
    this.devices.clear();
    if (this.aim) {
      this.overlay.remove(this.aim.group);
      this.aim.dispose();
    }
    this.aim = round ? new AimIndicators(round.players.length) : null;
    if (this.aim) this.overlay.add(this.aim.group);
    for (const t of this.tags) {
      this.overlay.remove(t.sprite);
      t.dispose();
    }
    this.tags = (round?.players ?? []).map(() => {
      const t = new NameTag();
      this.overlay.add(t.sprite);
      return t;
    });
    const tv = performance.now();
    this.rebuildViews();
    roundPart('characters:views', performance.now() - tv);
    // unit 145: the views above no longer show what a retry replaced
    for (const c of this.retired) releaseCharacter(c);
    this.retired = [];
    const heroes = round
      ? [...new Set(round.players.map((p) => p.operator.heroName).filter((h): h is string => !!h))]
      : [];
    // memory unit: free the GLBs of operators neither this round nor the previous one uses
    for (const h of evictStaleCharacters(this.loaded, heroes)) {
      this.failed.delete(h);
      this.retry.forget(h);
      this.viewmodel.forgetHero(h); // unit 115: a kept arms rig of a released operator
    }
    if (!round) {
      this.heroesSettled = true;
      setCharacterLoad(null);
      markReady('characters');
      return;
    }
    // only heroes not loaded (or known missing) yet; the views above already use the cached ones. Unit 145: and
    // the ones whose load failed (wholly or in part) once their retry is due; a partly loaded one stays meanwhile
    const now = performance.now();
    const retried = heroes.filter((h) => this.retry.due(h, now));
    for (const h of retried) this.unavailable.delete(h);
    const missing = heroes.filter(
      (h) => (!this.loaded.has(h) && !this.unavailable.has(h)) || retried.includes(h),
    );
    if (retried.length)
      console.info(`[characters] retrying ${retried.length} operator(s) whose models failed`);
    this.heroesSettled = !missing.length;
    // unit 92: ready once every operator's models and the animation library are in, or failed with a
    // reason the loading screen shows (./roundLoad.ts); never a silent stand-in after a timeout
    markReady('characters', false);
    const load = loadRound({
      round,
      missing,
      carried: heroes.filter((h) => !missing.includes(h)).flatMap((h) => this.failed.get(h) ?? []),
      animKnownUnavailable: this.animMissing,
      buildKey: build,
      store: animLibrary,
      current: () => gen === this.gen,
      onModels: (map, failed) => {
        // a round of another build replaced the caches meanwhile: these belong to none of them
        if (this.loadedBuild !== build) {
          for (const c of map.values()) releaseCharacter(c);
          return;
        }
        const at = performance.now();
        // unit 145: a load the round left (a switch, Back: its extraction may have been cancelled) is no failure;
        // the next round loads what it did not
        const current = gen === this.gen;
        for (const h of missing)
          if (!map.has(h) && current) {
            // a retried operator that loaded in part before keeps that
            if (!this.loaded.has(h)) this.unavailable.add(h);
            this.retry.failed(h, at);
          }
        for (const [h, c] of map) {
          const old = this.loaded.get(h);
          if (old && old !== c) {
            this.retired.push(old);
            this.viewmodel.forgetHero(h); // unit 115: its kept arms rig was built from the old one
          }
          this.loaded.set(h, c);
        }
        for (const [h, f] of failed) {
          if (f.length) this.failed.set(h, f);
          else this.failed.delete(h);
          // (an operator that did not load at all counted its failure above)
          if (!map.has(h) || !current) continue;
          if (f.length) this.retry.failed(h, at);
          else this.retry.succeeded(h);
        }
        if (gen === this.gen) {
          this.heroesSettled = true;
          if (map.size) this.rebuildViewsSliced();
        }
      },
    });
    this.locoPoll.waitFor(round, load.anim);
    void load.anim.then((ok) => {
      if (this.loadedBuild !== build) return;
      if (ok) this.animMissing = undefined;
      else this.animMissing = load.tracker.animUnavailable ?? this.animMissing;
    });
    void load.done.then(() => {
      if (gen !== this.gen) return;
      // unit 93: the equipment prefetch derives held items once the operators settled (or were capped)
      this.heroesSettled = true;
      markReady('characters');
    });
  }

  /**
   * Build the round's views. `keep` (unit 111: the round's models arrived, same round and quality): a player
   * whose view already shows the model and tier it would get keeps it, so only the players whose operator just
   * loaded are built again (it used to rebuild all of them, a second time in the round change).
   */
  private rebuildViews(keep = false) {
    // every view is built here: a slice still pending has nothing left to do
    this.viewSlice.gen++;
    this.viewSlice.pending = false;
    const old = this.views;
    const quality = this.ctx.settings.render.quality;
    const reuse =
      keep &&
      roundViewFlags.keep &&
      tierKey(quality) === this.quality &&
      charCpuFlags.skinShare === this.skinShare;
    this.views = [];
    this.quality = tierKey(quality);
    this.skinShare = charCpuFlags.skinShare;
    const round = this.ctx.round;
    const kept = new Set<CharacterView>();
    const next: CharacterView[] = [];
    try {
      for (const [i, p] of (round?.players ?? []).entries())
        next.push(this.buildView(p, quality, old[i], reuse, kept));
    } finally {
      // the old views no rebuild kept go, also when a build threw (the ones built so far stay listed)
      for (const v of old) {
        if (kept.has(v)) continue;
        this.group.remove(v.root);
        v.dispose();
      }
      this.views = next;
    }
  }

  /**
   * Unit 111: the round's models arrived: the players whose view changes get theirs a few per frame (at least one,
   * then up to VIEW_SLICE_MS), each in its own task after a frame, instead of every view in the models' task.
   * A new round, a quality change or a full rebuild ends it. `roundViewSlice` off (or `roundViewKeep` off): one
   * `rebuildViews(true)` as before.
   */
  private rebuildViewsSliced(): void {
    const sliced = () => roundViewFlags.slice && roundViewFlags.keep;
    if (!sliced()) {
      const tv = performance.now();
      this.rebuildViews(true);
      roundWork('characters:views(models)', performance.now() - tv);
      return;
    }
    const slice = this.viewSlice;
    const gen = ++slice.gen;
    slice.pending = true;
    runSliced(
      (deadline) => {
        const t0 = performance.now();
        try {
          // switched off meanwhile (A/B): the rest in one rebuild (it ends this run)
          if (!sliced()) {
            this.rebuildViews(true);
            return true;
          }
          return this.rebuildSomeViews(deadline);
        } finally {
          roundWork('characters:views(models)', performance.now() - t0);
        }
      },
      {
        budgetMs: VIEW_SLICE_MS,
        schedule: (next) => afterNextFrame(next),
        current: () => gen === slice.gen,
        failed: (e) => {
          console.error('[characters] view rebuild', e);
          // the rest in one rebuild (it ends this run); a second failure leaves the views it built
          try {
            this.rebuildViews(true);
          } catch (e2) {
            console.error('[characters] view rebuild', e2);
          }
          slice.pending = false;
        },
        done: () => {
          slice.pending = false;
        },
      },
    );
  }

  /** Replace the views that are not the ones the players should have, until `deadline`. True: all current. */
  private rebuildSomeViews(deadline: number): boolean {
    const round = this.ctx.round;
    if (!round) return true;
    const quality = this.ctx.settings.render.quality;
    if (tierKey(quality) !== this.quality) {
      this.rebuildViews();
      return true;
    }
    const players = round.players;
    return replaceStale(
      players.length,
      (i) => {
        const prev = this.views[i];
        return !prev || !sameView(prev, this.viewIdentity(players[i], quality));
      },
      (i) => {
        const prev = this.views[i];
        this.views[i] = this.createView(this.viewIdentity(players[i], quality));
        if (prev) {
          this.group.remove(prev.root);
          prev.dispose();
        }
      },
      deadline,
    );
  }

  /** What player `p`'s view shows at `quality`: its model (if loaded), tier and team materials. */
  private viewIdentity(
    p: RoundData['players'][number],
    quality: Settings['render']['quality'],
  ): ViewIdentity<LoadedCharacter | undefined, TeamMaterials> {
    const character = p.operator.heroName ? this.loaded.get(p.operator.heroName) : undefined;
    return {
      index: p.index,
      character,
      tier: selectTier(quality, { bodyGlb: !!character?.body }),
      mats: this.team[p.teamIndex] ?? this.team[0],
    };
  }

  /** The view of player `p`: `prev` when `reuse` and it already is that view (`kept`), else a new one. */
  private buildView(
    p: RoundData['players'][number],
    quality: Settings['render']['quality'],
    prev: CharacterView | undefined,
    reuse: boolean,
    kept: Set<CharacterView>,
  ): CharacterView {
    const want = this.viewIdentity(p, quality);
    if (reuse && prev && sameView(prev, want)) {
      kept.add(prev);
      return prev;
    }
    return this.createView(want);
  }

  /**
   * Unit 111 (`proxyWarm`): compile the proxy rig's programs, the main view's and the sun shadow's depth pass
   * (the engine's `compilePrograms` compiles both, engine/shadowWarm.ts), once per map and quality, through a
   * proxy view per team that is dropped once compiled. A round change shows a proxy for every player whose
   * operator is not loaded yet, and the full shadow refresh of that frame draws every caster: a proxy depth
   * program no frame had built yet was built and linked inside the shadow pass (1.4–2.1 s on real Chalet). The
   * shadow warm-up keeps its depth stand-ins, so the program stays for the shadow pass to find. Under the
   * loading screen it is a warm-up it waits for (`proxy`).
   */
  private warmProxyPrograms(): void {
    const ctx = this.ctx;
    const map = ctx.map;
    const quality = ctx.settings.render.quality;
    if (!roundViewFlags.proxyWarm || !map || !ctx.compilePrograms) return;
    const done = this.proxyWarmed;
    if (done && done.map === map && done.quality === tierKey(quality)) return;
    this.proxyWarmed = { map, quality: tierKey(quality) };
    const tier = selectTier(quality, { bodyGlb: false });
    if (tier < 2) return; // capsules: no proxy rig
    this.proxyWarms++;
    const views = this.team.map(
      (mats) => new CharacterView({ index: -1, tier, mats, skeleton: this.defaultSkeleton }),
    );
    const drop = () => {
      for (const v of views) v.dispose();
    };
    try {
      const root = new THREE.Group();
      for (const v of views) root.add(v.root);
      root.updateMatrixWorld(true);
      const p = ctx.compilePrograms(root, ctx.activeCamera ?? ctx.camera, { clipped: 'never' });
      if (!p) {
        drop();
        return;
      }
      const linked = p.then(drop, drop);
      if (warmupState.loading) void trackWarmup('proxy', linked).catch(() => undefined);
    } catch (e) {
      console.warn('[characters] proxy warm-up', e);
      drop();
    }
  }

  /** A new view as `want` describes it (a capsule when its rig fails), hidden, in the group. */
  private createView(want: ViewIdentity<LoadedCharacter | undefined, TeamMaterials>): CharacterView {
    const { index, character, tier, mats } = want;
    let view: CharacterView;
    try {
      view = new CharacterView({
        index,
        tier,
        mats,
        character,
        skeleton: character?.skeleton ?? this.defaultSkeleton,
      });
    } catch (e) {
      console.warn(`[characters] rig for player ${index} failed, using a capsule`, e);
      view = new CharacterView({ index, tier: 0, mats, skeleton: this.defaultSkeleton });
    }
    view.root.visible = false;
    this.group.add(view.root);
    return view;
  }

  /** Unit 46: queue what every player's viewmodel can show (./vmWarm.ts; known groups are skipped). */
  private queueViewmodels(round: RoundData): void {
    for (const p of round.players) {
      const hero = p.operator.heroName;
      this.vmWarm.add(hero ? this.loaded.get(hero) : undefined, this.optics.playerWeapons(p.index));
    }
  }

  /**
   * Unit 94: viewmodel warm-up items the loading screen waits for (engine/warmups.ts): 1 while the replay
   * weapons load, then the groups queued or compiling. While loading, queues what is new first (the per-frame
   * check runs every 30 frames only); otherwise it only reads.
   */
  private viewmodelsPending(): number {
    const round = this.ctx.round;
    if (!vmWarmFlags.on || !round) return 0;
    if (!this.optics.ready) return 1;
    if (warmupState.loading) this.queueViewmodels(round);
    return this.vmWarm.pending;
  }

  /** Test hook: local mock melee events merged into the timeline of a mock round (never a real one). */
  private injectMockMelee() {
    const round = this.ctx.round;
    if (!round || !isMockRound(round)) return [];
    const events = mockMeleeEvents(round);
    this.timeline = buildTimeline({ ...round, events: [...round.events, ...events] });
    this.seeked = true;
    return events;
  }

  // ── per frame ──

  update() {
    const ctx = this.ctx;
    this.equipment.step();
    const snap = ctx.snapshot;
    const round = ctx.round;
    const tl = this.timeline;
    // unit 120: the colours' string is built only when an entry changed, not every frame
    const tc = ctx.teamColors;
    const seen = this.colourSeen;
    if (tc.length !== seen.length || tc[0] !== seen[0] || tc[1] !== seen[1]) {
      this.colourSeen = [...tc];
      if (tc.join() !== this.colours) {
        this.colours = tc.join();
        setTeamColor(this.team[0], tc[0]);
        setTeamColor(this.team[1], tc[1]);
      }
    }
    // unit 120 (`charSkinShare`, ./poseSkip.ts): the rigs pick their skin sharing when built
    // unit 136 (`charTiers`, ./pose.ts): the tier switch rebuilds them like a preset change
    if (tierKey(ctx.settings.render.quality) !== this.quality || charCpuFlags.skinShare !== this.skinShare)
      this.rebuildViews();
    this.warmProxyPrograms();
    if (!snap || !round || !tl) {
      this.hideAll();
      return;
    }
    const t = ctx.time;
    const dt = t - this.lastTime;
    const snapState = this.seeked || !Number.isFinite(dt) || dt < 0 || dt > 0.5;
    this.seeked = false;
    this.lastTime = t;
    const outlines = ctx.settings.render.outlines;
    const aimOn = ctx.settings.hud.elements.aimIndicators;
    const tagsOn = ctx.settings.hud.elements.nameTags;
    const overhead = ctx.cameraMode === 'overhead';
    for (const tm of this.team) setOutlines(tm, outlines, ctx.size.height);
    const camera = ctx.activeCamera;
    const camPos = camera.getWorldPosition(this.camPos);
    this.lodPicker.begin(camera, ctx.world, ctx.size.height * (ctx.size.dpr || 1));
    // unit 103: whose pose can wait (./poseSkip.ts): the main view widened by the name tag, every other view
    // that draws characters this frame (the static shadow map's refresh, the minimap's live 3D pass)
    if (charCpuFlags.poseCull)
      this.poseCuller.begin(
        camera,
        ctx.world,
        ctx.size.width,
        ctx.size.height,
        tagsOn ? TAG_MARGIN_PX : EDGE_MARGIN_PX,
      );
    const skip = this.skipFrame;
    skip.flags.poseCull = charCpuFlags.poseCull;
    skip.flags.animRate = animRateOn();
    skip.on = skip.flags.poseCull || skip.flags.animRate;
    // the minimap draws the whole scene without a map (no tiles) or with its live 3D pass
    skip.otherViews =
      ctx.renderer.shadowMap.needsUpdate || !ctx.map || !(minimapTuning.icons && minimapTuning.tiles);
    if (skip.on && animLibrary.lib !== this.dyingLib) {
      this.dyingLib = animLibrary.lib;
      skip.dyingFor = Math.max(DYING_S, deathClip(animLibrary)?.duration ?? 0);
    }
    skip.frame = this.poseFrame++;
    skip.drive.dt = dt;
    skip.drive.snap = snapState;
    charCpuStats.posed = 0;
    charCpuStats.culled = 0;
    charCpuStats.rated = 0;
    const aims = this.aims;
    aims.length = 0;
    this.fp = null;
    this.flashes = 0;
    this.melees = 0;
    this.animClips = 0;
    this.animLoco = 0;
    this.animDeath = 0;
    this.animDown = 0;
    this.flinches = 0;
    this.tagCount = 0;
    rappelStats.posed = 0;
    rappelStats.clips = 0;
    rappelStats.standIn = 0;
    this.ropes.begin();
    // fetched only for a round with melee events (a missing library is a logged 404); the mock melees
    // of `characters.mockMelee` don't count (`characters.animReload` loads explicitly)
    if (this.roundMelee) animLibrary.poll();
    // unit 49: clip locomotion on a real round, a bounded number of fetches once its characters are loaded
    this.locoPoll.poll(animLibrary, round, this.loaded.size > 0);
    // unit 46: the viewmodels of every player, compiled ahead (a check every 30 frames, one group at a time)
    if (vmWarmFlags.on && this.optics.ready && this.vmWarmTick++ % 30 === 0) this.queueViewmodels(round);
    if (vmWarmFlags.on) this.vmWarm.step(ctx);

    for (const p of snap.players) {
      const view = this.views[p.index];
      const st = this.drive[p.index];
      const tag = this.tags[p.index];
      if (!view || !st) continue;
      const selfHidden = isSelfHidden(p.index, ctx.followed, ctx.cameraMode, ctx.view);
      const visible = isBodyVisible(p, selfHidden);
      view.root.visible = visible;
      if (visible) view.cull.sync();
      const followed = p.index === ctx.followed;
      const shots = tl.players[p.index]?.shots;
      if (visible && view.tier === 0 && !followed) {
        // capsules only need the snapshot pose; the smoothed rig state re-snaps if the tier changes
        st.init = false;
        const yaw = bodyYawOf(p.bodyQ);
        // unit 127: on a rope the capsule hangs by its Hips where the body hangs
        const rp = p.alive ? rappelAt(round.tracks[p.index], t, p.bodyQ) : null;
        view.applyCapsule(
          stanceIndex(p.stance),
          p.alive,
          p.deadFor,
          rp ? this.hungPos(p.pos, rp) : p.pos,
          yaw,
        );
        if (rp) this.rope(rp, p.pos, t);
        view.flash.visible = false;
        if (poseAudit.on) recordPose({ operator: p.operator.name ?? '?', source: 'capsule' });
      } else if (!visible && !(followed && p.present)) {
        // not driven while hidden: snap the smoothed stance / lean / gait when the player reappears
        st.init = false;
        tag?.place(TAG_HIDDEN, camera, ctx.size.height, 0);
        continue;
      } else if (visible && !followed && view.tier !== 0 && skip.on && this.skipPose(view, p, st, t, skip)) {
        // unit 103: not posed this frame (off the view, or between its animation-rate frames); the state
        // carried between frames advanced, the root moved, the bones keep their last pose
      } else {
        charCpuStats.posed++;
        view.shownAt = skip.frame;
        const opts = this.driveOpts;
        opts.dt = dt;
        opts.snap = snapState;
        opts.weapons = this.weapons;
        const d = drivePlayer(round, tl, p, t, st, opts);
        if (followed) this.fp = { p, d };
        if (!visible) {
          tag?.place(TAG_HIDDEN, camera, ctx.size.height, 0);
          continue;
        }
        // unit 127: the rope state (null off the rope, or with the `rappel` switch off)
        const rp = p.alive ? rappelAt(round.tracks[p.index], t, p.bodyQ) : null;
        if (rp) this.rope(rp, d.pos, t);
        if (view.tier === 0) {
          view.applyCapsule(
            stanceIndex(p.stance),
            p.alive,
            p.deadFor,
            rp ? this.hungPos(d.pos, rp) : d.pos,
            d.yaw,
          );
          view.flash.visible = false;
          if (poseAudit.on) recordPose({ operator: p.operator.name ?? '?', source: 'capsule' });
        } else {
          // unit 127: the hanging pose from the rappel clips (tier 2; null: an upright stand-in hangs instead)
          const hang =
            rp && view.tier === 2 && !p.dbno
              ? rappelPose(view.skeleton, animLibrary, {
                  r: rp,
                  pos: d.pos,
                  vel: ropeVelocity(round.tracks[p.index], t, this.ropeVel),
                  time: t,
                  weapon: d.weapon.kind !== 'none',
                  aim: p.viewing ? undefined : qrot(p.viewQ, [0, 1, 0]),
                })
              : null;
          const onRope = hang !== null && rp !== null && rp.w > 0.5;
          if (rp) {
            rappelStats.posed++;
            if (hang) rappelStats.clips++;
            else rappelStats.standIn++;
          }
          // unit 61: a held gadget / drone phone plays its 3P clips with its model on the 3P socket
          const held3p = view.tier === 2 && p.alive && !p.dbno && !onRope ? this.heldItem3p(p, t) : undefined;
          if (held3p)
            view.setWeapon(held3p.model ? 'rifle' : 'none', undefined, held3p.model?.itemUid, held3p.model);
          // unit 83b: Clash's CCE in the hands: her secondary is put away
          else if (this.shieldOf(p, t)?.pawn === 'equipped') view.setWeapon('none');
          else
            view.setWeapon(
              d.weapon.kind,
              d.weapon.slot,
              d.weapon.itemUid,
              this.optics.weapon(p.index, d.weapon.slot, d.weapon.kind),
            );
          // a game melee clip replaces the procedural swing (the rig solves the plain hold under it)
          const play = view.tier === 2 && !onRope ? this.meleePlay(view.skeleton, p, d, t) : null;
          const input = play ? this.withoutMelee(d.input) : d.input;
          // unit 64: the gun's 3P aim clips replace the procedural aim, lean and hold (alive, upright or
          // prone, not swinging, not down or reviving)
          const down =
            view.tier === 2 ? downStateAt(round, tl, p.index, t, reviveTail(animLibrary.lib)) : null;
          const aim3p =
            view.tier === 2 && p.alive && !p.dbno && !held3p && !play && !down
              ? this.weapon3p(p, d)
              : undefined;
          if (view.tier === 2 && ((d.input.weapon.melee ?? -1) >= 0 || play)) this.melees++;
          if (view.tier === 2 && d.input.flinch) this.flinches++;
          // unit 49: the game's locomotion / death clips on tier 2, else the procedural rig; unit 51: the
          // death machine's clip for the kill, DBNO entry / idle / crawl and revive clips
          const info = this.locoInfo;
          info.clips = 0;
          info.phase = 'feet';
          info.action = undefined;
          info.sprint = undefined;
          let clipPose =
            view.tier === 2 && !(hang && rp && rp.w >= 1)
              ? animatePose(
                  view.skeleton,
                  aim3p ? this.withClipAim(input) : input,
                  {
                    store: animLibrary,
                    time: t,
                    phase: footPhase(footMarks(round, p.index), t),
                    st,
                    death: p.alive ? null : deathInfo(round, tl, p.index),
                    down,
                  },
                  info,
                )
              : null;
          if (clipPose) this.animLoco++;
          if (clipPose && info.action === 'death') this.animDeath++;
          if (clipPose && info.action === 'down') this.animDown++;
          if (hang && rp) {
            // the upright pose turns into the hanging one over the attach / detach tilt
            if (!clipPose) this.animLoco++;
            clipPose = rp.w >= 1 ? hang : blendPose(clipPose ?? solveRig(view.skeleton, input), hang, rp.w);
            info.action = 'rappel';
          }
          let pose = clipPose ?? solveRig(view.skeleton, view.tier === 1 ? staticInput(input) : input);
          let aimRes: TpAimResult | null = null;
          if (clipPose && aim3p && !info.action) {
            const a0 = performance.now();
            const sprint = info.sprint ?? 0;
            // unit 68: the holster / draw clips replace the switch lowering (upright only)
            const pt = tl.players[p.index];
            const sw =
              tpWeaponFlags.switch && input.prone < 0.5 && pt
                ? this.switch3p(pt, aim3p, t, input.weapon.ads)
                : null;
            const lower = sw ? (p.viewing ? 1 : 0) : clamp(input.weapon.lower, 0, 1);
            const a = this.tpAimIn;
            a.pitch = input.aimPitch;
            a.aimYaw = input.aimYaw;
            a.lean = leanAt(round, p.index, t);
            a.prone = input.prone;
            a.ads = input.weapon.ads;
            a.aim = (1 - sprint) * (1 - lower);
            a.mirror = tpWeaponFlags.mirrorDamp ? mirrorAt(round, p.index, t) : undefined;
            a.shield = aim3p.shield;
            a.switch = sw ?? undefined;
            const res = tpAimLayer(view.skeleton, clipPose, aim3p.clips, aim3p.mirror, a, input);
            tpAimStats.ms += performance.now() - a0;
            if (res) {
              aimRes = res;
              pose = res.pose;
              tpAimRecord(tpAimCategory(input, sprint), input.aimPitch, pose.weapon, res, {
                player: p.index,
                t,
                a,
                pos: d.pos,
                yaw: d.yaw,
                weapon: this.weaponName(d, p),
              });
            }
          }
          if (play) {
            pose = meleeLayer(view.skeleton, pose, play, input.aimYaw);
            this.animClips++;
          }
          // unit 54: the weapon's reload clip on the arms
          if (view.tier === 2 && p.alive && !p.dbno && !play && !onRope) {
            const r = this.reload3p(p, d, t);
            if (r) {
              const before = pose;
              const r0 = performance.now();
              // unit 68: mirrored with the aim layer's left side
              const cs =
                aimRes && aimRes.mirrored > MIRROR_MIN && tpWeaponFlags.reloadMirror
                  ? clipSkeleton(view.skeleton)
                  : null;
              const mirror =
                cs && aimRes
                  ? { m: aimRes.mirrored, pair: mirrorPairs(view.skeleton, cs, aim3p?.mirror) }
                  : undefined;
              pose = reloadLayer(view.skeleton, pose, r.data, r.u, r.w, mirror);
              fpStats.reload3pMs += performance.now() - r0;
              if (pose !== before) fpStats.reload3p++;
            }
          }
          if (held3p && !play) pose = this.tpItemPose(view.skeleton, pose, p.index, held3p, input, t, d);
          else if (view.tier === 2 && p.alive && pose.weapon)
            this.tpPitch('gun', input.aimPitch, pose.weapon.q);
          // unit 71: the knife in the left hand while the melee clip plays
          this.knife3p(view, p, play, pose, t, d);
          // unit 83: a carrier's shield on the left hand (hidden while another item is in the hands)
          this.shield3p(view, p, pose, t, d, !!held3p);
          // unit 127: an upright stand-in (tier 1, or no rappel clips) hangs by its Hips
          view.applyPose(pose, rp && !hang ? this.hungPos(d.pos, rp) : d.pos, d.yaw);
          // the followed player (third person) draws LOD0; the rest by projected size
          view.setLod(followed ? 0 : this.lodPicker.level(d.pos));
          // unit 136: the triage's pose audit (e2e hook `characters.poseAudit`)
          if (poseAudit.on) {
            const act = info.action as LocoInfoAction['action'];
            const source =
              view.tier === 1
                ? 'static'
                : play
                  ? 'melee'
                  : held3p
                    ? 'held'
                    : act === 'death' || act === 'down' || act === 'rappel'
                      ? act
                      : !clipPose
                        ? 'procedural'
                        : aimRes
                          ? 'clipAim'
                          : 'clipProcAim';
            const aimW = aimRes
              ? this.tpAimIn.aim
              : (1 - clamp(input.weapon.lower, 0, 1)) * (1 - (info.sprint ?? 0));
            recordPose({
              operator: p.operator.name ?? '?',
              source,
              sk: view.skeleton,
              pose,
              input,
              aim: aimW,
              t,
              switching: !!aimRes?.sw,
              layered: !!aimRes && pose !== aimRes.pose,
              why:
                source !== 'clipProcAim'
                  ? undefined
                  : d.weapon.kind !== 'none'
                    ? `noAimClips:${d.weapon.kind}`
                    : `empty:${heldItemAt(round, p.index, t, tl.players[p.index]?.throws)?.kind ?? 'nothing'}`,
            });
          }
          const fl =
            !held3p && p.alive && pose.weapon && shots && !view.weapon.info.suppressed
              ? flashAt(shots, t)
              : null;
          if (fl && pose.weapon) {
            showFlash(
              view.flash,
              view.weapon.muzzle(pose.weapon),
              fl.intensity,
              fl.index + p.index * 101,
              0.42,
            );
            this.flashes++;
          } else view.flash.visible = false;
        }
      }
      view.setOutline(outlines && p.alive, outlines && p.alive && !overhead);

      // aim indicator
      if (aimOn && p.alive && !p.dbno && p.present) {
        const v = sampleView(ctx, p.index);
        if (v) {
          const ls = shots ? lastShot(shots, t) : null;
          const shot = ls && ls.age < FLASH_TIME * 2 ? 1 - ls.age / (FLASH_TIME * 2) : 0;
          let e = this.aimPool[p.index];
          if (!e) {
            e = { index: p.index, eye: v.eye, q: p.viewQ, color: this.team[p.teamIndex].color, shot };
            this.aimPool[p.index] = e;
          }
          e.index = p.index;
          e.eye = v.eye;
          e.q = p.viewQ;
          e.color = this.team[p.teamIndex].color;
          e.shot = shot;
          aims.push(e);
        }
      }

      // name tag
      if (tag) {
        if (tagsOn && p.alive && p.present) {
          // unit 120: one input object (the tag compares its fields and copies on a change)
          const tin = this.tagIn;
          tin.name = p.name;
          tin.operator = p.operator.name;
          tin.color = ctx.teamColors[p.teamIndex] ?? '#FFFFFF';
          tin.state = p.dbno ? 'dbno' : 'alive';
          tag.set(tin);
          const at = view.headTop();
          at[2] += 0.28;
          let opacity = 1;
          if (!overhead) {
            const w = this.ctx.world.localToWorld(this.tagPos.set(at[0], at[1], at[2]));
            const dist = w.distanceTo(camPos);
            opacity = 1 - THREE.MathUtils.smoothstep(dist, TAG_FADE_NEAR, TAG_FADE_FAR);
          }
          tag.place(at, camera, ctx.size.height, opacity);
          if (opacity > 0.01) this.tagCount++;
        } else tag.place(TAG_HIDDEN, camera, ctx.size.height, 0);
      }
    }

    rappelStats.ropes = this.ropes.end();
    if (this.aim) {
      if (aimOn && aims.length)
        this.aim.update(aims, t, (o, dir, m) => ctx.raycast(o, dir, m), camera, ctx.size);
      else this.aim.hide();
    }
    this.kills.update(this.killLines(round, tl, t), camera, ctx.size);
    const hideDevice =
      ctx.cameraMode === 'device' && ctx.view?.mode === 'device' ? ctx.view.viewing : undefined;
    this.devices.update(
      snap.devices,
      (owner) => {
        const team = owner !== undefined ? round.players[owner]?.teamIndex : undefined;
        return team !== undefined ? this.team[team].color : AMBER;
      },
      hideDevice,
    );
  }

  /** Unit 127: the root of an upright stand-in hanging by its Hips on the rope (a scratch vector). */
  private hungPos(pos: Readonly<Vec3>, rp: RappelAt): Vec3 {
    const o = standInOffset(rp, this.ropeOff);
    o[0] += pos[0];
    o[1] += pos[1];
    o[2] += pos[2];
    return o;
  }

  /** Unit 127: the player's rope from its hook down to the hanging Hips (none without a hook). */
  private rope(rp: RappelAt, pos: Readonly<Vec3>, t: number): void {
    if (rp.w < 0.3) return;
    const top = hookAt(rp.span, t, this.ropeTop);
    if (!top) return;
    const h = ropeHips(rp);
    this.ropes.add(top, [pos[0] + h[0], pos[1] + h[1], pos[2] + h[2]]);
  }

  /**
   * Unit 103 (./poseSkip.ts): skip this player's pose this frame when nothing shows it: off the main view
   * (widened by the name tag) or between its animation-rate frames, and nothing else reads the pose (see
   * `mustPose`). The state carried between frames advances as the full pose would advance it (`stepDrive`,
   * the locomotion phase), the root follows the replay, the bones keep their last pose. False: pose it.
   */
  private skipPose(view: CharacterView, p: PlayerSnapshot, st: DriveState, t: number, f: SkipFrame): boolean {
    const round = this.ctx.round;
    const tl = this.timeline;
    if (!round || !tl) return false;
    const shots = tl.players[p.index]?.shots;
    const down =
      view.tier === 2 && p.alive && downStateAt(round, tl, p.index, t, reviveTail(animLibrary.lib)) !== null;
    // unit 127: a player on a rope is always posed (the stand-in's root and the rope move with the pose)
    if (p.alive && rappelAt(round.tracks[p.index], t, p.bodyQ)) return false;
    const yaw = bodyYawOf(p.bodyQ);
    const kind = poseSkipOf(
      {
        followed: false,
        // a shown flash sprite: fx draws the flash mesh and its light at its muzzle
        flashing: !!shots && p.alive && flashAt(shots, t) !== null,
        otherViews: f.otherViews,
        down: down || (p.alive && p.dbno),
        alive: p.alive,
        deadFor: p.deadFor,
        dyingFor: f.dyingFor,
      },
      {
        outside: f.flags.poseCull && this.poseCuller.outside(p.pos, yaw),
        every: f.flags.animRate ? animRateEvery(this.lodPicker.height(p.pos)) : 1,
        frame: f.frame,
        index: p.index,
        fresh: view.pose !== null && view.shownAt === f.frame - 1,
        snap: f.drive.snap || !st.init,
      },
      f.flags,
    );
    if (!kind) return false;
    const step = stepDrive(round, p, t, st, f.drive);
    // the cycle phase of a living player's clip locomotion (`animatePose` → `locoPose`)
    if (view.tier === 2 && p.alive)
      advanceLocoPhase(
        view.skeleton,
        { crouch: st.crouch, prone: st.prone, speed: step.speed, moveDir: step.moveDir },
        { store: animLibrary, time: t, phase: footPhase(footMarks(round, p.index), t), st },
      );
    view.placeRoot(p.pos, step.bodyYaw);
    view.flash.visible = false;
    if (kind === 'rate') {
      view.shownAt = f.frame;
      view.setLod(this.lodPicker.level(p.pos));
      charCpuStats.rated++;
    } else charCpuStats.culled++;
    return true;
  }

  /** Unit 103: the rig input without the procedural melee swing (a game clip plays it), in a scratch object. */
  private withoutMelee(input: RigInput): RigInput {
    const w = Object.assign(this.meleeWeapon, input.weapon);
    w.melee = -1;
    const out = Object.assign(this.meleeInput, input);
    out.weapon = w;
    return out;
  }

  /** Unit 103: the rig input with `clipAim` (unit 64's aim clips replace the procedural aim), in a scratch object. */
  private withClipAim(input: RigInput): RigInput {
    const out = Object.assign(this.clipAimInput, input);
    out.clipAim = true;
    return out;
  }

  /**
   * Game melee clip for a player at t (unit 45): the latest swing's clip by posture and outcome, placed so
   * its impact lands on the event time. Null without the library, a clip-capable skeleton or a swing.
   */
  private meleePlay(
    sk: CharacterView['skeleton'],
    p: PlayerSnapshot,
    d: DriveResult,
    t: number,
  ): MeleePlay | null {
    const pt = this.timeline?.players[p.index];
    if (!pt?.melees.length || !animLibrary.ready || !p.alive) return null;
    if (d.input.dbno > 0.5 || d.input.deadFor !== undefined || !clipSkeleton(sk)) return null;
    const posture = meleePosture(d.input.prone);
    const ref = animLibrary.melee('knife', posture, 'hit');
    if (!ref) return null;
    // every melee clip seen is 1 s with the impact at 0.233 s; the reference clip finds the swing
    const at = meleeClipAt(pt.melees, t, ref.impact, ref.data.duration);
    if (!at) return null;
    const clip = animLibrary.melee('knife', posture, pt.meleeHit[at.index] === 0 ? 'miss' : 'hit') ?? ref;
    const u = t - (pt.melees[at.index] - clip.impact);
    return u >= 0 && u <= clip.data.duration ? { clip, t: u } : null;
  }

  /** Kill lines alive at t: killer eye → victim (head on headshots) at the kill time. */
  private killLines(round: RoundData, tl: RoundTimeline, t: number): KillLine[] {
    const out: KillLine[] = [];
    for (let i = tl.kills.length - 1; i >= 0; i--) {
      const k = tl.kills[i];
      const age = t - k.t;
      if (age < 0) continue;
      if (age > KILL_LINE_S) break;
      if (k.killer === undefined || k.killer === k.victim) continue;
      const from = eyeAt(round, k.killer, k.t);
      const to = eyeAt(round, k.victim, k.t);
      if (!from || !to) continue;
      if (!k.headshot) to[2] -= 0.35;
      const team = round.players[k.killer]?.teamIndex ?? 0;
      out.push({ from, to, color: this.team[team].color, age });
    }
    return out;
  }

  /** After the camera controller: first-person viewmodel. */
  private frame() {
    this.viewmodelFrame();
    if (!vmWarmFlags.on || !this.viewmodel.visible) return;
    // unit 46: its materials lit from their first draw, and their programs prepared before it: compiled ahead
    // by ./vmWarm.ts, they are linked already and draw in this frame (the program gate holds the rest)
    litNow(this.viewmodel.root);
    const sig = viewmodelSignature(this.viewmodel.root);
    if (sig !== this.vmSig) {
      this.vmSig = sig;
      const ctx = this.ctx;
      ctx
        .compilePrograms?.(this.viewmodel.root, ctx.activeCamera, { clipped: 'never' })
        .catch(() => undefined);
    }
  }

  private viewmodelFrame() {
    const ctx = this.ctx;
    const fp = this.fp;
    const v = ctx.view;
    // unit 54: the arms play the throw clip empty-handed (the replay switches to the gadget only at the
    // release, so the weapon is still "held" during the wind-up), and a held gadget shows them meanwhile
    const held = !!fp && fp.d.weapon.kind !== 'none';
    const throwing = !!fp && this.gadgetThrow(fp.p.index, ctx.time);
    // unit 58: a gadget, the drone or the drone phone in the hands (the replay's switches, throws, deploys)
    const fpMode = ctx.cameraMode === 'fpv' || ctx.cameraMode === 'device';
    const item = fp && fpMode && v?.mode === 'pawn' ? this.heldItem(fp.p, ctx.time) : undefined;
    // fpv, or device mode while the player is not on a device (the camera sits in the pawn eye)
    if (
      (ctx.cameraMode !== 'fpv' && ctx.cameraMode !== 'device') ||
      !fp ||
      !v ||
      v.mode !== 'pawn' ||
      v.playerIndex !== fp.p.index ||
      !fp.p.alive ||
      !fp.p.present ||
      (!held && !throwing && !item) ||
      !this.timeline
    ) {
      this.vmLast = {
        path: 'hidden',
        reason: !fp
          ? 'no player'
          : !fp.p.alive || !fp.p.present
            ? 'not alive / present'
            : !held && !throwing && !item
              ? `nothing held (${fp.d.weapon.entityId ?? 'none'})`
              : 'camera',
        weapon: fp?.d.weapon,
      };
      this.viewmodel.hide();
      return;
    }
    const p = fp.p;
    const hero = p.operator.heroName;
    this.viewmodel.configure(hero ? this.loaded.get(hero) : undefined, this.team[p.teamIndex].color);
    // unit 56: the game's viewmodel FOV (50° × the replay zoom); off = unit 26's fixed 62° framing
    this.viewmodel.zoom = adsPolish.vmFov ? (fp.p.zoom ?? 1) : Number.NaN;
    // unit 83: the shield is placed by the weapon clip path only (hidden on the item / procedural paths)
    this.viewmodel.setShield(undefined, null);
    if (item && hero && this.fpItemFrame(item)) {
      this.vmLast = { path: 'item', weapon: fp.d.weapon, layers: this.itemLast?.layers };
      return;
    }
    this.itemLast = null;
    if (held)
      this.viewmodel.setWeapon(
        fp.d.weapon.kind,
        fp.d.weapon.slot,
        fp.d.weapon.itemUid,
        this.optics.weapon(p.index, fp.d.weapon.slot, fp.d.weapon.kind),
      );
    const shotsFp = this.timeline.players[p.index]?.shots;
    // unit 54: the game's FP clips on the fparms GLB when the held weapon has its clip set
    if (this.fpClipFrame(hero, shotsFp, !held || throwing)) {
      this.vmLast = {
        path: 'clip',
        weapon: fp.d.weapon,
        // a fresh object per frame (`fpStats.layers = pose.layers`): kept, not copied (unit 103)
        layers: fpStats.layers,
        hipFrom: this.fpWeaponHipFrom,
        shift: this.fpShift,
      };
      return;
    }
    if (!held) {
      this.vmLast = { path: 'hidden', reason: 'gadget held', weapon: fp.d.weapon };
      this.viewmodel.hide();
      return;
    }
    this.vmLast = { path: 'procedural', reason: fpStats.reason, weapon: fp.d.weapon };
    const shots = this.timeline.players[p.index]?.shots;
    // unit 126: the weapon's own kick by class (no pitch over an aimed sight), bob and sway cut aimed
    const pose = solveViewmodel(
      this.viewmodel.skeleton,
      fp.d.input.weapon,
      fp.d.motion,
      this.viewmodel.sightHeight,
      fpRecoilFlags.on ? this.fpKick(fp.d, shots, ctx.time) : undefined,
    );
    const quiet = this.viewmodel.weapon.info.suppressed;
    this.viewmodel.setHeld(undefined, null);
    this.viewmodel.update(ctx.activeCamera, pose, shots && !quiet ? flashAt(shots, ctx.time) : null);
  }

  /** Unit 126: the procedural viewmodel's kick at t for the held weapon's class. */
  private fpKick(d: DriveResult, shots: Float64Array | undefined, t: number): FpKick {
    const wt = d.weapon.entityId ? this.weapons.get(d.weapon.entityId) : undefined;
    const cls = kickClassOf(wt ?? { slot: d.weapon.slot }, d.weapon.kind);
    return fpKickAt(shots, t, d.input.weapon.ads, cls, this.kickTmp);
  }

  /**
   * Unit 71: the knife on the 3P left hand's attach bone (SOCKET_ATT_LHand) while a melee clip plays (the
   * model is requested for every player with melee events, so it is there by the first swing once loaded).
   */
  private knife3p(
    view: CharacterView,
    p: PlayerSnapshot,
    play: MeleePlay | null,
    pose: RigPose,
    t: number,
    root: Pick<DriveResult, 'pos' | 'yaw'>,
  ) {
    if (view.tier !== 2) return;
    const melees = this.timeline?.players[p.index]?.melees;
    // the FP section (absent in mock mode) and a loaded character, else no fpanim.json request
    const hero = p.operator.heroName;
    const own = !!animLibrary.lib?.fp && !!hero && this.loaded.has(hero);
    const model = own && melees?.length ? knifeModel(hero) : undefined;
    if (!play) {
      view.setHeld(undefined, null);
      return;
    }
    const t0 = performance.now();
    const frame = model ? knifeFrame3p(view.skeleton, play, pose) : null;
    view.setHeld(frame ? model : undefined, frame);
    if (frame && model) {
      heldStats.knife3p++;
      recordKnife(String(p.index), t, play.t, frame, model.itemUid, undefined, root);
    } else heldStats.knifeMissing++;
    heldStats.ms += performance.now() - t0;
  }

  /** Unit 71: the knife on the FP left hand's attach bone (SOCKET_ATT_LHand) while the FP melee clip plays. */
  private knifeFp(rig: FpRig, pose: FpPose, p: PlayerSnapshot, melee: FpFrame['melee']) {
    const t0 = performance.now();
    const pt = this.timeline?.players[p.index];
    const model = pt?.melees.length ? knifeModel(p.operator.heroName) : undefined;
    const frame = melee ? knifeFrameFp(rig, pose) : null;
    this.viewmodel.setHeld(frame ? model : undefined, frame);
    if (frame && model) {
      heldStats.knifeFp++;
      recordKnife('fp', this.ctx.time, melee?.t ?? 0, frame, model.itemUid, pose.layers.melee);
    } else if (frame) heldStats.knifeMissing++;
    heldStats.ms += performance.now() - t0;
  }

  /**
   * Unit 83: the shield a player carries at t: its model at the fold pose, or undefined (not a carrier,
   * not loaded, dead or down). A carrier is a player whose loadout holds the hero's shield item, else one
   * with no primary weapon track (unit 68's judgement) whose hero has a shield item.
   */
  private shieldOf(
    p: PlayerSnapshot,
    t: number,
    count = false,
  ):
    | { model: ReturnType<typeof shieldModel>; pose: ShieldPose; pawn?: PawnShieldState; hold?: number }
    | undefined {
    const round = this.ctx.round;
    const hero = p.operator.heroName;
    if (!shieldFlags.on || !round || !hero || !p.alive || p.dbno || !this.loaded.has(hero)) return undefined;
    if (!animLibrary.lib?.fp) return undefined;
    const item = shieldItem(hero);
    if (!item) return undefined;
    const slot = shieldSlot(round, p.index, item.ui);
    if (slot === undefined && this.primaryOwners.has(p.index)) return undefined;
    const sh = item.shield;
    // unit 83b: a pawn-rooted shield (Clash's CCE) is drawn only while it is in her hands
    if (sh?.carry !== undefined) {
      const pt = this.timeline?.players[p.index];
      const pawn = pawnShieldStateAt(round, p.index, t, this.pawnShieldItems(hero), {
        shots: pt?.shots,
        reloads: pt?.reloads,
      });
      if (count) shieldStats.pawn[pawn]++;
      if (pawn !== 'equipped') return undefined;
      return {
        model: shieldModel(hero, { state: 'carried', t: 0 }),
        pose: { state: 'carried', t: 0 },
        pawn,
        hold: sh.hold,
      };
    }
    const unfold = sh?.unfold !== undefined ? (fpAnims.clipAt(hero, sh.unfold)?.data.duration ?? 0) : 0;
    const fold = sh?.fold !== undefined ? (fpAnims.clipAt(hero, sh.fold)?.data.duration ?? 0) : 0;
    // test hook: a forced fold state (the replay never logs a switch to Montagne's shield slot)
    const pose: ShieldPose = shieldFlags.force
      ? { state: shieldFlags.force, t: 0 }
      : shieldPoseAt(round, p.index, t, slot, unfold, fold);
    return { model: shieldModel(hero, pose), pose };
  }

  /** Unit 83b: the hero's pawn-rooted shield items (their uids name the deployed CCE's device). */
  private pawnShieldItems(hero: string): string[] {
    return fpAnims
      .items(hero, (x) => x.kind === 'shield' && x.shield?.carry !== undefined)
      .map((x) => x.itemUid);
  }

  /** Unit 83: the 3P shield on the posed left hand (unit 83b: a pawn-rooted one in the pawn frame). */
  private shield3p(
    view: CharacterView,
    p: PlayerSnapshot,
    pose: RigPose,
    t: number,
    root: Pick<DriveResult, 'pos' | 'yaw'>,
    otherItem: boolean,
  ) {
    if (view.tier === 0) return;
    const s = otherItem ? undefined : this.shieldOf(p, t, true);
    if (!s) {
      view.setShield(undefined, null);
      return;
    }
    const t0 = performance.now();
    const frame = !s.model
      ? null
      : s.pawn
        ? shieldFramePawn3p(view.skeleton, pose)
        : shieldFrame3p(view.skeleton, pose, shieldMount(s.model.itemUid));
    view.setShield(frame ? s.model : undefined, frame);
    if (frame && s.model) {
      shieldStats.tp++;
      shieldStats[
        s.pose.state === 'carried' ? 'carried' : s.pose.state === 'extended' ? 'extended' : 'moving'
      ]++;
      const r3 = (v: readonly number[]) => v.map((x) => Math.round(x * 1000) / 1000);
      shieldStats.last[String(p.index)] = {
        t,
        p: r3(frame.p),
        q: r3(frame.q),
        uid: s.model.itemUid,
        state: s.pose.state,
        pos: r3(root.pos),
        yaw: Math.round(root.yaw * 1000) / 1000,
      };
    } else shieldStats.missing++;
    shieldStats.ms += performance.now() - t0;
  }

  /** Unit 83: the FP shield on the FP pose's left hand (the weapon clips; hidden with a gadget in hand). */
  private shieldFp(rig: FpRig, pose: FpPose, p: PlayerSnapshot, noWeapon: boolean) {
    const s = noWeapon ? undefined : this.shieldOf(p, this.ctx.time, true);
    if (!s) {
      this.viewmodel.setShield(undefined, null);
      return;
    }
    const t0 = performance.now();
    const frame = s.model ? shieldFrameFp(rig, pose, shieldMount(s.model.itemUid)) : null;
    this.viewmodel.setShield(frame ? s.model : undefined, frame);
    if (frame && s.model) {
      shieldStats.fp++;
      const r3 = (v: readonly number[]) => v.map((x) => Math.round(x * 1000) / 1000);
      shieldStats.last.fp = {
        t: this.ctx.time,
        p: r3(frame.p),
        q: r3(frame.q),
        uid: s.model.itemUid,
        state: s.pawn ?? s.pose.state,
      };
    } else shieldStats.missing++;
    shieldStats.ms += performance.now() - t0;
  }

  /** Unit 83: shield carriers of the round (test hook): player, hero, item, loadout slot, model loaded. */
  private shieldCarriers() {
    const round = this.ctx.round;
    // no FP library (mock): no fpanim.json to ask for (a 404 per hero)
    if (!round || !animLibrary.lib?.fp) return [];
    const out: {
      player: number;
      hero: string;
      item?: string;
      held?: string;
      slot?: number;
      primary: boolean;
      /** Times of the switches to the shield slot (extend / unfold). */
      toSlot: number[];
      /** Unit 83b: a pawn-rooted shield's state spans over the round. */
      pawn?: ReturnType<typeof pawnShieldSpans>;
    }[] = [];
    for (const pl of round.players) {
      const hero = pl.operator?.heroName;
      const item = hero && this.loaded.has(hero) ? shieldItem(hero) : undefined;
      if (!item || !hero) continue;
      out.push({
        player: pl.index,
        hero,
        item: item.itemUid,
        held: item.shield?.held,
        slot: shieldSlot(round, pl.index, item.ui),
        primary: this.primaryOwners.has(pl.index),
        toSlot: shieldSwitchTimes(round, pl.index, shieldSlot(round, pl.index, item.ui)),
        ...(item.shield?.carry !== undefined
          ? {
              pawn: pawnShieldSpans(
                (t) =>
                  pawnShieldStateAt(round, pl.index, t, this.pawnShieldItems(hero), {
                    shots: this.timeline?.players[pl.index]?.shots,
                    reloads: this.timeline?.players[pl.index]?.reloads,
                  }),
                0,
                round.duration,
              ),
            }
          : {}),
      });
    }
    return out;
  }

  /** Unit 61: the held item of a third-person player at t with its 3P clips and the model to draw. */
  private heldItem3p(
    p: PlayerSnapshot,
    t: number,
  ):
    | { state: HeldItemState; clips: NonNullable<ReturnType<typeof itemClips3p>>; model?: LoadedWeapon }
    | undefined {
    const round = this.ctx.round;
    const hero = p.operator.heroName;
    if (
      !tpItemFlags.items ||
      !fpItemFlags.items ||
      !fpStats.enabled ||
      !round ||
      !hero ||
      !this.loaded.has(hero)
    )
      return undefined;
    const state = heldItemAt(round, p.index, t, this.timeline?.players[p.index]?.throws);
    if (!state) return undefined;
    fpAnims.poll(hero);
    const clips = itemClips3p(hero, state);
    if (!clips) return undefined;
    const it = clips.item;
    const model = it.model && socketModel(it.kind) ? itemWeapon(it.model) : undefined;
    return { state, clips, model };
  }

  /** Unit 61: lay a held item's 3P clips over a pose; the model on the socket while the hand holds it. */
  private tpItemPose(
    sk: RigSkeleton,
    pose: RigPose,
    player: number,
    held: NonNullable<ReturnType<CharacterSystem['heldItem3p']>>,
    input: RigInput,
    t: number,
    root: Pick<DriveResult, 'pos' | 'yaw'>,
  ): RigPose {
    const t0 = performance.now();
    const plan = tpItemPlan(held.state, held.clips.clips3p, input, t);
    const res = plan ? tpItemLayer(sk, pose, plan, input.aimYaw) : null;
    let out: RigPose = { ...pose, weapon: null };
    if (res && plan) {
      // a throw's swing leaves the socket behind (the item is in the hand); a deploy carries the socket
      // (the item) to the floor even where the hand lets go
      const throwing = plan.plays.some((x) => x.role.startsWith('throw') && x.w > 0);
      const show = !!held.model && held.state.model && (!throwing || res.gap - res.gap0 <= HAND_GAP_MAX);
      out = { ...res.pose, weapon: show ? res.socket : null };
      tpStats.frames++;
      if (show) tpStats.drawn++;
      if (show && held.state.kind === 'phone') heldStats.phoneFrames++;
      for (const pl of plan.plays) tpStats.roles[pl.role] = (tpStats.roles[pl.role] ?? 0) + 1;
      if (res.socket && plan.plays[0]?.role.startsWith('aim') && plan.plays.length === 1)
        this.tpPitch('item', input.aimPitch, res.socket.q);
      this.tpLast[player] = {
        t,
        kind: held.state.kind,
        item: held.clips.item.itemUid,
        itemKind: held.clips.item.kind,
        plays: plan.plays.map((x) => ({
          role: x.role,
          t: Math.round(x.t * 1000) / 1000,
          w: Math.round(x.w * 100) / 100,
        })),
        fade: Math.round(plan.fade * 100) / 100,
        drawn: show,
        gap: Math.round(res.gap * 1000) / 1000,
        gap0: Math.round(res.gap0 * 1000) / 1000,
        pos: root.pos.map((v) => Math.round(v * 1000) / 1000),
        yaw: Math.round(root.yaw * 1000) / 1000,
        socket: res.socket ? res.socket.p.map((v) => Math.round(v * 1000) / 1000) : null,
      };
    }
    tpStats.ms += performance.now() - t0;
    return out;
  }

  /** Unit 61: weapon (socket) pitch against the replay's view pitch, last samples per kind (deg). */
  private tpPitch(kind: 'gun' | 'item', aim: number, q: Readonly<Quat>) {
    const f = qrot(q, [0, 1, 0]);
    const list = this.tpPitches[kind];
    list.push([(aim * 180) / Math.PI, (Math.asin(clamp(f[2], -1, 1)) * 180) / Math.PI]);
    if (list.length > 400) list.shift();
  }

  /** Unit 58: the held item of a player at t with its clips (undefined: a weapon, or no item data). */
  private heldItem(
    p: PlayerSnapshot,
    t: number,
  ): { state: HeldItemState; clips: NonNullable<ReturnType<typeof itemClips>> } | undefined {
    const round = this.ctx.round;
    const hero = p.operator.heroName;
    if (!fpItemFlags.items || !fpStats.enabled || !round || !hero || !this.loaded.has(hero)) return undefined;
    const state = heldItemAt(round, p.index, t, this.timeline?.players[p.index]?.throws);
    if (!state) return undefined;
    fpAnims.poll(hero);
    const clips = itemClips(hero, state);
    return clips?.clips.hold ? { state, clips } : undefined;
  }

  /**
   * Unit 58: the arms from a held item's FP clips (base = its hold loop; equip from the switch, throw,
   * deploy and unequip at their replay events) and its gadget model on the FP weapon socket.
   */
  private fpItemFrame(item: {
    state: HeldItemState;
    clips: NonNullable<ReturnType<typeof itemClips>>;
  }): boolean {
    const fp = this.fp;
    const round = this.ctx.round;
    const lib = animLibrary.lib?.fp;
    if (!fp || !round || !lib || !this.viewmodel.armsGlb) return false;
    const rig = fpRig(lib);
    if (!rig) return false;
    const t0 = performance.now();
    const t = this.ctx.time;
    const c = item.clips.clips;
    const s = item.state;
    const hold = c.hold;
    if (!hold) return false;
    const w: FpWeaponClips = {
      hip: hold,
      ads: hold,
      draw: c.equip,
      throw: c.throw,
      deploy: c.deploy,
      unequip: c.unequip,
      oneHanded: true,
      loopBase: true,
    };
    const equip = c.equip?.data.duration ?? 0;
    const frame: FpFrame = {
      t,
      ads: 0,
      speed: fp.d.input.speed,
      gait: fp.d.input.gait,
      sprint: sprintAt(round, fp.p.index, t, lib.sprintSpeed ?? 4.5),
      sightHeight: 0,
      drawYield: false,
      baseT: s.since !== undefined ? s.since - equip : t,
    };
    if (s.since !== undefined && c.equip) frame.drawFor = s.since;
    if (s.throwFor !== undefined) frame.throwFor = s.throwFor;
    if (s.deployFor !== undefined) frame.deployFor = s.deployFor;
    if (s.unequipFor !== undefined) frame.unequipFor = s.unequipFor;
    const pt = this.timeline?.players[fp.p.index];
    if (pt?.melees.length) frame.melee = this.fpMelee(lib, pt.melees, pt.meleeHit, t);
    const pose = solveFp(rig, lib, animLibrary, w, frame);
    this.knifeFp(rig, pose, fp.p, frame.melee);
    const model =
      s.model && socketModel(item.clips.item.kind) ? itemWeapon(item.clips.item.model) : undefined;
    if (model) this.viewmodel.setWeapon('rifle', undefined, model.itemUid, model);
    else this.viewmodel.setWeapon('none');
    fpStats.joints = this.viewmodel.updateJoints(
      this.ctx.activeCamera,
      { index: rig.index, q: pose.world.q, p: pose.world.p },
      model ? pose.weapon : null,
      null,
    );
    this.itemFrames++;
    this.itemMs += performance.now() - t0;
    this.itemLast = {
      ...s,
      item: item.clips.item.itemUid,
      itemKind: item.clips.item.kind,
      modelUid: item.clips.item.model,
      drawn: !!model,
      layers: { ...pose.layers },
    };
    return true;
  }

  /** Unit 54: the generic throw clip is playing for player i at t (release THROW_LEAD s into it). */
  private gadgetThrow(i: number, t: number): boolean {
    const th = this.timeline?.players[i]?.throws;
    const ci = animLibrary.lib?.fp?.clips.throw;
    const info = ci !== undefined ? animLibrary.lib?.clips[ci] : undefined;
    if (!fpStats.enabled || !th?.length || !info) return false;
    for (let k = th.length - 1; k >= 0; k--) {
      const u = t - th[k] + THROW_LEAD;
      if (u >= 0) return u <= info.duration;
    }
    return false;
  }

  /**
   * Unit 54: pose the viewmodel from the game's FP clips; false → the procedural viewmodel. `noWeapon`: the
   * arms only (a held gadget, or a throw clip), with no weapon mesh, muzzle flash or draw.
   */
  private fpClipFrame(hero: string | undefined, shots: Float64Array | undefined, bare = false): boolean {
    const fp = this.fp;
    const tl = this.timeline;
    const round = this.ctx.round;
    const lib = animLibrary.lib?.fp;
    const why = (reason: string) => {
      fpStats.procedural++;
      fpStats.reason = reason;
      return false;
    };
    if (!fpStats.enabled) return why('off');
    if (!fp || !tl || !round || !hero) return why('no player');
    if (!lib) return why(animLibrary.ready ? 'library without fp' : 'no library');
    if (!this.viewmodel.armsGlb) return why('no fparms');
    const rig = fpRig(lib);
    if (!rig) return why('fp skeleton');
    fpAnims.poll(hero);
    const t = this.ctx.time;
    const pt = tl.players[fp.p.index];
    // gadget throw: release within THROW_LEAD ahead, up to 2 s after
    let throwFor: number | undefined;
    const th = pt?.throws;
    if (th?.length)
      for (let i = th.length - 1; i >= 0; i--)
        if (th[i] <= t + THROW_LEAD) {
          if (t - th[i] < 2) throwFor = t - th[i];
          break;
        }
    // unit 83b: Clash's CCE in the hands: her arms play its hold loop, her secondary is put away
    const pawnShield = bare || throwFor !== undefined ? undefined : this.shieldOf(fp.p, t);
    const hold =
      pawnShield?.pawn === 'equipped' && pawnShield.hold !== undefined
        ? fpAnims.clipAt(hero, pawnShield.hold)
        : undefined;
    const noWeapon = bare || !!hold;
    // a held gadget has no weapon set: during a throw the arms start from the primary's base pose
    const w: FpWeaponClips | undefined = hold
      ? { hip: hold, ads: hold, oneHanded: true, loopBase: true }
      : (fpAnims.weapon(hero, fp.d.weapon.itemUid, fp.d.weapon.slot) ??
        (throwFor !== undefined ? fpAnims.weapon(hero, undefined, 2) : undefined));
    if (!w) return why(`weapon clips (${fpAnims.state(hero)})`);
    this.fpWeaponHipFrom = w.hipFrom ?? (w.oneHanded ? 'fire (one-handed)' : undefined);
    const t0 = performance.now();
    const frame: FpFrame = {
      t,
      ads: fp.d.input.weapon.ads,
      speed: fp.d.input.speed,
      gait: fp.d.input.gait,
      sprint: sprintAt(round, fp.p.index, t, lib.sprintSpeed ?? 4.5),
      shots,
      reloads: pt?.reloads,
      sightHeight: this.viewmodel.sightHeight,
      aim: this.viewmodel.weapon.info.aim,
      eyepiece: this.viewmodel.weapon.info.eyepiece,
      drawYield: adsPolish.drawYield,
      // unit 56: an aimed sight in front of the near plane (the viewmodel zoom is set above); unit 58:
      // undefined with the viewmodel's own near plane (no push)
      nearClear: this.viewmodel.nearClear(this.ctx.activeCamera),
    };
    if (hold) {
      // unit 83b: the hold loop runs on the round clock; no aim, no near-plane push
      frame.ads = 0;
      frame.baseT = t;
      frame.nearClear = undefined;
    }
    // no draw clip on a switch to a gadget, nor under a throw
    const sw = noWeapon ? undefined : pt?.switches;
    if (sw?.length)
      for (let i = sw.length - 1; i >= 0; i--)
        if (sw[i].t <= t) {
          if (t - sw[i].t < 3) frame.drawFor = t - sw[i].t;
          break;
        }
    if (throwFor !== undefined) frame.throwFor = throwFor;
    if (pt?.melees.length) frame.melee = this.fpMelee(lib, pt.melees, pt.meleeHit, t);
    const pose = solveFp(rig, lib, animLibrary, w, frame);
    fpStats.solveMs += performance.now() - t0;
    this.knifeFp(rig, pose, fp.p, frame.melee);
    this.shieldFp(rig, pose, fp.p, bare);
    fpStats.joints = this.viewmodel.updateJoints(
      this.ctx.activeCamera,
      { index: rig.index, q: pose.world.q, p: pose.world.p },
      noWeapon ? null : pose.weapon,
      // a suppressed weapon shows no flash (unit 59: its muzzle set has no flash mesh)
      shots && !noWeapon && !this.viewmodel.weapon.info.suppressed ? flashAt(shots, t) : null,
    );
    fpStats.frames++;
    fpStats.layers = pose.layers;
    this.fpShift = pose.shift;
    fpStats.weapon = fp.d.weapon.itemUid;
    fpStats.ms += performance.now() - t0;
    return true;
  }

  /** Unit 64: the held gun's 3P aim clips (fpanim version 5) and the hero's mirror table. */
  private weapon3p(p: PlayerSnapshot, d: DriveResult) {
    const k = d.input.weapon.kind;
    // the FP section (absent in mock mode) and a loaded character, else no fpanim.json request
    if (!tpAimFlags.on || (k !== 'rifle' && k !== 'pistol') || !animLibrary.lib?.fp) return undefined;
    const hero = p.operator.heroName;
    if (!hero || !this.loaded.has(hero)) return undefined;
    fpAnims.poll(hero);
    const clips = fpAnims.weapon3p(hero, d.weapon.itemUid, d.weapon.slot);
    if (!clips) return undefined;
    // unit 68: no primary weapon track: the shield takes the primary slot (judgement), one-handed sweep
    const shield = tpWeaponFlags.shield && !!clips.oneHand && !this.primaryOwners.has(p.index);
    return { clips, mirror: fpAnims.mirror(hero), shield, hero };
  }

  /** Stats key for the held weapon: its name (or item / slot) and the operator (unit 68). */
  private weaponName(d: DriveResult, p: PlayerSnapshot): string {
    const w = d.weapon.entityId ? this.weapons.get(d.weapon.entityId) : undefined;
    const name = w?.name ?? (d.weapon.itemUid ? `item ${d.weapon.itemUid}` : `slot ${d.weapon.slot ?? '?'}`);
    return `${name} (${p.operator.name || `p${p.index}`})`;
  }

  /**
   * Unit 68: the holster / draw clips at t (tpSwitch.ts): the outgoing weapon's holster, the drawn weapon's
   * draw (the shield draw with a shield), by slot from the hero's fpanim file. The draw yields to ADS.
   */
  private switch3p(
    pt: PlayerTimeline,
    aim3p: { shield: boolean; hero: string },
    t: number,
    ads: number,
  ): TpSwitchLayer[] | null {
    if (!pt.switches.length) return null;
    const bySlot = (slot: 2 | 3) => fpAnims.weapon3p(aim3p.hero, undefined, slot);
    const drawOf = (slot: 2 | 3) => {
      const c = bySlot(slot);
      return (aim3p.shield ? c?.drawShield : undefined) ?? c?.draw;
    };
    const ph = switchPhaseAt(pt.switches, t, (slot) => drawOf(slot)?.data.duration, pt.shots);
    if (!ph) return null;
    const out: TpSwitchLayer[] = [];
    for (const l of ph.layers) {
      const c =
        l.role === 'draw' ? drawOf(l.slot) : l.slot === 3 ? bySlot(3)?.holsterPistol : bySlot(2)?.holster;
      if (!c) continue;
      out.push({
        clip: c,
        u: l.role === 'holster' ? l.u * c.data.duration : l.u,
        w: l.w,
        role: l.role,
        at: ph.at,
      });
    }
    if (!out.length) return null;
    // the first layer carries the phase's own weight; the draw yields to the replay's ADS
    out[0].w = ph.layers[0].w * (ph.layers[ph.layers.length - 1].role === 'draw' ? 1 - clamp(ads, 0, 1) : 1);
    return out;
  }

  /** Unit 54: the third-person reload clip at t (the hero's weapon clip, else the generic reload). */
  private reload3p(
    p: PlayerSnapshot,
    d: DriveResult,
    t: number,
  ): { data: AnimClipData; u: number; w: number } | null {
    const pt = this.timeline?.players[p.index];
    if (!fpStats.enabled || !pt?.reloads.length) return null;
    // the FP section (absent in mock mode) and a loaded character, else no fpanim.json request
    const lib = animLibrary.lib?.fp;
    if (!lib) return null;
    const hero = p.operator.heroName;
    const own = !!hero && this.loaded.has(hero);
    if (own) fpAnims.poll(hero);
    const w = own ? fpAnims.weapon(hero, d.weapon.itemUid, d.weapon.slot) : undefined;
    const r = reloadClipAt(pt.reloads, t, (tac) => {
      const own = tac ? (w?.tactical ?? w?.reload) : (w?.reload ?? w?.tactical);
      if (own) return own;
      const gi = tac ? (lib.clips.tactical ?? lib.clips.reload) : (lib.clips.reload ?? lib.clips.tactical);
      const data = gi !== undefined ? animLibrary.clip(gi) : undefined;
      const info = gi !== undefined ? animLibrary.lib?.clips[gi] : undefined;
      return data && info ? { info, data } : undefined;
    });
    return r ? { data: r.clip.data, u: r.u, w: overrideWeight(r.clip.data, r.u, 0.15, 0.2) } : null;
  }

  /** Unit 54: the FP knife clip of the melee swing at t (impact phase on the event). */
  private fpMelee(
    lib: NonNullable<NonNullable<typeof animLibrary.lib>['fp']>,
    melees: Float64Array,
    hit: Int8Array,
    t: number,
  ): FpFrame['melee'] {
    const pick = (outcome: 'hit' | 'miss') => {
      const e = lib.melee.find((m) => m.kind === 'knife' && m.outcome === outcome);
      const data = e ? animLibrary.clip(e.clip) : undefined;
      const info = e ? animLibrary.lib?.clips[e.clip] : undefined;
      return data && info ? { data, impact: info.phases[1] ?? Math.min(0.25, data.duration / 3) } : undefined;
    };
    const ref = pick('hit') ?? pick('miss');
    if (!ref) return null;
    const at = meleeClipAt(melees, t, ref.impact, ref.data.duration);
    if (!at) return null;
    const c = (hit[at.index] === 0 ? pick('miss') : pick('hit')) ?? ref;
    const u = t - (melees[at.index] - c.impact);
    return u >= 0 && u <= c.data.duration ? { clip: c.data, t: u } : null;
  }

  /** Unit 56: `characters.vmSight` — how the viewmodel was drawn this frame and where its sight lands. */
  private vmSight() {
    const fp = this.fp;
    const base = {
      ...this.vmLast,
      visible: this.viewmodel.visible,
      player: fp?.p.index,
      hero: fp?.p.operator.heroName,
      ads: fp?.d.input.weapon.ads ?? 0,
      zoom: fp?.p.zoom,
      info: this.viewmodel.weapon.info,
      polish: { ...adsPolish },
    };
    if (!this.viewmodel.visible) return base;
    const size = this.ctx.renderer.getSize(new THREE.Vector2());
    return {
      ...base,
      probe: probeSight(
        this.viewmodel.weapon.group,
        this.viewmodel.weapon.info.aim,
        this.ctx.activeCamera,
        { width: size.x, height: size.y },
        this.viewmodel.compression,
        this.viewmodel.weapon.info.eyepiece,
      ),
    };
  }

  private hideAll() {
    for (const v of this.views) v.root.visible = false;
    for (const t of this.tags) t.sprite.visible = false;
    this.aim?.hide();
    this.kills.hide();
    this.devices.clear();
    this.viewmodel.hide();
    this.fp = null;
  }

  stats(): CharactersStats {
    const snap = this.ctx.snapshot;
    return {
      players: this.views.length,
      proxyWarms: this.proxyWarms,
      tiers: this.views.map((v) => v.tier),
      visible: this.views.filter((v) => v.root.visible).length,
      poses: (snap?.players ?? []).map((p) => selectPoseKind(p)),
      viewmodel: {
        visible: this.viewmodel.visible,
        flash: this.viewmodel.flashIntensity,
        weapon: this.fp?.d.weapon.kind ?? 'none',
        melee: this.viewmodel.visible ? (this.fp?.d.input.weapon.melee ?? -1) : -1,
      },
      flashes: this.flashes,
      melees: this.melees,
      animLibrary: animLibrary.state,
      animClips: this.animClips,
      animLoco: this.animLoco,
      animActions: { death: this.animDeath, down: this.animDown },
      flinches: this.flinches,
      aimRays: this.aim?.visibleCount ?? 0,
      killLines: this.kills.count,
      devices: this.devices.count,
      nameTags: this.tagCount,
      assets: this.loaded.size,
      lods: this.views.map((v) => (v.root.visible && v.tier > 0 ? v.lod : -1)),
      vmWarm: { ...this.vmWarm.stats },
      rappel: { ...rappelStats },
      cpu: {
        posed: charCpuStats.posed,
        culled: charCpuStats.culled,
        rated: charCpuStats.rated,
        boneSkips: charCpuStats.boneSkips,
        boneWrites: charCpuStats.boneWrites,
      },
    };
  }

  /**
   * Unit 99: the next open of a kept engine tries operators that failed to load again (setup may be fixed),
   * and the animation library a previous round found unavailable (unit 92).
   */
  retryUnavailable() {
    this.unavailable.clear();
    this.retry.forget(); // unit 145: a new open starts the bounded retries over
    this.animMissing = undefined;
  }

  dispose() {
    this.gen++;
    // unit 111: a pending view slice ends
    this.viewSlice.gen++;
    this.viewSlice.pending = false;
    for (const o of this.offs) o();
    this.offs = [];
    for (const v of this.views) v.dispose();
    for (const t of this.tags) t.dispose();
    this.views = [];
    this.tags = [];
    // unit 111: the views' shared outline geometry goes with the characters (their GLBs go below)
    for (const c of this.loaded.values()) releaseOutlines(c);
    for (const c of this.retired) releaseCharacter(c); // unit 145
    this.retired = [];
    this.aim?.dispose();
    this.kills.dispose();
    this.ropes.dispose();
    this.devices.dispose();
    this.equipment.dispose();
    this.viewmodel.dispose();
    this.optics.dispose();
    this.ctx.world.remove(this.group, this.overlay);
    this.ctx.scene.remove(this.viewmodel.root, this.viewmodel.light);
    for (const tm of this.team) disposeTeamMaterials(tm);
    disposeSharedWeaponResources();
    disposeCapsuleGeometry();
    disposeSharedMannequins();
    disposeSharedTextures();
    clearGltfCache();
  }
}

const AMBER = new THREE.Color('#FFC113');

/**
 * Eye position of a player at time t from the round tracks (camera eye heights by stance; unit 127: the
 * hanging body's eye on a rope).
 */
function eyeAt(round: RoundData, player: number, t: number): Vec3 | null {
  const tr = round.tracks[player];
  if (!tr?.t.length) return null;
  const p: Vec3 = [0, 0, 0];
  sampleVec3(tr.t, tr.pos, t, p);
  const rp = rappelAt(tr, t);
  const feet: Vec3 | null = rp ? [p[0], p[1], p[2]] : null;
  const stance = tr.view?.t.length ? (sampleStep(tr.view.t, tr.view.stance, t) ?? 0) : 0;
  p[2] += eyeHeight(stance);
  if (rp && feet) rappelEye(rp, feet, p);
  return p;
}

export function register(): void {
  let sys: CharacterSystem | null = null;
  registerSystem({
    id: 'characters',
    order: 50,
    resume() {
      sys?.retryUnavailable();
    },
    init(ctx) {
      sys = new CharacterSystem(ctx);
      return () => {
        sys?.dispose();
        sys = null;
        markReady('characters', false);
      };
    },
  });
}
