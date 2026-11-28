/**
 * Team materials: body (rim-lit), outline hull and x-ray silhouette.
 *
 * Siege outlines players in their team colour (ux-style.md). We do it in three passes per character:
 *   - rim highlight: a fresnel term in the team colour patched into MeshStandardMaterial (onBeforeCompile),
 *     on the geometric normal so normal-mapped GLB materials keep their look away from the silhouette
 *   - outline hull: back faces inflated along view-space normals by a constant pixel width
 *   - x-ray: the body drawn with depthFunc = Greater (only where it is behind map geometry), additive
 *     with a fresnel falloff. renderOrder 1 places it after the map (0) and before characters (2), so
 *     a character never x-rays through itself.
 * The engine renderer has no stencil buffer, hence the render-order trick instead of stencil masking.
 * Both shader materials support skinning (same material on skinned + static meshes) and clipping planes
 * (tactical overhead floor clip).
 */
import * as THREE from 'three';

export const RENDER_ORDER = {
  xray: 1,
  body: 2,
  tags: 10,
  viewmodelClear: 1000,
  viewmodel: 1001,
  flash: 1002,
};

const OUTLINE_VERT = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
#include <clipping_planes_pars_vertex>
uniform float uWidthPx;
uniform float uViewportH;
varying vec3 vNormalV;
void main() {
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  vec4 mvPosition = modelViewMatrix * vec4( transformed, 1.0 );
  vec3 nView = normalize( normalMatrix * objectNormal );
  vNormalV = nView;
  #ifdef OUTLINE_HULL
    float persp = projectionMatrix[3][3] < 0.5 ? -mvPosition.z : 1.0;
    float k = uWidthPx * 2.0 * persp / ( max( uViewportH, 1.0 ) * projectionMatrix[1][1] );
    mvPosition.xyz += nView * k;
  #endif
  gl_Position = projectionMatrix * mvPosition;
  #include <clipping_planes_vertex>
}
`;

const OUTLINE_FRAG = /* glsl */ `
#include <common>
#include <clipping_planes_pars_fragment>
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vNormalV;
void main() {
  #include <clipping_planes_fragment>
  #ifdef OUTLINE_HULL
    gl_FragColor = vec4( uColor, uOpacity );
  #else
    float rim = 1.0 - abs( normalize( vNormalV ).z );
    gl_FragColor = vec4( uColor * uOpacity * ( 0.25 + 0.75 * rim * rim ), 1.0 );
  #endif
  #include <colorspace_fragment>
}
`;

export interface OutlineUniforms {
  uColor: { value: THREE.Color };
  uOpacity: { value: number };
  uWidthPx: { value: number };
  uViewportH: { value: number };
}

function outlineMaterial(kind: 'hull' | 'xray', u: OutlineUniforms): THREE.ShaderMaterial {
  const m = new THREE.ShaderMaterial({
    name: `r6-${kind}`,
    uniforms: u as unknown as Record<string, THREE.IUniform>,
    vertexShader: OUTLINE_VERT,
    fragmentShader: OUTLINE_FRAG,
    defines: kind === 'hull' ? { OUTLINE_HULL: 1 } : {},
    clipping: true,
    side: kind === 'hull' ? THREE.BackSide : THREE.FrontSide,
    depthWrite: kind === 'hull',
    depthFunc: kind === 'xray' ? THREE.GreaterDepth : THREE.LessEqualDepth,
    blending: kind === 'xray' ? THREE.AdditiveBlending : THREE.NormalBlending,
    transparent: false,
    toneMapped: false,
  });
  return m;
}

export interface RimUniforms {
  uRimColor: { value: THREE.Color };
  uRimStrength: { value: number };
}

/** Game shader a character GLB material was baked from (forge `extras.r6.shader`, unit 48). */
export type GameShader = 'eye' | 'eyeFilm';

export interface GameShaderInfo {
  shader?: GameShader;
  /** Eye film `FresnelExponent`. */
  fresnelExponent?: number;
}

/** The game shader recorded in a GLB material's extras (GLTFLoader puts them in `userData`). */
export function gameShaderOf(m: THREE.Material): GameShaderInfo {
  const r6 = (m.userData as { r6?: { shader?: unknown; fresnelExponent?: unknown } } | undefined)?.r6;
  const shader = r6?.shader === 'eye' || r6?.shader === 'eyeFilm' ? r6.shader : undefined;
  if (!shader || !(m as THREE.MeshStandardMaterial).emissiveMap) return {};
  const f = Number(r6?.fresnelExponent);
  return { shader, fresnelExponent: Number.isFinite(f) && f > 0 ? f : 1 };
}

/**
 * Eye matcap of the game's eye shaders (0x557005948D, 0x2B188360D9), replacing `emissivemap_fragment`:
 * the emissive map is the "SecondaryEnv" matcap, sampled by the view-space reflection
 * (`MatcapUV`: uv = r.xy / (2√2 · sqrt(r.z + 1)) + 0.5, y flipped, see below) at the mip of `GetMipLevelFromUserRoughnessUser
 * (1 − gloss, 6)`, times the cavity (eye: ORM red; film: 1). Gloss is recovered from three's roughness
 * (the forge bakes `saturate(0.9 − gloss / 1.15)`). The film also gets its fresnel opacity
 * `1 − |1 − n·v|^FresnelExponent` (vertex normal) and the emissive × opacity of its shader.
 */
export function eyeShaderChunk(shader: GameShader): string {
  return /* glsl */ `
