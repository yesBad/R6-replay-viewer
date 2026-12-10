/** GLSL for the post chain (unit 38). Full-screen passes share `FS_VERT`. */

export const FS_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
	vUv = uv;
	gl_Position = vec4( position.xy, 0.0, 1.0 );
}`;

/**
 * View-space position from depth (works for perspective and orthographic projections). Unit 60: two depth
 * layers. `tDepth` / `projInv` is the world; in first person the viewmodel clears the depth buffer
 * mid-frame (characters/viewmodel.ts), so the chain keeps the world's depth from just before that clear and
 * the frame's own depth holds only the arms and weapon, drawn with their own projection (`tDepthVm` /
 * `projInvVm`, `useVm` = 1). A pixel the viewmodel covers is its layer's.
 */
const VIEW_POS = /* glsl */ `
uniform sampler2D tDepth;
uniform mat4 projInv;
uniform sampler2D tDepthVm;
uniform mat4 projInvVm;
uniform float useVm;
vec3 viewPosOf( sampler2D d, mat4 pi, vec2 uv ) {
	float z = texture2D( d, uv ).x;
	vec4 v = pi * vec4( uv * 2.0 - 1.0, z * 2.0 - 1.0, 1.0 );
	return v.xyz / v.w;
}
bool vmAt( vec2 uv ) {
	return useVm > 0.5 && texture2D( tDepthVm, uv ).x < 0.99999;
}`;

/**
 * Alchemy-style SSAO (McGuire et al. 2011): N spiral taps in a world-space disk, projected; normals
 * from depth. Output: AO in r (1 = open), depth-sky = 1. Unit 60: the viewmodel layer has its own
 * projection, scale and radius, and its taps read only its own depth.
 */
export const SSAO_FRAG = /* glsl */ `
${VIEW_POS}
uniform vec2 texel;      // 1 / depth texture size
uniform float radius;    // metres
uniform float pxPerUnit; // projection scale: pixels per metre at 1 m (perspective) or absolute (ortho)
uniform float radiusVm;
uniform float pxPerUnitVm;
uniform float ortho;
uniform float intensity;
varying vec2 vUv;
#define TAPS 12
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ); }
float occlusion( sampler2D d, mat4 pi, float rad, float ppu, float orth ) {
	vec3 P = viewPosOf( d, pi, vUv );
	vec3 px = viewPosOf( d, pi, vUv + vec2( texel.x, 0.0 ) ) - P;
	vec3 nx = P - viewPosOf( d, pi, vUv - vec2( texel.x, 0.0 ) );
	vec3 py = viewPosOf( d, pi, vUv + vec2( 0.0, texel.y ) ) - P;
	vec3 ny = P - viewPosOf( d, pi, vUv - vec2( 0.0, texel.y ) );
	vec3 dx = abs( px.z ) < abs( nx.z ) ? px : nx;
	vec3 dy = abs( py.z ) < abs( ny.z ) ? py : ny;
	vec3 N = normalize( cross( dx, dy ) );
	float rpx = rad * ppu / ( orth > 0.5 ? 1.0 : max( 0.1, -P.z ) );
	rpx = min( rpx, 120.0 );
	if ( rpx < 1.0 ) return 1.0;
	float a0 = hash( gl_FragCoord.xy ) * 6.2831853;
	float sum = 0.0;
	float r2 = rad * rad;
	for ( int i = 0; i < TAPS; i ++ ) {
		float t = ( float( i ) + 0.5 ) / float( TAPS );
		float ang = a0 + t * 6.2831853 * 2.618;
		vec2 off = vec2( cos( ang ), sin( ang ) ) * t * rpx * texel;
		vec3 S = viewPosOf( d, pi, vUv + off );
		vec3 v = S - P;
		float vv = dot( v, v );
		if ( vv > r2 ) continue;
		sum += max( 0.0, dot( v, N ) + P.z * 0.002 ) / ( vv + 0.01 ) * ( 1.0 - vv / r2 );
	}
	return max( 0.0, 1.0 - intensity * 2.0 * rad * sum / float( TAPS ) );
}
void main() {
	float ao;
	if ( vmAt( vUv ) ) ao = occlusion( tDepthVm, projInvVm, radiusVm, pxPerUnitVm, 0.0 );
	else if ( texture2D( tDepth, vUv ).x >= 0.99999 ) ao = 1.0;
	else ao = occlusion( tDepth, projInv, radius, pxPerUnit, ortho );
	gl_FragColor = vec4( ao, ao, ao, 1.0 );
}`;

/** 5×5 depth-aware blur of the AO term (unit 60: linear depth of either layer, from its projection). */
export const BLUR_FRAG = /* glsl */ `
${VIEW_POS}
uniform sampler2D tAo;
uniform vec2 texel;
varying vec2 vUv;
float linOf( mat4 pi, float z ) {
	vec4 v = pi * vec4( 0.0, 0.0, z * 2.0 - 1.0, 1.0 );
	return -v.z / v.w;
}
float lin( vec2 uv ) {
	if ( vmAt( uv ) ) return linOf( projInvVm, texture2D( tDepthVm, uv ).x );
	return linOf( projInv, texture2D( tDepth, uv ).x );
}
void main() {
	float d0 = lin( vUv );
	float sum = 0.0;
	float wsum = 0.0;
	for ( int y = -2; y <= 2; y ++ ) for ( int x = -2; x <= 2; x ++ ) {
		vec2 uv = vUv + vec2( float( x ), float( y ) ) * texel;
		float d = lin( uv );
		float w = 1.0 / ( 0.002 + abs( d - d0 ) / max( d0, 0.1 ) * 40.0 );
		sum += texture2D( tAo, uv ).r * w;
		wsum += w;
	}
	float ao = sum / wsum;
	gl_FragColor = vec4( ao, ao, ao, 1.0 );
}`;

/**
 * Bloom prefilter: soft-knee threshold on exposed luminance (13-tap-free 4-tap box). Unit 132 (look switch
 * `gameBloom`, `curve.x` = 1): the game's bright pass instead, per channel x · saturate(curve.y · x)^curve.z with
 * no threshold (post/grade.ts).
 */
export const BLOOM_PRE_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 texel;
uniform float exposure;
uniform float threshold;
uniform vec3 curve;
varying vec2 vUv;
void main() {
	vec3 c = 0.25 * (
		texture2D( tColor, vUv + texel * vec2( -0.5, -0.5 ) ).rgb +
		texture2D( tColor, vUv + texel * vec2( 0.5, -0.5 ) ).rgb +
		texture2D( tColor, vUv + texel * vec2( -0.5, 0.5 ) ).rgb +
		texture2D( tColor, vUv + texel * vec2( 0.5, 0.5 ) ).rgb );
	c *= exposure;
	float l = max( c.r, max( c.g, c.b ) );
	float knee = threshold * 0.5;
	float soft = clamp( l - threshold + knee, 0.0, 2.0 * knee );
	soft = soft * soft / ( 4.0 * knee + 1e-4 );
	vec3 w = vec3( max( soft, l - threshold ) / max( l, 1e-4 ) );
	if ( curve.x > 0.5 ) w = pow( clamp( c * curve.y, 0.0, 1.0 ), vec3( curve.z ) );
	gl_FragColor = vec4( min( c * w, vec3( 64.0 ) ), 1.0 );
}`;

