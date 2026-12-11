/**
 * Map lighting rig (units 38, 47). Sources, in the replay frame:
 *  - baked DDGI irradiance from the map (lighting.json, see lightingData.ts / lightingShader.ts), which
 *    lights every hooked map material and replaces three's ambient inside the probe volumes;
 *  - a sun (directional, static shadow map fitted to the map core): direction, colour and strength from
 *    the map's sky settings (MapLighting.environment.sun, unit 47); maps without them keep the unit-38
 *    estimate from the probes' view of the sky (MapLighting.sky);
 *  - the map's local lights, nearest N per frame (lightingPool.ts), clipped to the artists' boxes, at
 *    `LAMP_GI_PER_LUX` (measured in the GI bakes, unit 47) with the stored colours as is;
 *  - a hemisphere light fed by the GI at the camera, for objects that do not run the GI shader;
 *  - the map's sky panorama (lighting v3, unit 53) as the visible sky and the outdoor environment /
 *    reflection map; maps without one keep the analytic dome tinted by the GI sky. Exponential haze
 *    (haze hue from the map when known).
 * The map's tone curve and grading LUT go to the post chain (post/look.ts).
 *
 * Eye adaptation: the GI is physically scaled (interiors ≈ 5–9 stops darker than the open sky), so the
 * rig meters the luminance around the camera (post chain meter; probe estimate without one) and scales
 * every light source by `adapt` (exposure folded into the lights). Unlit / emissive materials (markers,
 * outlines, HUD-like meshes) therefore stay display-referred and never blow out. Two models:
 *  - game exposure (unit 57, default with lighting data on the post chain): the game's own auto-exposure
 *    (lightingExposure.ts) on the metered scene luminance L with the map's compensation curve, EV range
 *    and adaptation times, then the game's display chain (post/look.ts). Maps without exposure data use
 *    a law 2^A · L^−slope refitted through that chain; `dataTone: 2` restores unit 53's look (the map's
 *    Hable curve with its law);
 *  - key model (units 38/47; low preset, maps without a curve, `dataTone: 0`): partial adaptation
 *    around the exterior level, mid-grey key, ACES + grade.
 * Overhead / orthographic views use the exterior level (× orthoKey) and an ambient floor so interiors
 * seen through clipped floors stay readable; under the game exposure they take the law, not the map's
 * auto-exposure (no game camera to match).
 *
 * The shadow map is static (`shadowMap.autoUpdate = false`): the map system re-renders it with every
 * instance visible after a load / quality change (`shadowPending`). Destruction changes (`shadowDestruction`)
 * redraw only the breakables over the cached static layer (unit 112, ./shadowCache.ts).
 *
 * Sun bounce (unit 60, lightingBounce.ts): the GI bake holds no sunlight, the game's probe update adds it.
 * In the frame the map system renders the shadow map (every instance visible) after a GI load or a sun /
 * shadow change, the rig relights the probes with the sun on the GPU (`sunBounce` bounces; 0 = the bake
 * as stored) and swaps the relit atlas into the shader uniforms. The same relight lights the room fills
 * (unit 62: the maps' bake-only lights, which the game's probe update adds at a fixed exposed level).
 */
import type { MapEnvironment, MapExposure, MapSkyEstimate, Vec3 } from '@r6/shared';
import { worldToThree } from '@r6/shared';
import * as THREE from 'three';
import { markReady, registerTestHook } from '../../test/r6test';
import { recordFallback } from '../diagnostics/fallbacks';
import type { EngineContext, LoadedMap } from './context';
import { CutSnap } from './cutSnap';
import { profileMark, profileResume } from './EngineProfile';
import { frameReadbackFlags } from './frameReadback';
import { type BounceFill, roomFills, SunBounce, type SunBounceStats } from './lightingBounce';
import { lightCostFlags } from './lightingCostFlags';
import { loadMapLighting, type MapLightingState, type ProbeSummary } from './lightingData';
import {
  GAME_EXPO_KEY_LOG2,
  GAME_EXPO_SCALE_LOG2,
  GAME_LAW,
  gameExposure,
  HABLE_LAW,
  type SpringState,
  springStep,
} from './lightingExposure';
import { lookFlags, lookKeyLog2 } from './lightingLook';
import { LightPool, type PoolStats } from './lightingPool';
import {
  applyLightingHook,
  hookedCount,
  hookTree,
  lightingShaderConfig,
  lightingUniforms,
  setLightingShaderConfig,
} from './lightingShader';
import { mapEmissiveUniforms } from './map/shaderChunks';
import { HABLE_TONE_TYPE, hableScale, lutTexture, type PostLook, setPostLook, validHable } from './post/look';
import type { MeterReading } from './post/PostPipeline';
import type { QualityPreset } from './quality';
import { AddedRoots } from './sceneScans';
import { DragDeferred, dragging } from './scrubSystems';
import { StaticShadowCache } from './shadowCache';

/** Fallback palette (maps without lighting data, the ghost map): the pre-unit-38 look. */
export const SKY = {
  zenith: new THREE.Color(0x4f6f96),
  horizon: new THREE.Color(0xb9c4cf),
  ground: new THREE.Color(0x6b6c66),
  background: new THREE.Color(0x0c0f16),
};

/** Default sun (replay frame, towards the sun): elevation 50°, from the south-west. */
export const SUN_DIR_REPLAY: [number, number, number] = sunDirection(
  (-128 * Math.PI) / 180,
  (50 * Math.PI) / 180,
);

export function sunDirection(azimuth: number, elevation: number): [number, number, number] {
  return [
    Math.cos(elevation) * Math.cos(azimuth),
    Math.cos(elevation) * Math.sin(azimuth),
    Math.sin(elevation),
  ];
}

const lum = (c: Readonly<Vec3>) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** Sun / sky derived from a GI sky estimate (all in GI units). */
export interface SunSky {
  azimuth: number;
  elevation: number;
  /** Sun illuminance (normal incidence) and colour (unit luminance). */
  sunE: number;
  sunColor: THREE.Color;
  /** Irradiance of the open sky looking up / down (rgb). */
  skyUp: THREE.Color;
  skyDown: THREE.Color;
  /** How the values were obtained: the map's sky settings, the GI estimate, or the fallback. */
  source: 'data' | 'gi' | 'default';
}

/**
 * Irradiance (rgb, GI units) of a Unity-packed 3-band SH (MapEnvironment.skySH) towards unit normal `n`
 * in the replay frame: the SH evaluates to irradiance / π.
 */
export function shIrradiance(sh: readonly number[], n: Readonly<Vec3>): Vec3 {
  const [x, y, z] = n;
  const b = [x * y, y * z, z * z, z * x];
  const out: Vec3 = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const A = sh.slice(c * 4, c * 4 + 4);
    const B = sh.slice(12 + c * 4, 16 + c * 4);
    const v =
      A[0] * x +
      A[1] * y +
      A[2] * z +
      A[3] +
      B[0] * b[0] +
      B[1] * b[1] +
      B[2] * b[2] +
      B[3] * b[3] +
      sh[24 + c] * (x * x - y * y);
    out[c] = Math.max(0, v * Math.PI);
  }
  return out;
}

/**
 * Sun from the map's sky settings (unit 47): direction as stored, colour = the stored ground colour.
 * The colour is read in the convention of the sky SH stored beside it (Unity's: irradiance / π, which
 * matches the probes once × π: Outback's SH sky-up is 0.65× the probes'), so the strength is
 * π · lum(colour) = irradiance at normal incidence in GI units (Outback 0.44: sun : sky ≈ 6.8 : 1 on the
 * ground). Measured against the map art (docs/units/47-lighting-match.md), π reads closer than 1 on
 * contrast shape, chroma, saturation and shadow registration. Sky up / down stay the probes' (else the SH).
 */
export function sunFromEnvironment(env: MapEnvironment, sky?: MapSkyEstimate): SunSky | undefined {
  const s = env.sun;
  if (!s) return undefined;
  const [dx, dy, dz] = s.direction;
  const L = lum(s.color);
  if (!(L >= 0) || ![dx, dy, dz].every(Number.isFinite)) return undefined;
  const up = sky?.up ?? (env.skySH ? shIrradiance(env.skySH, [0, 0, 1]) : undefined);
  const down = sky?.down ?? (env.skySH ? shIrradiance(env.skySH, [0, 0, -1]) : undefined);
  const base = DEFAULT_SUNSKY;
  // a black ground colour is data too (unit 53): Calypso's sun sits on the horizon, fully extinguished
  // (night map); it used to fall back to a GI-estimated sun at 50° that lit the map like day
  return {
    azimuth: Math.atan2(dy, dx),
    elevation: Math.asin(Math.max(-1, Math.min(1, dz))),
    sunE: Math.PI * L,
    sunColor:
      L > 0 ? new THREE.Color(s.color[0] / L, s.color[1] / L, s.color[2] / L) : new THREE.Color(1, 1, 1),
    skyUp: up ? new THREE.Color(up[0], up[1], up[2]) : base.skyUp.clone(),
    skyDown: down ? new THREE.Color(down[0], down[1], down[2]) : base.skyDown.clone(),
    source: 'data',
  };
}