#ifdef USE_EMISSIVEMAP
{
  ${
    shader === 'eyeFilm'
      ? 'diffuseColor.a *= 1.0 - pow( abs( 1.0 - dot( normalize( nonPerturbedNormal ), normalize( vViewPosition ) ) ), uR6Fresnel );'
      : ''
  }
  vec3 r6R = reflect( normalize( -vViewPosition ), normal );
  // the y sign of the game's view space is not in the data: image-up = reflection-up keeps the matcap's
  // catchlights (upper half of the texture) lit from above
  vec2 r6Uv = vec2( r6R.x, -r6R.y ) / ( 2.8284271247461903 * sqrt( max( r6R.z + 1.0, 1e-4 ) ) ) + 0.5;
  float r6Gloss = saturate( ( 0.9 - roughnessFactor ) * 1.15 );
  float r6A = max( 0.02, 1.0 - r6Gloss );
  r6A *= r6A;
  float r6Lod = max( 0.0, 6.0 - 0.375 * log2( 2.0 / ( r6A * r6A ) - 2.0 ) );
  float r6Cavity = 1.0;
  ${shader === 'eye' ? '#ifdef USE_AOMAP\n  r6Cavity = texture2D( aoMap, vAoMapUv ).r;\n  #endif' : ''}
  totalEmissiveRadiance = textureLod( emissiveMap, r6Uv, r6Lod ).rgb * r6Cavity${shader === 'eyeFilm' ? ' * diffuseColor.a' : ''};
}
#endif`;
}

/** The fragment-shader edits of a character material: optional eye chunk, then the team rim. */
export function patchCharacterFragment(src: string, shader?: GameShader): string {
  const rimChunk = `
        {
          // geometric normal: with the game normal maps (unit 39) the perturbed one lit whole surfaces
          float rimF = 1.0 - saturate( dot( normalize( nonPerturbedNormal ), normalize( vViewPosition ) ) );
          totalEmissiveRadiance += uRimColor * uRimStrength * pow( rimF, 2.5 );
        }`;
  const uniforms = `uniform vec3 uRimColor;\nuniform float uRimStrength;${shader === 'eyeFilm' ? '\nuniform float uR6Fresnel;' : ''}`;
  return src
    .replace('#include <common>', `#include <common>\n${uniforms}`)
    .replace(
      '#include <emissivemap_fragment>',
      `${shader ? eyeShaderChunk(shader) : '#include <emissivemap_fragment>'}${rimChunk}`,
    );
}

/**
 * Patch a MeshStandard/Physical material with a fresnel rim in the team colour (shared uniforms) and,
 * for materials baked from the game's eye shaders, their matcap / film opacity (`eyeShaderChunk`).
 */