/**
 * Exposure meter, step 1: log2 luminance into a small mipmapped target. r = w·log2 L, g = w. The top mip
 * then holds the weighted log-average. `gameMeter` 1 (look switch `meter`): every pixel weighs 1 and log2 L
 * is clamped to `lgRange` (the game's histogram: EV100 −10 … 21 in game units, as HDR log2 here); 0: unit
 * 38's centre weighting, the top of the frame at half weight, log2 L in −20 … 16.
 */
export const LUM_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 texel; // meter texel in uv
uniform float gameMeter;
uniform vec2 lgRange;
varying vec2 vUv;
void main() {
	vec2 t = texel * 0.25;
	vec3 c = 0.25 * (
		texture2D( tColor, vUv + vec2( -t.x, -t.y ) ).rgb +
		texture2D( tColor, vUv + vec2( t.x, -t.y ) ).rgb +
		texture2D( tColor, vUv + vec2( -t.x, t.y ) ).rgb +
		texture2D( tColor, vUv + vec2( t.x, t.y ) ).rgb );
	float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
	if ( gameMeter > 0.5 ) {
		gl_FragColor = vec4( clamp( log2( max( l, 1e-30 ) ), lgRange.x, lgRange.y ), 1.0, 0.0, 1.0 );
		return;
	}
	float lg = clamp( log2( max( l, 1e-6 ) ), -20.0, 16.0 );
	vec2 q = ( vUv - 0.5 ) * vec2( 1.6, 1.0 );
	float w = 1.0 - 0.75 * smoothstep( 0.1, 0.75, length( q ) );
	w *= 1.0 - 0.5 * smoothstep( 0.6, 1.0, vUv.y ); // the sky (top of frame) counts less
	gl_FragColor = vec4( lg * w, w, 0.0, 1.0 );
}`;

/** Exposure meter, step 2: read the top mip into a 1×1 target: r = log2 average luminance. */
export const METER_FRAG = /* glsl */ `
uniform sampler2D tLum;
uniform float level;
varying vec2 vUv;
void main() {
	vec4 a = textureLod( tLum, vec2( 0.5 ), level );
	gl_FragColor = vec4( a.r / max( a.g, 1e-6 ), a.g, 0.0, 1.0 );
}`;

/**
 * Read-back of the HDR frame (unit 53, e2e only): 8×8 bilinear taps per output texel (a box filter over
 * the destination pixel), divided by the light scale so the result is scene radiance in GI units.
 */
export const READBACK_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 cell; // output texel in uv
uniform float scale;
varying vec2 vUv;
void main() {
	vec3 s = vec3( 0.0 );
	for ( int y = 0; y < 8; y ++ ) for ( int x = 0; x < 8; x ++ ) {
		vec2 o = ( vec2( float( x ), float( y ) ) + 0.5 ) / 8.0 - 0.5;
		s += texture2D( tColor, vUv + o * cell ).rgb;
	}
	gl_FragColor = vec4( s / 64.0 * scale, 1.0 );
}`;