/**
 * Sun from the GI sky (docs/research/lighting.md §sun): azimuth = brightest low sky; strength from the
 * sky asymmetry (≈1 overcast → weak sun, >3 → clear); elevation and colour from the sky tint (a red sky
 * means a low sun). Estimates, not decoded values.
 */
export function sunFromSky(sky: MapSkyEstimate): SunSky {
  const up = sky.up;
  const L = Math.max(1e-6, lum(up));
  const redness = up[0] / Math.max(1e-6, up[2]);
  const elevation = (redness > 2.5 ? 18 : redness > 1.4 ? 32 : 50) * (Math.PI / 180);
  const sunToSky = Math.max(0.4, Math.min(6, 1.5 * (sky.asymmetry - 1)));
  const tint = new THREE.Color(up[0] / L, up[1] / L, up[2] / L);
  const sunColor = new THREE.Color(1.0, 0.94, 0.86).lerp(tint, redness > 1.4 ? 0.55 : 0.15);
  sunColor.multiplyScalar(1 / Math.max(1e-6, lum([sunColor.r, sunColor.g, sunColor.b])));
  return {
    azimuth: sky.sunAzimuth,
    elevation,
    sunE: L * sunToSky,
    sunColor,
    skyUp: new THREE.Color(up[0], up[1], up[2]),
    skyDown: new THREE.Color(sky.down[0], sky.down[1], sky.down[2]),
    source: 'gi',
  };
}

const DEFAULT_SUNSKY: SunSky = {
  azimuth: (-128 * Math.PI) / 180,
  elevation: (50 * Math.PI) / 180,
  sunE: 2.4,
  sunColor: new THREE.Color(0xffefd9),
  skyUp: new THREE.Color(0xc9d8ee).convertSRGBToLinear().multiplyScalar(1.5),
  skyDown: new THREE.Color(0x8a7c6a).convertSRGBToLinear().multiplyScalar(1.5),
  source: 'default',
};

const SKY_VS = /* glsl */ `
varying vec3 vDir;
void main() {
	vDir = normalize( ( modelMatrix * vec4( position, 0.0 ) ).xyz );
	gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
	gl_Position.z = gl_Position.w;
}`;

/**
 * Sky (three frame, +Y up), HDR. Analytic: zenith → horizon gradient, haze band, sun disk + aureole.
 * USE_PANO: the map's panorama (MapSkyPanorama: lat-long upper hemisphere, v = elevation / 90°, centre
 * column at compass `panoRot`, u clockwise), × `panoScale`, clamped to `panoClamp` (the env-map bake
 * clips the sun glow, which the sun light already reflects); below the horizon it fades to the ground.
 * `panoV0` skips the panorama's first two rows: they are black on every map (a border, not sky).
 */
const SKY_FS = /* glsl */ `
uniform vec3 zenith;
uniform vec3 horizon;
uniform vec3 ground;
uniform vec3 sunDir;
uniform vec3 sunColor;
#ifdef USE_PANO
uniform sampler2D pano;
uniform float panoRot;
uniform float panoScale;
uniform float panoClamp;
uniform float panoV0;
#endif
varying vec3 vDir;
void main() {
	vec3 d = normalize( vDir );
	float h = d.y;
#ifdef USE_PANO
	// three (x, y, z) = replay (x, z, -y); compass = 90° - atan2(replay y, replay x)
	float compass = 1.5707963 - atan( -d.z, d.x );
	float u = fract( ( compass - panoRot ) / 6.2831853 + 0.5 );
	float v = clamp( asin( clamp( h, -1.0, 1.0 ) ) / 1.5707963, panoV0, 1.0 );
	vec3 c = min( texture2D( pano, vec2( u, v ) ).rgb * panoScale, vec3( panoClamp ) );
	c = mix( c, ground, smoothstep( 0.0, 0.25, -h ) );
#else
	vec3 c = h > 0.0 ? mix( horizon, zenith, pow( smoothstep( 0.0, 1.0, h ), 0.5 ) )
		: mix( horizon, ground, smoothstep( 0.0, 0.25, -h ) );
	float s = max( dot( d, sunDir ), 0.0 );
	c += sunColor * ( smoothstep( 0.99985, 0.99995, s ) * 40.0 + pow( s, 64.0 ) * 0.6 + pow( s, 6.0 ) * 0.12 ) * step( -0.02, h );
#endif
	gl_FragColor = vec4( c, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}`;

/** Look-dev parameters (engine.tune); defaults are the shipped look. */
export interface LightingTune {
  /** Exposure bias (stops). */
  ev: number;
  /** Multipliers: local lights, sun, baked GI (+ hemisphere), sky dome, haze density. */
  lamps: number;
  sun: number;
  gi: number;
  sky: number;
  fog: number;
  /** Zenith saturation relative to the probes' sky colour. */
  skySat: number;
  /** 0 = ignore the artists' light clip boxes (debug). */
  clip: number;
  /** Partial adaptation (0 = fixed exterior exposure, 1 = full) and mid-grey key. */
  adapt: number;
  key: number;
  /** Ambient floor (fraction of the open-air irradiance) and key multiplier for orthographic views. */
  floor: number;
  orthoKey: number;
  /** Sun overrides in degrees (NaN = estimate). */
  elev: number;
  az: number;
  /**
   * Map data switches (unit 47, 1 = on): the sky settings' sun (0 = the GI estimate), lamps at the
   * measured GI constant with stored colours (0 = the unit-38 per-map rule, unit-luminance colours),
   * the map's haze hue (0 = the sky horizon colour).
   */
  dataSun: number;
  lampData: number;
  dataHaze: number;
  /** The map's sky panorama (unit 53; 0 = the analytic dome). */
  dataSky: number;
  /**
   * Display chain and exposure: 1 = the game's display chain with the game exposure (unit 57), 2 = the
   * map's Hable curve with unit 53's law, 0 = ACES with the key / partial-adaptation model. The low preset
   * (no post chain) keeps ACES either way. The post chain reads the same key (0 there = ACES).
   */
  dataTone: number;
  /** The map's own auto-exposure settings when it has them (unit 57; 0 = the law below on every map). */
  dataExpo: number;
  /** Law for maps without exposure data: log2 exposure at a metered luminance of 1 GI unit, and slope. */
  expoA: number;
  expoSlope: number;
  /** Fitted constants of the game exposure: log2 of game HDR units per GI unit, and log2 of the key. */
  expoScale: number;
  expoKey: number;
  /**
   * Sun shadow reach beyond the map core, metres (unit 53; NaN = by sun elevation, see `shadowMargin`).
   */
  shadowReach: number;
  /**
   * Sun bounces added to the GI bake (unit 60, lightingBounce.ts): 0 = the bake as stored (sky only),
   * 1 = sun → surface → probe, more = again through the relit probes (the game's probe update converges to
   * all of them). Needs the sun shadow map and the post chain.
   */
  sunBounce: number;
  /**
   * Room fills in the probes (unit 62, lightingBounce.ts `roomFills`): gain on the fills' predicted
   * irradiance (`FILL_GAIN`, the prediction; 0 = off). Rides on the sun-bounce relight.
   */
  fill: number;
  /** Research scale on every map emissive (unit 65; 1 = the data). */
  emissive: number;
  /**
   * Scale on the scene-referred emissive term (unit 66; 1 = the data, 0 = every map emissive
   * exposure-compensated). The term is the material's `emissiveSceneStrength` (strength × weight A0 − 53 ×
   * scene factor A0 − 45) × the exposure per game HDR unit (docs/research/lighting.md § Unit 66).
   */
  emissiveScene: number;
  /** Unit 70: probe lookup biases, 1 = each GI volume's own (the data), 0 = unit 38's fixed split. */
  giBias: number;
  /**
   * Unit 70: roughness below which reflections read the probes along the reflection vector (the rest read
   * them along the normal). 0.6 (unit 38: half the fetches); the game reflects along R at every roughness
   * (above 1). Unit 70 kept 0.6: R everywhere moves the registered frames by at most 0.05 EV and adds the
   * reflection fetches on every rough surface.
   */
  specRough: number;
}

export const DEFAULT_TUNE: LightingTune = {
  ev: 0,
  lamps: 1,
  sun: 1,
  gi: 1,
  sky: 1,
  fog: 1,
  skySat: 2,
  clip: 1,
  adapt: 0.82,
  key: 0.2,
  floor: 0.3,
  orthoKey: 2,
  elev: Number.NaN,
  az: Number.NaN,
  dataSun: 1,
  lampData: 1,
  dataHaze: 1,
  dataSky: 1,
  dataTone: 1,
  dataExpo: 1,
  expoA: GAME_LAW.a,
  expoSlope: GAME_LAW.slope,
  expoScale: GAME_EXPO_SCALE_LOG2,
  expoKey: GAME_EXPO_KEY_LOG2,
  shadowReach: Number.NaN,
  sunBounce: 3,
  fill: 1,
  emissive: 1,
  emissiveScene: 1,
  giBias: 1,
  specRough: 0.6,
};