export function patchRim<M extends THREE.Material>(material: M, rim: RimUniforms): M {
  const info = gameShaderOf(material);
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uRimColor = rim.uRimColor;
    shader.uniforms.uRimStrength = rim.uRimStrength;
    if (info.shader === 'eyeFilm') shader.uniforms.uR6Fresnel = { value: info.fresnelExponent ?? 1 };
    shader.fragmentShader = patchCharacterFragment(shader.fragmentShader, info.shader);
  };
  material.customProgramCacheKey = () => (info.shader ? `r6-rim-${info.shader}` : 'r6-rim');
  return material;
}

export interface TeamMaterials {
  /** Proxy mannequin: vertex colours × a light team tint, rim-lit. */
  body: THREE.MeshStandardMaterial;
  /** T0 capsule: flat team colour. */
  capsule: THREE.MeshStandardMaterial;
  hull: THREE.ShaderMaterial;
  xray: THREE.ShaderMaterial;
  rim: RimUniforms;
  outline: OutlineUniforms;
  xrayU: OutlineUniforms;
  color: THREE.Color;
}

export const OUTLINE_PX = 1.6;
export const RIM_STRENGTH = 0.4;

export function createTeamMaterials(css: string): TeamMaterials {
  const color = new THREE.Color(css);
  const rim: RimUniforms = { uRimColor: { value: color.clone() }, uRimStrength: { value: RIM_STRENGTH } };
  const outline: OutlineUniforms = {
    uColor: { value: color.clone() },
    uOpacity: { value: 1 },
    uWidthPx: { value: OUTLINE_PX },
    uViewportH: { value: 1080 },
  };
  const xrayU: OutlineUniforms = {
    uColor: { value: color.clone() },
    uOpacity: { value: 0.55 },
    uWidthPx: outline.uWidthPx,
    uViewportH: outline.uViewportH,
  };
  const body = patchRim(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.82,
      metalness: 0.05,
      // small ambient lift so back-lit bodies stay readable from the usual behind-the-shoulder 3P angle
      emissive: 0x16181c,
      name: 'r6-proxy',
    }),
    rim,
  );
  const capsule = patchRim(new THREE.MeshStandardMaterial({ roughness: 0.6, name: 'r6-capsule' }), rim);
  const tm: TeamMaterials = {
    body,
    capsule,
    hull: outlineMaterial('hull', outline),
    xray: outlineMaterial('xray', xrayU),
    rim,
    outline,
    xrayU,
    color,
  };
  setTeamColor(tm, css);
  return tm;
}

export function setTeamColor(tm: TeamMaterials, css: string): void {
  tm.color.set(css);
  tm.rim.uRimColor.value.copy(tm.color);
  tm.outline.uColor.value.copy(tm.color);
  tm.xrayU.uColor.value.copy(tm.color);
  tm.capsule.color.copy(tm.color);
  // proxy suit: neutral greys with a light tint of the team colour
  tm.body.color.setRGB(1, 1, 1).lerp(tm.color, 0.2);
}

export function setOutlines(tm: TeamMaterials, on: boolean, viewportH: number): void {
  tm.rim.uRimStrength.value = on ? RIM_STRENGTH : 0;
  tm.outline.uViewportH.value = viewportH;
}

export function disposeTeamMaterials(tm: TeamMaterials): void {
  for (const m of [tm.body, tm.capsule, tm.hull, tm.xray]) m.dispose();
}

/** Clone a GLB material for one character, rim-patched (non-standard materials pass through). */
export function cloneForCharacter(m: THREE.Material, rim: RimUniforms): THREE.Material {
  const c = m.clone();
  if ((c as THREE.MeshStandardMaterial).isMeshStandardMaterial) patchRim(c, rim);
  return c;
}

/** Make a material draw in the viewmodel pass (after the depth clear). */
export function asViewmodelMaterial<M extends THREE.Material>(m: M): M {
  m.transparent = true;
  m.opacity = 1;
  m.depthWrite = true;
  m.depthTest = true;
  return m;
}