/** 4-tap box downsample. */
export const DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 texel; // source texel
varying vec2 vUv;
void main() {
	vec3 c = 0.25 * (
		texture2D( tSrc, vUv + texel * vec2( -1.0, -1.0 ) ).rgb +
		texture2D( tSrc, vUv + texel * vec2( 1.0, -1.0 ) ).rgb +
		texture2D( tSrc, vUv + texel * vec2( -1.0, 1.0 ) ).rgb +
		texture2D( tSrc, vUv + texel * vec2( 1.0, 1.0 ) ).rgb );
	gl_FragColor = vec4( c, 1.0 );
}`;

/** 9-tap tent upsample of the smaller level, added to the current level. */
export const UP_FRAG = /* glsl */ `
uniform sampler2D tSrc;   // smaller level
uniform sampler2D tBase;  // current level
uniform vec2 texel;       // smaller level texel
uniform float scatter;
varying vec2 vUv;
void main() {
	vec3 s = vec3( 0.0 );
	s += texture2D( tSrc, vUv + texel * vec2( -1.0, -1.0 ) ).rgb;
	s += texture2D( tSrc, vUv + texel * vec2( 0.0, -1.0 ) ).rgb * 2.0;
	s += texture2D( tSrc, vUv + texel * vec2( 1.0, -1.0 ) ).rgb;
	s += texture2D( tSrc, vUv + texel * vec2( -1.0, 0.0 ) ).rgb * 2.0;
	s += texture2D( tSrc, vUv ).rgb * 4.0;
	s += texture2D( tSrc, vUv + texel * vec2( 1.0, 0.0 ) ).rgb * 2.0;
	s += texture2D( tSrc, vUv + texel * vec2( -1.0, 1.0 ) ).rgb;
	s += texture2D( tSrc, vUv + texel * vec2( 0.0, 1.0 ) ).rgb * 2.0;
	s += texture2D( tSrc, vUv + texel * vec2( 1.0, 1.0 ) ).rgb;
	gl_FragColor = vec4( texture2D( tBase, vUv ).rgb + s * ( scatter / 16.0 ), 1.0 );
}`;

/**
 * Final composite: AO, exposure, bloom, filmic tone curve (ACES fit, Hill), grade, vignette, sRGB, dither.
 */
export const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tColor;
uniform sampler2D tAo;
uniform sampler2D tBloom;
uniform float useAo;
uniform float aoStrength;
uniform float aoPower;
uniform float useBloom;
uniform float bloomStrength;
// unit 132 (look switch gameBloom): x = on, y = k, z = p, w = intensity; bloomNorm = 1 / the chain energy (post/grade.ts)
uniform vec4 bloomGame;
uniform float bloomNorm;
uniform float exposure;
uniform float saturation;
uniform float contrast;
uniform vec3 lift;
uniform vec3 gain;
uniform float vignette;
uniform vec2 resolution;
// map look (unit 47): Hable curve (a, b, c, d) + (e, f, 1 / f(W), exposure scale), grading LUT
uniform float useHable;
// unit 57: the game's display chain (fixed curve, 1 / 2.2 encoding, LUT in that encoding)
uniform float useGameTone;
uniform vec4 hableA;
uniform vec4 hableB;
uniform float useLut;
uniform sampler2D tLut;
// unit 132 (look switch whiteBalance): a white balance on the exposed HDR colour, before the curve
uniform float useWb;
uniform mat3 wb;
// 0 while the frame is rendered below the output size: the upscale pass dithers at output resolution instead
uniform float dither;
varying vec2 vUv;

vec3 hableCurve( vec3 x ) {
	float A = hableA.x, B = hableA.y, C = hableA.z, D = hableA.w, E = hableB.x, F = hableB.y;
	return ( x * ( A * x + C * B ) + D * E ) / ( x * ( A * x + B ) + D * F ) - E / F;
}
// 16³ LUT as a 256×16 strip: column r + 16·g, row b (sRGB in, sRGB out). Hardware filtering covers r and
// b; the two green tiles are mixed here.
vec3 gradeLut( vec3 c ) {
	c = clamp( c, 0.0, 1.0 ) * 15.0;
	float g0 = min( floor( c.g ), 14.0 );
	float t = c.g - g0;
	float y = ( c.b + 0.5 ) / 16.0;
	vec3 a = texture2D( tLut, vec2( ( g0 * 16.0 + c.r + 0.5 ) / 256.0, y ) ).rgb;
	vec3 b = texture2D( tLut, vec2( ( ( g0 + 1.0 ) * 16.0 + c.r + 0.5 ) / 256.0, y ) ).rgb;
	return mix( a, b, t );
}

// ACES fitted (Stephen Hill), sRGB → AP1 → RRT+ODT fit → sRGB
const mat3 ACESIn = mat3( 0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777 );
const mat3 ACESOut = mat3( 1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602 );
vec3 RRTAndODTFit( vec3 v ) {
	vec3 a = v * ( v + 0.0245786 ) - 0.000090537;
	vec3 b = v * ( 0.983729 * v + 0.4329510 ) + 0.238081;
	return a / b;
}
vec3 aces( vec3 c ) {
	c = ACESIn * c;
	c = RRTAndODTFit( c );
	return clamp( ACESOut * c, 0.0, 1.0 );
}
vec3 toSRGB( vec3 c ) {
	return mix( c * 12.92, 1.055 * pow( c, vec3( 1.0 / 2.4 ) ) - 0.055, step( 0.0031308, c ) );
}
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ); }

void main() {
	vec3 c = texture2D( tColor, vUv ).rgb;
	// AO = lerp(1, ssao^p, strength), the game's world-resolve form (p = 1 shipped; engine.tune aoPower)
	if ( useAo > 0.5 ) c *= mix( 1.0, pow( max( texture2D( tAo, vUv ).r, 1e-4 ), aoPower ), aoStrength );
	c *= exposure;
	if ( useBloom > 0.5 ) {
		vec3 b = texture2D( tBloom, vUv ).rgb;
		// the game's composite: a pixel gains only what the blur brings beyond the share it gave to the bloom
		if ( bloomGame.x > 0.5 ) c += bloomGame.w * max( b * bloomNorm - c * pow( clamp( c * bloomGame.y, 0.0, 1.0 ), vec3( bloomGame.z ) ), 0.0 );
		else c += b * bloomStrength;
	}
	if ( useWb > 0.5 ) c = max( wb * c, vec3( 0.0 ) );
	vec2 q = vUv - 0.5;
	q.x *= resolution.x / resolution.y;
	float vig = 1.0 - vignette * smoothstep( 0.35, 1.1, length( q ) );
	if ( useGameTone > 0.5 ) {
		// the game's colour-correction pass: x / (0.977096 x + 1.465643) per channel (1 at x = 64), encoded
		// with 1 / 2.2, vignette in that encoding, then the map's LUT (decoded from the shader bank)
		c = max( c, vec3( 0.0 ) );
		c = pow( clamp( c / ( c * 0.977096 + 1.465643 ), 0.0, 1.0 ), vec3( 1.0 / 2.2 ) ) * vig;
		if ( useLut > 0.5 ) c = gradeLut( c );
		c += ( hash( gl_FragCoord.xy ) - 0.5 ) / 255.0 * dither;
		gl_FragColor = vec4( c, 1.0 );
		return;
	}
	if ( useHable > 0.5 ) {
		c = clamp( hableCurve( max( c, vec3( 0.0 ) ) * hableB.w ) * hableB.z, 0.0, 1.0 );
	} else {
		c = aces( c / 0.6 ); // same pre-scale as three.js ACESFilmicToneMapping
		// grade (display-referred): lift / gain, contrast around mid grey, saturation
		c = c * gain + lift * ( 1.0 - c );
		c = clamp( ( c - 0.18 ) * contrast + 0.18, 0.0, 1.0 );
		float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
		c = mix( vec3( l ), c, saturation );
	}
	c *= vig;
	c = toSRGB( clamp( c, 0.0, 1.0 ) );
	if ( useLut > 0.5 ) c = gradeLut( c );
	c += ( hash( gl_FragCoord.xy ) - 0.5 ) / 255.0 * dither;
	gl_FragColor = vec4( c, 1.0 );
}`;