/**
 * Unit 119 (`skyLate`): the sky dome's render order when it is drawn after the opaque world (at the far plane,
 * depth-tested: only pixels nothing covers run its shader). Below the first-person viewmodel's hooks (1000+),
 * above every other opaque draw; transparent draws come after the opaque list anyway.
 */
export const SKY_LATE_ORDER = 999;
/** The sky dome's render order when drawn first, under everything (unit 38). */
const SKY_FIRST_ORDER = -1000;

/** Height of the casters whose shadows the sun shadow map must hold around the core (trees, two storeys). */
export const SHADOW_CASTER_HEIGHT = 12;
/** Margin added around the core box before the shadow map grows (m): high suns keep the core fit. */
export const SHADOW_MARGIN_FREE = 20;
/** Largest margin (m) around the core box (the map gets coarser as it grows). */
export const SHADOW_MARGIN_MAX = 200;

/**
 * Margin (m) around the core box for the static sun shadow map (unit 53): the throw of a
 * `SHADOW_CASTER_HEIGHT` caster, h / tan(elevation), beyond the first `SHADOW_MARGIN_FREE` metres. 0 for
 * suns above ~30°; Villa's 4° sun throws 171 m, so terrain within ~150 m of the core gets shadows instead of
 * being lit unshadowed at a grazing angle.
 */
export function shadowMargin(elevation: number): number {
  const t = Math.tan(Math.max(0.01, elevation));
  return Math.min(SHADOW_MARGIN_MAX, Math.max(0, SHADOW_CASTER_HEIGHT / t - SHADOW_MARGIN_FREE));
}

export interface LightingStats {
  source: 'data' | 'gi' | 'default';
  /** What the map's environment settings supplied (unit 47). */
  environment?: {
    sun: boolean;
    tone: boolean;
    lut: boolean;
    haze: boolean;
    lamps: 'data' | 'rule';
    /** The visible sky / env map: the map's panorama or the analytic dome. */
    sky: 'panorama' | 'analytic';
  };
  loaded: boolean;
  loadMs?: number;
  timings?: Record<string, number>;
  error?: string;
  lights: number;
  giVolumes: number;
  giGpu: boolean;
  giSkipped?: string;
  giMB?: number;
  hookedMaterials: number;
  shader: { gi: number; lights: number };
  sun: {
    azimuthDeg: number;
    elevationDeg: number;
    illuminance: number;
    /** Static shadow map: margin around the core (m) and texel size across the sun (m). */
    shadowMarginM?: number;
    shadowTexelM?: number;
  };
  adapt: number;
  /**
   * Exposure model in use: 'data' = the game's auto-exposure with the map's settings (unit 57), 'game' =
   * the refitted law, 'hable' = unit 53 (map curve and its law), 'key' = the key model with ACES.
   */
  exposureModel: 'data' | 'game' | 'hable' | 'key';
  /** Game exposure: metered EV100 (game units) and the EV after compensation and clamp. */
  ev?: { metered: number; adapted: number };
  /** Adaptation driven by the post chain's exposure meter (else GI-probe estimate). */
  metered: boolean;
  /**
   * Scene luminance (GI units) behind the adaptation: `meter` (post chain), and the unmetered estimate
   * `estimate` = `gi` (probes + sun) + `lamps` (realtime lights around the camera).
   */
  exposureL?: { meter?: number; estimate?: number; gi?: number; lamps?: number };
  lampScale: number;
  /**
   * Units 65 / 66: map emissive gain: x = the factor on the scene-referred term (the exposure per game HDR unit
   * × `tune.emissiveScene`), y = `tune.emissive`.
   */
  emissiveGain: [number, number];
  pool: PoolStats;
  camera?: { inside: boolean; up?: number };
  /** The last sun-bounce relight (unit 60; null = the bake as stored). */
  bounce?: SunBounceStats | null;
  tune: LightingTune;
}

export class LightingRig {
  readonly hemi: THREE.HemisphereLight;
  readonly sun: THREE.DirectionalLight;
  readonly sky: THREE.Mesh;
  readonly fog: THREE.FogExp2;
  /** Set when the static shadow map must be re-rendered (map system consumes it). */
  shadowPending = true;
  /**
   * Unit 112: the breakables changed (destruction): refresh the shadow map's breakables over its cached static
   * layer (./shadowCache.ts; a full refresh while the cache cannot). The map system consumes it.
   */
  shadowDestruction = false;
  /**
   * The refresh the map system set `shadowMap.needsUpdate` for this frame: `full` (after an `all` cull) or
   * `partial` (the cache's overlay); null: someone else's (a plain render). Consumed by the shadow render.
   */
  shadowPass: 'full' | 'partial' | null = null;
  /** Static shadow map: the static layer cache (unit 112). */
  readonly shadowCache: StaticShadowCache;
  /** Static shadow map renders so far and the CPU ms of the last one (unit 112). */
  readonly shadowStats = { renders: 0, lastMs: 0 };
  /** The probes need relighting with the sun (done in the next shadow-map frame; unit 60). */
  private bounceDirty = false;
  /** The key (log2) the room fills were last made with: a `hubKey` switch relights them (§ Level). */
  private fillKey = Number.NaN;
  private bounce: SunBounce | null = null;
  private bounceOn = false;
  /** Exposure the post chain applies on top of `adapt` (≈ 1: adaptation lives in the lights). */
  exposure = 1;
  /** Current adaptation factor applied to every light source. */
  adapt = 1;
  /**
   * The tactical minimap's look, independent of the main camera: `scale` × the lights' current adaptation
   * is the adaptation an overhead view settles at (the open map from above), and `floor` is the overhead
   * view's ambient floor at the current adaptation (interiors seen through the clipped floor stay readable).
   */
  readonly minimapLook = { scale: 1, floor: new THREE.Color(0, 0, 0) };
  /**
   * Unit 149: the direction towards the sun (replay frame, unit) and whether it casts shadows now (the minimap
   * tiles a destruction change can shade, destruction/regions.ts).
   */
  sunTowards(): { dir: [number, number, number]; shadows: boolean } {
    const d = this.sunDir;
    return { dir: [d.x, d.y, d.z], shadows: this.sun.castShadow };
  }
  private baseSunSky: SunSky = DEFAULT_SUNSKY;
  private sunSky: SunSky = DEFAULT_SUNSKY;
  /** Margin of the current shadow fit around the core (m; stats). */
  private shadowMarginM = 0;
  /** Map look handed to the post chain; its `scale` follows the exposure model in use. */
  private look: PostLook | null = null;
  /** Key-anchored Hable scale (the model without the game exposure). */
  private hableAnchor = 1;
  /** The game exposure model drives the adaptation this frame. */
  private gameExpo = false;
  /** The map's auto-exposure settings (unit 57) and the adaptation spring (log2 exposure). */
  private expoData: MapExposure | null = null;
  private readonly spring: SpringState = { x: 0, v: 0 };
  private evStat: { metered: number; adapted: number } | undefined;
  private tune: LightingTune = { ...DEFAULT_TUNE };
  private sunDir = new THREE.Vector3(...SUN_DIR_REPLAY);
  private fogDensity = 0.0016;
  private group = new THREE.Group();
  private skyMat: THREE.ShaderMaterial;
  private state: MapLightingState | null = null;
  private map: LoadedMap | null = null;
  private abort: AbortController | null = null;
  private lastBox = new THREE.Box3(new THREE.Vector3(-40, -40, -10), new THREE.Vector3(40, 40, 20));
  private quality: QualityPreset | null = null;
  private pool = new LightPool();
  private logAdapt = 0;
  private adaptInit = false;
  /**
   * The adaptation snaps to its target instead of easing after a camera cut (seek, new round, camera
   * mode, followed player, a teleport) so the new view does not open at the previous view's exposure.
   * Several frames, because the meter reads back late: the first snaps land on the GI estimate (or the
   * last view's reading), the later ones on the new view's own (./cutSnap.ts; unit 113 counts readings).
   */
  private readonly snap = new CutSnap();
  /** Cuts a timeline drag deferred to its end (unit 101). */
  private readonly dragCut = new DragDeferred();
  private ctx: EngineContext | null = null;
  private lastFollowed = -1;
  private lastCam: THREE.Camera | null = null;
  private readonly lastCamPos = new THREE.Vector3(Number.NaN, 0, 0);
  private readonly camPos = new THREE.Vector3();
  private exteriorL = 1;
  private lampScale = 1;
  private lampMode: 'data' | 'rule' = 'rule';
  /** Haze colour from the map (linear, unit luminance), scaled by the sky horizon's luminance. */
  private hazeHue: THREE.Color | null = null;
  /** Radiance multiplier of the panorama on the dome (0 = analytic sky). */
  private panoIntensity = 0;
  private loadError?: string;
  /** The map's lighting (GI bake, environment) is applied, or failed (unit 94: the scene gate waits for it). */
  private lightingReady = true;
  /** performance.now() when it last became ready. */
  private lightingReadyAt = 0;
  private cam: { inside: boolean; up?: number } | undefined;
  private unsubs: (() => void)[] = [];
  private world: THREE.Object3D | null = null;
  private scanT = 0;
  /** Unit 106 (`scanEvents`): subtrees added since the last hook scan (./sceneScans.ts). */
  private readonly added = new AddedRoots();
  private pmrem: THREE.PMREMGenerator | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private envDirty = true;
  private metered = false;
  private expo: { meter?: number; estimate?: number; gi?: number; lamps?: number } = {};
  private tmpM = new THREE.Matrix4();
  private tmpV = new THREE.Vector3();
  /**
   * e2e reference views (unit 53, `lighting.near`): near-plane override for the perspective camera, to see
   * past a wall that the game's hub version of a map does not have. 0 = off (the camera's own near).
   */
  private nearOverride = 0;
  private nearSaved: { cam: THREE.PerspectiveCamera; near: number } | null = null;

  constructor(
    private scene: THREE.Scene,
    private renderer: THREE.WebGLRenderer,
  ) {
    this.group.name = 'lighting';
    this.shadowCache = new StaticShadowCache(renderer);
    this.hemi = new THREE.HemisphereLight(0xffffff, 0xffffff, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.sun.name = 'sun';
    this.group.add(this.hemi, this.sun, this.sun.target);
    this.skyMat = new THREE.ShaderMaterial({
      vertexShader: SKY_VS,
      fragmentShader: SKY_FS,
      uniforms: {
        zenith: { value: new THREE.Color() },
        horizon: { value: new THREE.Color() },
        ground: { value: new THREE.Color() },
        sunDir: { value: new THREE.Vector3(0, 1, 0) },
        sunColor: { value: new THREE.Color() },
        pano: { value: null },
        panoRot: { value: 0 },
        panoScale: { value: 1 },
        panoClamp: { value: 1e9 },
        panoV0: { value: 0 },
      },
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), this.skyMat);
    this.sky.name = 'sky';
    this.sky.frustumCulled = false;
    this.sky.renderOrder = SKY_FIRST_ORDER;
    this.applySkyOrder();
    this.sky.raycast = () => {};
    this.group.add(this.sky);
    this.fog = new THREE.FogExp2(SKY.horizon.getHex(), this.fogDensity);
    scene.fog = this.fog;
    scene.background = SKY.background;
    scene.add(this.group);
    this.applySunSky(DEFAULT_SUNSKY);
    this.fitShadow(this.lastBox);
    this.wrapShadowRender();
    this.unsubs.push(
      registerTestHook('lighting.near', ((near: number) => {
        this.nearOverride = Math.max(0, Number(near) || 0);
        return this.nearOverride;
      }) as unknown as () => unknown),
      // unit 65: the last frame's light candidates (best first) and the cluster lists' stats
      registerTestHook('lighting.pool', (() => this.pool.inspect()) as unknown as () => unknown),
      registerTestHook('lighting.clusters', (() => this.pool.stats) as unknown as () => unknown),
      // unit 60: a probe's relit irradiance tile (null = the bake is in use)
      registerTestHook('lighting.bounceProbe', ((vol: number, i: number, j: number, k: number) =>
        this.bounceOn && this.bounce
          ? this.bounce.readProbe(this.renderer, vol, i, j, k)
          : null) as unknown as () => unknown),
      // unit 112: ask for a static shadow refresh (`full`, or `destruction`: over the cached static layer when it
      // can); no argument: the cache's stats
      registerTestHook('lighting.shadowRefresh', ((kind?: 'full' | 'destruction') => {
        if (kind === 'full') this.shadowPending = true;
        else if (kind === 'destruction') this.shadowDestruction = true;
        return { ...this.shadowCache.stats, ...this.shadowStats };
      }) as unknown as () => unknown),
    );
  }

  /** Unit 119 (`skyLate`): draw the dome first, under everything, or last among the opaque draws, depth-tested. */
  private applySkyOrder() {
    const late = lightCostFlags.skyLate;
    if (this.skyMat.depthTest === late) return;
    // GL state only: the program is the same either way
    this.skyMat.depthTest = late;
    this.skyMat.depthFunc = THREE.LessEqualDepth;
    this.sky.renderOrder = late ? SKY_LATE_ORDER : SKY_FIRST_ORDER;
  }

  private applyNear(camera: THREE.Camera) {
    const cam = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
      ? (camera as THREE.PerspectiveCamera)
      : null;
    const saved = this.nearSaved;
    if (saved && (saved.cam !== cam || this.nearOverride <= 0)) {
      saved.cam.near = saved.near;
      saved.cam.updateProjectionMatrix();
      this.nearSaved = null;
    }
    if (!cam || this.nearOverride <= 0 || cam.near === this.nearOverride) return;
    if (!this.nearSaved) this.nearSaved = { cam, near: cam.near };
    cam.near = this.nearOverride;
    cam.updateProjectionMatrix();
  }

  /** Follow the engine's map (load / drop the map lighting). */
  attach(ctx: EngineContext): void {
    this.world = ctx.world;
    this.ctx = ctx;
    this.unsubs.push(
      ctx.on('map', (m) => void this.onMap(m)),
      // a timeline drag snaps once, when it ends (unit 101, ./scrubSystems.ts)
      ctx.on('seek', () => {
        if (this.dragCut.seek(dragging())) this.cut();
      }),
      ctx.on('round', () => this.cut()),
      ctx.on('cameraMode', () => this.cut()),
    );
    if (ctx.map) void this.onMap(ctx.map);
    else this.setReady(true);
  }

  private setReady(on: boolean): void {
    this.lightingReady = on;
    if (on) this.lightingReadyAt = performance.now();
    markReady('lighting', on);
  }

  /**
   * Unit 94: is the map's lighting in (GI bake and environment applied; until then a default sun and sky)?
   * `error`: it failed and the default sun and sky stay.
   */
  loadState(): { ready: boolean; error?: string; readyAt?: number } {
    return { ready: this.lightingReady, error: this.loadError, readyAt: this.lightingReadyAt };
  }

  /** Apply a quality preset (shader configuration, light pool, GI resolution). */
  setQuality(q: QualityPreset): void {
    const prev = this.quality;
    this.quality = q;
    this.bounceDirty = true; // the post chain may have gone (unit 60)
    this.shadowPending = true; // the relight runs in a full refresh (destruction refreshes skip it, unit 112)
    const giOn = !!this.state?.gpu || !this.state;
    setLightingShaderConfig({ gi: giOn ? q.gi : 0, lights: q.lights });
    const reload =
      prev && this.map && (prev.gi !== q.gi || (q.gi === 2 && prev.giDistTexels !== q.giDistTexels));
    if (reload && this.map) void this.onMap(this.map);
  }

  private async onMap(map: LoadedMap | null): Promise<void> {
    this.abort?.abort();
    this.abort = null;
    this.map = map;
    this.dropState();
    this.loadError = undefined;
    if (map?.root) hookTree(map.root);
    if (!map?.manifest.lighting) {
      // unit 124: a map scene without lighting data (an older or failed extraction) is lit by the defaults
      if (map && map.manifest.source?.stamp !== 'mock') {
        recordFallback(
          'lighting',
          'map lighting (GI, sun, sky)',
          'default sun and sky',
          'the map scene has no lighting data',
        );
      }
      this.applySunSky(DEFAULT_SUNSKY);
      this.setReady(true);
      return;
    }
    this.setReady(false);
    const ac = new AbortController();
    this.abort = ac;
    const q = this.quality;
    try {
      const st = await loadMapLighting(map, {
        renderer: this.renderer,
        signal: ac.signal,
        gi: (q?.gi ?? 2) > 0,
        distTexels: (q?.gi ?? 2) === 2 ? (q?.giDistTexels ?? 8) : 0,
      });
      if (ac.signal.aborted) {
        st?.dispose();
        return;
      }
      this.state = st;
      if (st) this.applyState(st);
    } catch (e) {
      if (ac.signal.aborted) return;
      this.loadError = (e as Error).message;
      console.warn('[lighting] map lighting unavailable', e);
      recordFallback('lighting', 'map lighting (GI, sun, sky)', 'default sun and sky', e); // unit 124
      this.applySunSky(DEFAULT_SUNSKY);
    }
    if (!ac.signal.aborted) this.setReady(true);
  }

  private applyState(st: MapLightingState) {
    const u = lightingUniforms;
    const g = st.gpu;
    u.r6GiIrr.value = g?.irr ?? null;
    u.r6GiDist.value = g?.dist ?? null;
    u.r6GiProbe.value = g?.probe ?? null;
    u.r6GiVol.value = g?.vol ?? null;
    u.r6GiCount.value = g?.count ?? 0;
    if (g) {
      u.r6GiAtlas.value.set(g.irrSize[0], g.irrSize[1], g.distSize[0], g.distSize[1]);
      u.r6GiTexels.value.set(8, g.distTexels || 16);
    }
    const q = this.quality;
    if (q) setLightingShaderConfig({ gi: g ? q.gi : 0, lights: q.lights });
    this.applyData(st);
    const env = st.environment;
    const hable = env?.tone?.type === HABLE_TONE_TYPE && validHable(env.tone.hable) ? env.tone.hable : null;
    this.hableAnchor = hable ? hableScale(hable) : 1;
    this.look = { hable, lut: st.lut ? lutTexture(st.lut) : null, scale: this.hableAnchor, curve: 'game' };
    this.expoData = env?.exposure ?? null;
    setPostLook(this.renderer, this.look);
    this.adaptInit = false;
  }

  /** Sun, lamps and haze from the map data (or the unit-38 estimates, per the tune switches). */
  private applyData(st: MapLightingState) {
    const t = this.tune;
    const env = st.environment;
    const dataSun = t.dataSun !== 0 && env ? sunFromEnvironment(env, st.sky) : undefined;
    this.applySunSky(dataSun ?? (st.sky ? sunFromSky(st.sky) : DEFAULT_SUNSKY));
    const lampData = t.lampData !== 0 && st.data.gi.length > 0;
    this.lampMode = lampData ? 'data' : 'rule';
    this.lampScale = lampData ? LAMP_GI_PER_LUX : lampScaleOf(st);
    this.pool.setLights(st.lights, lampData);
    this.setPano(t.dataSky !== 0 ? (st.skyPano ?? null) : null);
    const hz = t.dataHaze !== 0 ? env?.haze?.color : undefined;
    if (hz) {
      // the stored colour is an 8-bit pick (sRGB): its linear hue at unit luminance
      const c = new THREE.Color().setRGB(hz[0], hz[1], hz[2], THREE.SRGBColorSpace);
      const L = lum([c.r, c.g, c.b]);
      this.hazeHue = L > 1e-4 ? c.multiplyScalar(1 / L) : null;
    } else this.hazeHue = null;
  }

  /**
   * Relight the GI probes with the sun (lightingBounce.ts) and swap the relit atlas in, or put the bake back
   * (`sunBounce: 0`, no sun shadow, no post chain, the sun below the horizon, a failure).
   */
  private relight() {
    const g = this.state?.gpu;
    const root = this.map?.root;
    const world = this.world;
    if (!g || !root || !world) return; // stays pending until the GI is on the GPU
    this.bounceDirty = false;
    const t = this.tune;
    const s = this.sunSky;
    const k = s.sunE * t.sun;
    const want =
      t.sunBounce > 0 &&
      this.sun.castShadow &&
      (this.quality?.post.enabled ?? true) &&
      k > 1e-4 &&
      s.elevation > -0.02;
    let ok = false;
    if (want) {
      this.bounce ??= new SunBounce();
      try {
        ok = this.bounce.run({
          renderer: this.renderer,
          scene: this.scene,
          mapRoot: root,
          world,
          sun: this.sun,
          gpu: g,
          sunE: [s.sunColor.r * k, s.sunColor.g * k, s.sunColor.b * k],
          bounces: t.sunBounce,
          fills: this.fills(),
        });
      } catch (e) {
        console.warn('[lighting] sun bounce failed; the bake as stored', e);
        recordFallback('lighting', 'sun bounce', 'the GI bake as stored', e); // unit 124
      }
    }
    const b = ok ? this.bounce : null;
    lightingUniforms.r6GiIrr.value = b?.irr ?? g.irr;
    lightingUniforms.r6GiVol.value = b?.vol ?? g.vol;
    this.bounceOn = !!b;
    if (!b) this.bounce?.release();
  }

  /** Room fills for the relight: the map's bake-only lights at its exposure at the minimum EV (unit 62). */
  private fills(): BounceFill[] {
    const st = this.state;
    const x = this.expoData ?? st?.environment?.exposure ?? null;
    const t = this.tune;
    // the key in use (look switch `hubKey`): a fill is a fixed exposed level, so it follows the key
    this.fillKey = lookKeyLog2(t.expoKey);
    if (!st || !x || t.lampData === 0 || t.dataExpo === 0) return [];
    // a vanishing luminance clamps to the map's minimum EV
    const eMin = gameExposure(x, 1e-12, t.expoScale, this.fillKey).log2E;
    return roomFills(st.data.lights, LAMP_GI_PER_LUX, eMin, t.expoScale, FILL_GAIN * t.fill);
  }

  private dropState() {
    const u = lightingUniforms;
    u.r6GiCount.value = 0;
    u.r6GiIrr.value = u.r6GiDist.value = u.r6GiProbe.value = u.r6GiVol.value = null;
    u.r6LightCount.value = 0;
    this.pool.setLights([]);
    this.bounce?.release();
    this.bounceOn = false;
    this.state?.dispose();
    this.state = null;
    this.lampScale = 1;
    this.lampMode = 'rule';
    this.hazeHue = null;
    this.setPano(null);
    this.look = null;
    this.expoData = null;
    setPostLook(this.renderer, null);
    this.adaptInit = false;
  }

  /** Look-dev overrides (engine.tune); unknown keys are ignored. */
  setTune(p: Partial<Record<keyof LightingTune, number>>): void {
    if ('reset' in p || (p as Record<string, number>).reset) this.tune = { ...DEFAULT_TUNE };
    const t = this.tune as unknown as Record<string, number>;
    for (const [k, v] of Object.entries(p)) if (k in t && typeof v === 'number') t[k] = v;
    if (this.state) this.applyData(this.state);
    else this.applySunSky(this.baseSunSky);
  }

  /** Switch the dome between the map's panorama and the analytic sky (the env map follows). */
  private setPano(sky: MapLightingState['skyPano'] | null) {
    const u = this.skyMat.uniforms;
    const tex = sky?.tex ?? null;
    if (u.pano.value === tex) return;
    u.pano.value = tex;
    u.panoRot.value = sky ? (sky.pano.rotationDeg * Math.PI) / 180 : 0;
    u.panoV0.value = sky ? 3 / sky.pano.data.height : 0;
    this.panoIntensity = sky?.pano.intensity ?? 0;
    const on = !!tex;
    if ('USE_PANO' in this.skyMat.defines !== on) {
      if (on) this.skyMat.defines.USE_PANO = '';
      else delete this.skyMat.defines.USE_PANO;
      this.skyMat.needsUpdate = true;
    }
    this.envDirty = true;
  }

  private applySunSky(base: SunSky) {
    this.baseSunSky = base;
    this.envDirty = true;
    const t = this.tune;
    const s: SunSky = {
      ...base,
      azimuth: Number.isNaN(t.az) ? base.azimuth : (t.az * Math.PI) / 180,
      elevation: Number.isNaN(t.elev) ? base.elevation : (t.elev * Math.PI) / 180,
    };
    this.sunSky = s;
    this.sunDir.set(...sunDirection(s.azimuth, s.elevation));
    const up = s.skyUp;
    // exterior reference luminance (albedo 0.25 under open sky + sun), used for adaptation
    const sunH = s.sunE * Math.max(0.05, Math.sin(s.elevation));
    this.exteriorL = (0.25 / Math.PI) * (lum([up.r, up.g, up.b]) + sunH * 0.6);
    this.fitShadow(this.lastBox);
  }

  /** Enable/size the sun shadow (0 = off). Changing the enabled state recompiles lit programs. */
  setShadows(mapSize: number): void {
    const on = mapSize > 0;
    const sm = this.renderer.shadowMap;
    if (sm.enabled !== on) sm.enabled = on;
    sm.type = THREE.PCFShadowMap;
    sm.autoUpdate = false;
    // unit 113: the relight reads the sun's camera, not its map, so only turning the shadow on or off
    // relights (a Target 60 fps `shadowMax` step or a preset's map size alone does not)
    if (this.sun.castShadow !== on) this.bounceDirty = true;
    this.sun.castShadow = on;
    if (on && this.sun.shadow.mapSize.x !== mapSize) {
      this.sun.shadow.mapSize.set(mapSize, mapSize);
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null as never;
    }
    this.shadowPending = true;
  }

  /** Unit 113: relight the probes in the next shadow-map frame (context restored, `bounceGpuAlbedo` switched). */
  requestRelight(): void {
    this.bounceDirty = true;
    this.shadowPending = true;
  }

  /**
   * Static shadow map refreshes (three's `shadowMap.render` with `needsUpdate`) go through the static-layer cache
   * (unit 112, ./shadowCache.ts) as the map system asked (`shadowPass`), counted, timed on the CPU and profiled as
   * `shadow:render` (`engine.profile` / `engine.trace` sections).
   */
  private wrapShadowRender() {
    const sm = this.renderer.shadowMap;
    const render = sm.render;
    const stats = this.shadowStats;
    const plain = (lights: THREE.Light[], scene: THREE.Object3D, camera: THREE.Camera) =>
      render.call(sm, lights, scene as THREE.Scene, camera);
    sm.render = (lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera) => {
      if (!sm.enabled || (!sm.autoUpdate && !sm.needsUpdate) || !lights.length) return;
      const pass = this.shadowPass;
      this.shadowPass = null;
      const tok = profileMark('shadow:render');
      const t0 = performance.now();
      try {
        if (scene === this.scene)
          this.shadowCache.render(plain, lights, scene, camera, this.sun.shadow, pass);
        else {
          // another scene or light set: drawn as three would; the map system's refresh is redone
          this.shadowCache.invalidate();
          plain(lights, scene, camera);
          if (pass) this.shadowPending = true;
        }
        if (this.shadowCache.takeFailed()) this.shadowPending = true;
      } finally {
        stats.renders++;
        stats.lastMs = performance.now() - t0;
        profileResume(tok);
      }
    };
  }

  /**
   * Fit the sun's orthographic shadow camera around replay-frame bounds (capped to ~260 m), widened by the
   * low-sun margin (`shadowMargin`, or the `shadowReach` tune).
   */
  fitShadow(box: THREE.Box3): void {
    this.lastBox.copy(box);
    const reach = this.tune.shadowReach;
    const margin = Number.isFinite(reach) && reach >= 0 ? reach : shadowMargin(this.sunSky.elevation);
    this.shadowMarginM = margin;
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).add(new THREE.Vector3(2 * margin, 2 * margin, 0));
    const cap = 260 + 2 * margin;
    const half = new THREE.Vector3(
      Math.min(size.x, cap) / 2,
      Math.min(size.y, cap) / 2,
      Math.min(size.z, 120) / 2,
    );
    const ct = new THREE.Vector3(...worldToThree([c.x, c.y, c.z]));
    const sd = this.sunDir;
    const dir = new THREE.Vector3(...worldToThree([sd.x, sd.y, sd.z])).normalize();
    const radius = half.length();
    this.sun.position.copy(ct).addScaledVector(dir, radius + 50);
    this.sun.target.position.copy(ct);
    this.sun.updateMatrixWorld();
    this.sun.target.updateMatrixWorld();
    const lv = new THREE.Matrix4()
      .lookAt(this.sun.position, ct, this.sun.shadow.camera.up)
      .setPosition(this.sun.position)
      .invert();
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    const p = new THREE.Vector3();
    for (let i = 0; i < 8; i++) {
      const w = worldToThree([
        c.x + (i & 1 ? half.x : -half.x),
        c.y + (i & 2 ? half.y : -half.y),
        c.z + (i & 4 ? half.z : -half.z),
      ]);
      p.set(w[0], w[1], w[2]).applyMatrix4(lv);
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }
    const cam = this.sun.shadow.camera;
    cam.left = minX - 2;
    cam.right = maxX + 2;
    cam.bottom = minY - 2;
    cam.top = maxY + 2;
    cam.near = Math.max(0.1, -maxZ - 10);
    cam.far = -minZ + 10;
    cam.updateProjectionMatrix();
    const texel = (cam.right - cam.left) / Math.max(512, this.sun.shadow.mapSize.x);
    this.sun.shadow.bias = -0.0002;
    this.sun.shadow.normalBias = Math.min(0.12, texel * 1.6);
    this.shadowPending = true;
    this.bounceDirty = true;
  }