/**
 * Upscale of a frame rendered below the output size (dynamic resolution, Settings › Graphics › Target 60 fps):
 * bilinear from the display-encoded composite, then AMD FidelityFX FSR1's RCAS (robust contrast-adaptive
 * sharpening; MIT) on the bilinear image: the four neighbours' min / max bound a negative lobe so the sharpened
 * pixel never leaves the neighbourhood's range (no ringing, no halos). Then the composite's dither, at output
 * resolution. `sharpness` = exp2(−stops): 1 is the strongest. FSR1's noise term is left out.
 */
export const UPSCALE_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 outTexel; // 1 / output size
uniform float sharpness;
varying vec2 vUv;
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ); }
void main() {
	vec2 uv = gl_FragCoord.xy * outTexel;
	vec3 e = texture2D( tSrc, uv ).rgb;
	vec3 b = texture2D( tSrc, uv - vec2( 0.0, outTexel.y ) ).rgb;
	vec3 d = texture2D( tSrc, uv - vec2( outTexel.x, 0.0 ) ).rgb;
	vec3 f = texture2D( tSrc, uv + vec2( outTexel.x, 0.0 ) ).rgb;
	vec3 h = texture2D( tSrc, uv + vec2( 0.0, outTexel.y ) ).rgb;
	vec3 mn4 = min( min( b, d ), min( f, h ) );
	vec3 mx4 = max( max( b, d ), max( f, h ) );
	// RCAS: the largest negative lobe that keeps e's 4-neighbourhood within [0, 1]
	vec3 hitMin = mn4 / ( 4.0 * mx4 + 1e-5 );
	vec3 hitMax = ( 1.0 - mx4 ) / ( 4.0 * mn4 - 4.0 - 1e-5 );
	vec3 lobeC = max( -hitMin, hitMax );
	float lobe = max( -0.1875, min( max( lobeC.r, max( lobeC.g, lobeC.b ) ), 0.0 ) ) * sharpness;
	vec3 c = ( lobe * ( b + d + f + h ) + e ) / ( 4.0 * lobe + 1.0 );
	c += ( hash( gl_FragCoord.xy ) - 0.5 ) / 255.0;
	gl_FragColor = vec4( c, 1.0 );
}`;

/**
 * Unit 107: edge smoothing for the post chain without MSAA (the Low preset), on the display-encoded composite.
 * The idea of FXAA (Lottes) in a short form written for this pass: the 3×3 luma neighbourhood gives the local
 * contrast and the edge orientation; along the edge's midline a few bilinear taps find where the step ends on
 * either side; the pixel is resampled across the edge by how close it is to the nearer end (a long, shallow
 * staircase blends most in its middle), or by the sub-pixel term for single-pixel detail. Flat areas and weak
 * edges return the pixel untouched. The composite already dithered the input.
 */
export const EDGE_AA_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 texel; // 1 / size
varying vec2 vUv;
const vec3 LUMA = vec3( 0.299, 0.587, 0.114 );
float lumaAt( vec2 uv ) { return dot( texture2D( tSrc, uv ).rgb, LUMA ); }
void main() {
	vec2 uv = gl_FragCoord.xy * texel;
	vec4 m = texture2D( tSrc, uv );
	float lM = dot( m.rgb, LUMA );
	float lN = lumaAt( uv + vec2( 0.0, texel.y ) );
	float lS = lumaAt( uv - vec2( 0.0, texel.y ) );
	float lE = lumaAt( uv + vec2( texel.x, 0.0 ) );
	float lW = lumaAt( uv - vec2( texel.x, 0.0 ) );
	float hi = max( lM, max( max( lN, lS ), max( lE, lW ) ) );
	float lo = min( lM, min( min( lN, lS ), min( lE, lW ) ) );
	float range = hi - lo;
	if ( range < max( 0.0625, hi * 0.166 ) ) {
		gl_FragColor = vec4( m.rgb, 1.0 );
		return;
	}
	float lNE = lumaAt( uv + texel );
	float lSW = lumaAt( uv - texel );
	float lNW = lumaAt( uv + vec2( -texel.x, texel.y ) );
	float lSE = lumaAt( uv + vec2( texel.x, -texel.y ) );
	// a horizontal edge has its luma step between rows: compare the second differences across rows / columns
	float acrossRows = 2.0 * abs( lN + lS - 2.0 * lM ) + abs( lNE + lSE - 2.0 * lE ) + abs( lNW + lSW - 2.0 * lW );
	float acrossCols = 2.0 * abs( lE + lW - 2.0 * lM ) + abs( lNE + lNW - 2.0 * lN ) + abs( lSE + lSW - 2.0 * lS );
	bool horizontal = acrossRows >= acrossCols;
	float lPos = horizontal ? lN : lE;
	float lNeg = horizontal ? lS : lW;
	float gPos = abs( lPos - lM );
	float gNeg = abs( lNeg - lM );
	bool towardPos = gPos >= gNeg;
	float lOther = towardPos ? lPos : lNeg;
	float grad = max( gPos, gNeg );
	vec2 across = horizontal ? vec2( 0.0, texel.y ) : vec2( texel.x, 0.0 );
	if ( !towardPos ) across = -across;
	vec2 along = horizontal ? vec2( texel.x, 0.0 ) : vec2( 0.0, texel.y );
	// walk the midline between this pixel and the one across the edge (bilinear = the pair's average)
	vec2 mid = uv + across * 0.5;
	float lEdge = 0.5 * ( lM + lOther );
	float limit = grad * 0.25;
	vec2 pA = mid - along;
	vec2 pB = mid + along;
	float dA = lumaAt( pA ) - lEdge;
	float dB = lumaAt( pB ) - lEdge;
	bool endA = abs( dA ) >= limit;
	bool endB = abs( dB ) >= limit;
	for ( int i = 0; i < 6; i++ ) {
		if ( endA && endB ) break;
		float stride = i < 2 ? 1.0 : ( i < 4 ? 2.0 : 4.0 );
		if ( !endA ) {
			pA -= along * stride;
			dA = lumaAt( pA ) - lEdge;
			endA = abs( dA ) >= limit;
		}
		if ( !endB ) {
			pB += along * stride;
			dB = lumaAt( pB ) - lEdge;
			endB = abs( dB ) >= limit;
		}
	}
	float distA = horizontal ? uv.x - pA.x : uv.y - pA.y;
	float distB = horizontal ? pB.x - uv.x : pB.y - uv.y;
	bool nearA = distA < distB;
	float dEnd = nearA ? dA : dB;
	// blend only on the side of the edge the nearer end leans away from (else this pixel is the step itself)
	bool centreLow = lM < lEdge;
	float edgeBlend = ( dEnd < 0.0 ) != centreLow ? 0.5 - min( distA, distB ) / ( distA + distB ) : 0.0;
	// sub-pixel term: how far the centre is from its neighbourhood's average, relative to the local range
	float avg = ( 2.0 * ( lN + lS + lE + lW ) + lNE + lNW + lSE + lSW ) / 12.0;
	float sub = clamp( abs( avg - lM ) / range, 0.0, 1.0 );
	sub = sub * sub * ( 3.0 - 2.0 * sub );
	float blend = max( edgeBlend, sub * sub * 0.75 );
	gl_FragColor = vec4( texture2D( tSrc, uv + across * blend ).rgb, 1.0 );
}`;