  /**
   * Per frame: adaptation, light pool, GI transforms, sky / haze. `meter` is the post chain's metered
   * frame luminance (tagged with the light scale it was rendered with); without it (low preset, first
   * frames) the luminance is estimated from the GI probes around the camera.
   */
  update(camera: THREE.Camera, dt = 1 / 60, meter?: MeterReading | null): void {
    const ortho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.1;
      const prev = profileMark('scan:lit');
      try {
        this.scanObjects();
      } finally {
        profileResume(prev);
      }
    }
    this.sky.visible = !ortho;
    this.applySkyOrder();
    if (this.nearOverride > 0 || this.nearSaved) this.applyNear(camera);
    camera.updateMatrixWorld();
    camera.getWorldPosition(this.sky.position);
    this.sky.updateMatrixWorld();
    const world = this.world;
    // camera → replay transform (shader) and camera position in the replay frame
    let camReplay: Vec3 = [0, 0, 0];
    if (world) {
      world.updateWorldMatrix(true, false); // its own matrix only: render() updates the subtree
      this.tmpM.copy(world.matrixWorld).invert().multiply(camera.matrixWorld);
      lightingUniforms.r6ViewToReplay.value.copy(this.tmpM);
      this.tmpV.setFromMatrixPosition(this.tmpM);
      camReplay = [this.tmpV.x, this.tmpV.y, this.tmpV.z];
    }
    // sun bounce: in the frame the map system renders the shadow map (every map instance visible); at once
    // when it is off (no sun shadow or post chain: back to the bake)
    if (this.bounceOn && this.fillKey !== lookKeyLog2(this.tune.expoKey)) {
      this.bounceDirty = true;
      this.shadowPending = true; // the relight runs in the map system's next full shadow-map frame
    }
    // (unit 112: not in a destruction refresh, which leaves the map culled for the camera)
    if (
      this.bounceDirty &&
      ((this.renderer.shadowMap.needsUpdate && this.shadowPass !== 'partial') ||
        !this.sun.castShadow ||
        !(this.quality?.post.enabled ?? true))
    )
      this.relight();
    // adaptation
    const s = this.sunSky;
    const probe = this.state?.sample(camReplay) ?? null;
    const fresh = meter && meter.tag > 0 ? meter : null; // the post chain drops stale readings
    const lampE =
      probe && !ortho && world ? this.pool.lampIlluminance(camReplay) * this.lampScale * this.tune.lamps : 0;
    // game exposure model: the map's curve on the post chain (every preset since unit 107; else ACES + key model)
    // (unit 57: the game's display chain needs no Hable curve; `dataTone: 2` = unit 53's curve)
    const hableMode = this.tune.dataTone === 2;
    this.gameExpo =
      this.tune.dataTone !== 0 &&
      !!this.look &&
      (!hableMode || !!this.look.hable) &&
      (this.quality?.post.enabled ?? true) &&
      s.source !== 'default';
    if (this.look) {
      this.look.scale = this.gameExpo ? 1 : this.hableAnchor;
      this.look.curve = this.gameExpo && !hableMode ? 'game' : 'hable';
    }
    const spring = this.gameExpo && !hableMode && !!this.expoData && this.tune.dataExpo !== 0;
    const target = this.adaptTarget(probe, ortho, fresh, lampE);
    this.metered = !!fresh && !ortho;
    const lt = Math.log(target);
    this.detectCut(camera);
    const snapping = this.snap.step(fresh);
    if (!this.adaptInit || snapping) {
      this.logAdapt = lt;
      this.spring.x = lt / Math.LN2;
      this.spring.v = 0;
      this.adaptInit = true;
    } else if (spring && this.expoData) {
      // the game's spring in log2 exposure, with the map's adaptation times (0 = instant)
      springStep(this.spring, lt / Math.LN2, this.expoData.adaptTimes, Math.min(0.25, dt));
      this.logAdapt = this.spring.x * Math.LN2;
    } else {
      const speed = lt > this.logAdapt ? 1.2 : 2.5; // dark adaptation is slower
      this.logAdapt += (lt - this.logAdapt) * (1 - Math.exp(-Math.min(0.25, dt) * speed));
    }
    const a = Math.exp(this.logAdapt);
    this.adapt = a;
    const tn = this.tune;
    this.exposure = 2 ** tn.ev;
    // sources
    this.sun.color.copy(s.sunColor);
    // without a sun shadow map (low preset, shadows off) nothing stops the sun indoors, where it would
    // land at interior exposure: fade it by how open the sky is above the camera (GI probes)
    let sunVis = 1;
    if (!this.sun.castShadow && probe && !ortho) {
      const skyUpL = Math.max(1e-6, lum([s.skyUp.r, s.skyUp.g, s.skyUp.b]));
      sunVis = THREE.MathUtils.smoothstep(lum(probe.up) / skyUpL, 0.05, 0.5);
    }
    this.sun.intensity = s.sunE * a * tn.sun * sunVis;
    const amb = probe ?? {
      up: [s.skyUp.r, s.skyUp.g, s.skyUp.b],
      down: [s.skyDown.r, s.skyDown.g, s.skyDown.b],
    };
    this.hemi.color.setRGB(amb.up[0], amb.up[1], amb.up[2]);
    this.hemi.groundColor.setRGB(amb.down[0], amb.down[1], amb.down[2]);
    // the sky env map carries the open-sky diffuse when present; the hemisphere light is the fallback
    this.hemi.intensity = this.envRT ? 0 : a * tn.gi;
    this.scene.environmentIntensity = a * tn.gi;
    lightingUniforms.r6GiScale.value = a * tn.gi;
    lightingUniforms.r6GiBiasData.value = tn.giBias > 0.5 ? 1 : 0;
    lightingUniforms.r6SpecRough.value = tn.specRough;
    // look switch diffuseEnergy (lightingLook.ts): the game's diffuse has no Fresnel energy loss
    lightingUniforms.r6DiffuseLoss.value = lookFlags.diffuseEnergy ? 0 : 1;
    lightingUniforms.r6GameSpec.value = lookFlags.gameSpecular ? 1 : 0; // unit 132

    // units 65 / 66: the scene-referred emissive term × the exposure per game HDR unit (GI units × 2^scale)
    mapEmissiveUniforms.r6EmissiveGain.value.set(a * 2 ** -tn.expoScale * tn.emissiveScene, tn.emissive);
    // overhead / tactical: interiors seen through clipped floors get a floor of the open-air irradiance
    const floor = ortho ? tn.floor : 0.0;
    const extE = lum([s.skyUp.r, s.skyUp.g, s.skyUp.b]) + s.sunE * Math.max(0.05, Math.sin(s.elevation));
    lightingUniforms.r6AmbientFloor.value.setRGB(1, 0.97, 0.92).multiplyScalar(extE * floor * a);
    // the minimap draws the scene lit for this camera: it rescales to the overhead adaptation and takes the
    // overhead floor, so its look does not follow the main view (pale over an interior, dark outside)
    this.minimapLook.scale = this.orthoTarget() / a;
    this.minimapLook.floor.setRGB(1, 0.97, 0.92).multiplyScalar(extE * tn.floor * a);
    // sky dome / haze (three frame)
    const sd = this.sunDir;
    const st = worldToThree([sd.x, sd.y, sd.z]);
    const su = this.skyMat.uniforms;
    su.sunDir.value.set(st[0], st[1], st[2]).normalize();
    this.skyColors(su, a * tn.sky, true);
    const hor = su.horizon.value as THREE.Color;
    if (this.hazeHue) this.fog.color.copy(this.hazeHue).multiplyScalar(lum([hor.r, hor.g, hor.b]));
    else this.fog.color.copy(hor);
    if (this.envDirty) this.buildEnv();
    this.fog.density = ortho ? 0 : this.fogDensity * tn.fog;
    // local lights
    const lights = this.quality?.lights ?? 0;
    if (world)
      this.pool.update(
        camera,
        world,
        camReplay,
        Math.min(lights, lightingShaderConfig().lights),
        this.lampScale * a * tn.lamps,
        tn.clip !== 0,
      );
    this.cam = probe ? { inside: true, up: lum(probe.up) } : { inside: false };
  }

  /**
   * Sky dome radiance (GI units × scale): zenith / horizon from the sky irradiance seen by the probes
   * (radiance ≈ E/π, the horizon desaturated into haze), ground from the upward bounce.
   */
  private skyColors(u: Record<string, THREE.IUniform>, scale: number, sunDisk: boolean) {
    const s = this.sunSky;
    const up = s.skyUp;
    const L = lum([up.r, up.g, up.b]);
    // the probes see the sky's average colour; the zenith is deeper blue and the horizon whiter
    u.zenith.value
      .setRGB(L, L, L)
      .lerp(up, this.tune.skySat)
      .multiplyScalar((0.85 / Math.PI) * scale);
    const z = u.zenith.value as THREE.Color;
    z.setRGB(Math.max(0, z.r), Math.max(0, z.g), Math.max(0, z.b));
    u.horizon.value
      .copy(up)
      .lerp(new THREE.Color(L, L, L), 0.45)
      .multiplyScalar((1.35 / Math.PI) * scale);
    u.ground.value.copy(s.skyDown).multiplyScalar((0.9 / Math.PI) * scale);
    const h = u.horizon.value as THREE.Color;
    u.sunColor.value.copy(s.sunColor).multiplyScalar(sunDisk ? lum([h.r, h.g, h.b]) * 6 : 0);
    u.panoScale.value = this.panoIntensity * scale;
    // env bake (no sun disk): clip the panorama's sun glow at 16× the mean sky radiance (lum(up) / π);
    // the sun light already puts the sun into the specular
    u.panoClamp.value = sunDisk ? 1e9 : Math.max(1e-9, (16 / Math.PI) * L * scale);
  }

  /** Prefiltered sky env map (reflections of the open sky; GI replaces it inside probe volumes). */
  private buildEnv() {
    this.envDirty = false;
    const mat = this.skyMat.clone();
    mat.depthTest = false; // unit 119: the env bake draws the dome alone
    mat.uniforms.sunDir.value.copy(this.skyMat.uniforms.sunDir.value);
    mat.uniforms.pano.value = this.skyMat.uniforms.pano.value; // clone() copies textures: keep the one upload
    mat.uniforms.panoRot.value = this.skyMat.uniforms.panoRot.value;
    mat.uniforms.panoV0.value = this.skyMat.uniforms.panoV0.value;
    this.skyColors(mat.uniforms, this.tune.sky, false);
    const envScene = new THREE.Scene();
    envScene.add(new THREE.Mesh(this.sky.geometry, mat));
    try {
      this.pmrem ??= new THREE.PMREMGenerator(this.renderer);
      const rt = this.pmrem.fromScene(envScene, 0, 0.1, 100);
      this.envRT?.dispose();
      this.envRT = rt;
      this.scene.environment = rt.texture;
    } catch (e) {
      console.warn('[lighting] sky env map unavailable', e);
      recordFallback('lighting', 'sky environment map', 'no sky reflections', e); // unit 124
    }
    mat.dispose();
  }

  /**
   * Hook lit materials of objects outside the map (characters, gadgets, viewmodel) and let them receive the
   * sun shadow: under the adapted sun an unshadowed character indoors would be lit like it stood outside.
   */
  private scanObjects() {
    const skip = this.map?.root;
    const visit = (o: THREE.Object3D) => {
      if (o === skip || o === this.group) return;
      const m = (o as THREE.Mesh).material;
      if (m && !o.userData.r6Lit) {
        o.userData.r6Lit = true;
        let lit = false;
        for (const x of Array.isArray(m) ? m : [m]) lit = applyLightingHook(x) || lit;
        if (lit) o.receiveShadow = true;
      }
      for (const c of o.children) visit(c);
    };
    // unit 106: only what was added since the last scan (everything else is marked already), or everything
    const roots = this.added.take(this.scene, [skip, this.group]);
    if (roots) for (const r of roots) visit(r);
    else visit(this.scene); // the world and camera-attached objects (first-person viewmodel)
  }

  /** Camera cut: the next frames take the new view's exposure at once instead of adapting to it. */
  cut(): void {
    this.snap.cut(frameReadbackFlags.on && frameReadbackFlags.query);
  }

  /** Cuts no event reports: another camera object, another followed player, a teleport. */
  private detectCut(camera: THREE.Camera) {
    const drag = dragging();
    if (this.dragCut.frame(drag)) this.cut();
    camera.getWorldPosition(this.camPos);
    const followed = this.ctx?.followed ?? -1;
    const jumped =
      Number.isFinite(this.lastCamPos.x) && this.camPos.distanceToSquared(this.lastCamPos) > CUT_JUMP_M ** 2;
    if (camera !== this.lastCam || followed !== this.lastFollowed || jumped) {
      // during a drag the camera jumps with the playhead: those jumps snap once, when the drag ends
      const dragJump = camera === this.lastCam && followed === this.lastFollowed;
      if (this.lastCam && (!dragJump || this.dragCut.seek(drag))) this.cut();
      this.lastCam = camera;
      this.lastFollowed = followed;
    }
    this.lastCamPos.copy(this.camPos);
  }

  /** Lights scale (exposure folded in): mid-grey for the metered (or estimated) scene luminance. */
  /** The adaptation an overhead view settles at (no metering: the open map's level); keeps the stats. */
  private orthoTarget(): number {
    const expo = this.expo;
    const evStat = this.evStat;
    const t = this.adaptTarget(null, true, null, 0);
    this.expo = expo;
    this.evStat = evStat;
    return t;
  }

  private adaptTarget(
    probe: ProbeSummary | null,
    ortho: boolean,
    meter: MeterReading | null,
    lampE: number,
  ): number {
    const s = this.sunSky;
    const ext = this.exteriorL;
    this.expo = {};
    if (s.source === 'default') return 1;
    let L = ext;
    if (probe && !ortho) {
      // estimate: GI ambient + sun through the opening above + the lamps around the camera
      const skyUpL = Math.max(1e-6, lum([s.skyUp.r, s.skyUp.g, s.skyUp.b]));
      const open = Math.max(0, Math.min(1, lum(probe.up) / skyUpL));
      const amb = (lum(probe.up) + lum(probe.down) + 2 * lum(probe.side)) / 4;
      const sunH = s.sunE * Math.max(0.05, Math.sin(s.elevation));
      const gi = (0.25 / Math.PI) * (amb + sunH * 0.6 * open * open);
      const lamps = (0.25 / Math.PI) * LAMP_EST_K * lampE;
      L = gi + lamps;
      this.expo = { estimate: L, gi, lamps };
    }
    if (meter && !ortho) {
      // rendered luminance / light scale = scene luminance in GI units
      L = meter.luminance / meter.tag;
      this.expo.meter = L;
    }
    const t = this.tune;
    this.evStat = undefined;
    if (this.gameExpo) {
      const l2 = Math.log2(Math.max(1e-9, L));
      let e: number;
      if (t.dataTone === 2)
        e = 2 ** (HABLE_LAW.a - HABLE_LAW.slope * l2); // unit 53: E = 2^A · L^−slope
      else if (this.expoData && t.dataExpo !== 0 && !ortho) {
        // the game's auto-exposure with the map's settings (unit 57); overhead views are not game
        // cameras (the map's range would hold their exterior level at max EV) and keep the law
        const g = gameExposure(this.expoData, L, t.expoScale, lookKeyLog2(t.expoKey));
        this.evStat = { metered: Math.round(g.ev * 100) / 100, adapted: Math.round(g.evAdapted * 100) / 100 };
        e = 2 ** g.log2E;
      } else e = 2 ** (t.expoA - t.expoSlope * l2); // refitted law (no exposure data)
      return ortho ? e * t.orthoKey : e;
    }
    // partial adaptation: interiors stay darker than the open map (as in the game)
    const ev = Math.log2(ext) + t.adapt * (Math.log2(Math.max(1e-9, L)) - Math.log2(ext));
    const key = ortho ? t.key * t.orthoKey : t.key;
    return key / 2 ** ev;
  }

  stats(): LightingStats {
    const st = this.state;
    const s = this.sunSky;
    const env = st?.environment;
    return {
      source: s.source,
      environment: env
        ? {
            sun: s.source === 'data',
            tone: env.tone?.type === HABLE_TONE_TYPE && validHable(env.tone.hable),
            lut: !!st?.lut,
            haze: !!this.hazeHue,
            lamps: this.lampMode,
            sky: this.panoIntensity > 0 ? 'panorama' : 'analytic',
          }
        : undefined,
      loaded: !!st,
      loadMs: st?.loadMs,
      timings: st?.timings,
      error: this.loadError,
      lights: st?.lights.length ?? 0,
      giVolumes: st?.data.gi.length ?? 0,
      giGpu: !!st?.gpu,
      giSkipped: st?.giSkipped,
      giMB: st?.gpu ? Math.round(st.gpu.bytes / 1e5) / 10 : undefined,
      hookedMaterials: hookedCount(),
      shader: { ...lightingShaderConfig() },
      sun: {
        azimuthDeg: Math.round((s.azimuth * 180) / Math.PI),
        elevationDeg: Math.round((s.elevation * 180) / Math.PI),
        illuminance: Math.round(s.sunE * 1e5) / 1e5,
        shadowMarginM: Math.round(this.shadowMarginM),
        shadowTexelM:
          Math.round(
            ((this.sun.shadow.camera.right - this.sun.shadow.camera.left) /
              Math.max(512, this.sun.shadow.mapSize.x)) *
              1000,
          ) / 1000,
      },
      adapt: Math.round(this.adapt * 1000) / 1000,
      exposureModel: !this.gameExpo
        ? 'key'
        : this.tune.dataTone === 2
          ? 'hable'
          : this.expoData && this.tune.dataExpo !== 0 && this.evStat
            ? 'data'
            : 'game',
      ev: this.evStat,
      metered: this.metered,
      exposureL: Object.fromEntries(
        Object.entries(this.expo).map(([k, v]) => [k, Number((v as number).toPrecision(4))]),
      ),
      lampScale: this.lampScale,
      emissiveGain: mapEmissiveUniforms.r6EmissiveGain.value.toArray() as [number, number],
      pool: this.pool.stats,
      camera: this.cam,
      bounce: this.bounceOn ? (this.bounce?.stats ?? null) : null,
      tune: { ...this.tune },
    };
  }

  dispose(): void {
    this.abort?.abort();
    this.added.dispose();
    for (const u of this.unsubs) u();
    this.unsubs = [];
    this.dropState();
    this.bounce?.dispose();
    this.bounce = null;
    this.pool.dispose();
    this.scene.remove(this.group);
    if (this.scene.fog === this.fog) this.scene.fog = null;
    this.sky.geometry.dispose();
    this.skyMat.dispose();
    this.sun.shadow.map?.dispose();
    this.shadowCache.dispose();
    if (this.scene.environment === this.envRT?.texture) this.scene.environment = null;
    this.envRT?.dispose();
    this.pmrem?.dispose();
  }
}

/**
 * Weight of the lamp illuminance around the camera in the unmetered (low preset) exposure estimate,
 * refitted against the post chain's meter at the unit-47 lamp scale (unit 53: 56 player-camera frames of
 * an Outback and a Villa round, log2 RMS 0.81 EV vs 0.95 at the unit-38 value 0.33; flat between 0 and
 * 0.1). Near zero because the GI bakes already hold the mode-2 lamps' light (docs/units/53-lighting-reference.md).
 */
const LAMP_EST_K = 0.02;

/** A camera step longer than this in one frame is a cut (m): teleports, device views, far switches. */
const CUT_JUMP_M = 4;

/**
 * GI units per lux of the map lamps (unit 47, docs/research/lighting.md §lamp scale). The bakes hold the
 * light of the mode-2 lamps: around them, probe irradiance towards the lamp minus away from it, over
 * the lamp's Φ·lum(colour)/(4π d²) at 0.75–3 m with the probe's own distance texels as visibility test,
 * has the median 1.02e-4 (Outback), 0.95e-4 (Clubhouse), 1.01e-4 (Villa), 1.47e-4 (Bank) and 0.56e-4
 * (Nighthaven); lamps moved 3–4 m give −0.2…0.3e-4. One constant for every map (±40 %).
 */
export const LAMP_GI_PER_LUX = 1.0e-4;

/**
 * Gain on the room fills' predicted irradiance (lightingBounce.ts `roomFills`). 1 = the prediction from the
 * data (Φ / clip-box area × `LAMP_GI_PER_LUX`, exposure-compensated at the map's minimum EV), not a fit: on the
 * registered Clubhouse garage frame of the y10s2 hub video (docs/units/62-interior-match.md) gain 1 closes
 * 0.04 EV of the 1.1–1.3 EV GI-wall gap and gain 4 only 0.17 EV while the lamp-lit floor overshoots, so the
 * gap is not the fills and no gain is fitted.
 */
export const FILL_GAIN = 1;

/**
 * Unit-38 lamp scale (GI units per lux, unit-luminance colours), kept for `lampData: 0`: an 800 lm lamp
 * at 2 m (16 lx) equals the median interior probe irradiance. 1 without GI.
 */
function lampScaleOf(st: MapLightingState): number {
  const inner = st.data.gi.filter((v) => Math.min(...v.spacing) <= 1.5);
  if (!inner.length || !st.data.gi.length) return st.sky ? Math.max(1e-6, lum(st.sky.up)) * 1.5e-3 : 1;
  const vals: number[] = [];
  for (const v of inner) {
    const [nx, ny, nz] = v.counts;
    const step = Math.max(1, Math.floor((nx * ny * nz) / 200));
    for (let i = 0; i < nx * ny * nz; i += step) {
      const k = i % nx;
      const j = Math.floor(i / nx) % ny;
      const l = Math.floor(i / (nx * ny));
      const p = st.sample(gridPoint(v, k, j, l));
      if (p) vals.push((lum(p.up) + lum(p.down) + 2 * lum(p.side)) / 4);
    }
  }
  if (!vals.length) return 1;
  vals.sort((a, b) => a - b);
  return Math.max(1e-7, vals[vals.length >> 1] / 16);
}

function gridPoint(
  v: { origin: Vec3; rotation: number[]; spacing: Vec3; counts: [number, number, number] },
  i: number,
  j: number,
  k: number,
): Vec3 {
  const l = [i, j, k].map((q, a) => (q - (v.counts[a] - 1) / 2) * v.spacing[a]);
  const R = v.rotation;
  return [0, 1, 2].map(
    (r) => v.origin[r] + R[r * 3] * l[0] + R[r * 3 + 1] * l[1] + R[r * 3 + 2] * l[2],
  ) as Vec3;
}

const rigs = new WeakMap<THREE.Scene, LightingRig>();
export function setLightingRig(scene: THREE.Scene, rig: LightingRig | null): void {
  if (rig) rigs.set(scene, rig);
  else rigs.delete(scene);
}
export function getLightingRig(scene: THREE.Scene): LightingRig | undefined {
  return rigs.get(scene);
}
