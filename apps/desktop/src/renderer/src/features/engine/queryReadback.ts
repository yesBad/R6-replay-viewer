/**
 * Unit 113: a read-back that never makes a synchronous trip to the GPU process. `getBufferSubData` does,
 * even after the fence has passed (./frameReadback.ts): Electron's Chrome measured 0.7–0.8 ms per 1×1 read
 * on the mock stress scene and up to 146 ms on a loaded GPU (spec 46 `readback` section, real Chalet R04),
 * because the trip waits for the GPU process to run everything queued before it.
 *
 * Query results are different: Chrome hands them over in shared memory, and `getQueryParameter` only looks
 * at the cached result (updated between tasks, no wait). So the value is sent as bits through occlusion
 * queries: the texel (r = the value, g > 0 = valid) is quantised to `QUERY_BITS` bits over
 * [`QUERY_LO`, `QUERY_LO + 2^QUERY_BITS / QUERY_SCALE`), and for every bit a one-pixel draw runs inside its
 * own `ANY_SAMPLES_PASSED` query, its fragment discarded when the bit is 0; one more query carries the
 * valid flag. `poll()` (first thing in a frame, like FrameReadback's) decodes the reads whose results have
 * arrived, in order. Up to `QUERY_RING` reads stay in flight (the meter: one per frame, ~2 frames late).
 *
 * The draws use their own program, vertex array and 1×1 framebuffer, bound through three's state cache
 * (framebuffer, viewport, program, texture, scissor, culling) so three's view of the GL state stays true.
 * Switch: `engine.experiment({ meterQuery })` (./post/PostPipeline.ts `measure`).
 */
import * as THREE from 'three';

/** Bits of the value, its lowest value and steps per unit: 1/512 over [−64, 64) (log2 luminance). */
export const QUERY_BITS = 16;
export const QUERY_LO = -64;
export const QUERY_SCALE = 512;
/** Reads in flight at most. */
export const QUERY_RING = 3;

/** Bits of `v` as the shader sends them (null when not valid). */
export function quantize(v: number, valid: boolean): number | null {
  if (!valid || !Number.isFinite(v)) return null;
  const max = 2 ** QUERY_BITS - 1;
  return Math.min(max, Math.max(0, Math.floor((v - QUERY_LO) * QUERY_SCALE + 0.5)));
}

/** The value of the query results (`bits[i]` = bit i, `bits[QUERY_BITS]` = valid), null when not valid. */
export function decode(bits: readonly boolean[]): number | null {
  if (!bits[QUERY_BITS]) return null;
  let q = 0;
  for (let i = 0; i < QUERY_BITS; i++) if (bits[i]) q += 2 ** i;
  return QUERY_LO + q / QUERY_SCALE;
}

const VS = `#version 300 es
void main() {
	vec2 p = vec2( float( ( gl_VertexID & 1 ) << 2 ) - 1.0, float( ( gl_VertexID & 2 ) << 1 ) - 1.0 );
	gl_Position = vec4( p, 0.0, 1.0 );
}`;

const FS = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D tValue;
uniform int uBit;
out vec4 fragColor;
void main() {
	vec4 m = texelFetch( tValue, ivec2( 0 ), 0 );
	// NaN fails both comparisons, ±Inf the second
	bool valid = m.g > 0.0 && abs( m.r ) < 1e30;
	if ( !valid ) discard;
	if ( uBit < ${QUERY_BITS} ) {
		float q = clamp( floor( ( m.r - ${QUERY_LO.toFixed(1)} ) * ${QUERY_SCALE.toFixed(1)} + 0.5 ), 0.0, ${(2 ** QUERY_BITS - 1).toFixed(1)} );
		if ( ( ( uint( q ) >> uint( uBit ) ) & 1u ) == 0u ) discard;
	}
	fragColor = vec4( 1.0 );
}`;

export interface QueryReadbackStats {
  issued: number;
  read: number;
  failed: number;
  inFlightMax: number;
  /** ms issuing the draws and queries, and checking / reading the results. */
  issueMs: number;
  issueMaxMs: number;
  pollMs: number;
  pollMaxMs: number;
}

interface Pending {
  queries: WebGLQuery[];
  done: (value: number | null) => void;
  fail: () => void;
}

interface Gpu {
  program: WebGLProgram;
  uBit: WebGLUniformLocation;
  vao: WebGLVertexArrayObject;
  fbo: WebGLFramebuffer;
  rb: WebGLRenderbuffer;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const VIEWPORT = new THREE.Vector4(0, 0, 1, 1);

function emptyStats(): QueryReadbackStats {
  return {
    issued: 0,
    read: 0,
    failed: 0,
    inFlightMax: 0,
    issueMs: 0,
    issueMaxMs: 0,
    pollMs: 0,
    pollMaxMs: 0,
  };
}

export class QueryReadback {
  private pending: Pending[] = [];
  private free: WebGLQuery[][] = [];
  private gpu: Gpu | null = null;
  /** The program failed to build or a query could not be made: callers take another path. */
  private broken = false;
  private st = emptyStats();

  constructor(private readonly renderer: THREE.WebGLRenderer) {}

  /** Reads in flight. */
  get size(): number {
    return this.pending.length;
  }

  /**
   * Queue a read of texel (0, 0) of `texture` (r = the value, g > 0 = valid); `done` runs from a later
   * `poll()` with the value (null when not valid). False when it cannot: use another path.
   */
  read(
    texture: THREE.Texture,
    done: (value: number | null) => void,
    fail: () => void = () => undefined,
  ): boolean {
    if (this.broken) return false;
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    if (typeof gl.createQuery !== 'function') return false;
    const tex = (r.properties.get(texture) as { __webglTexture?: WebGLTexture }).__webglTexture;
    if (!tex) return false;
    const t0 = performance.now();
    const g = this.setup(gl);
    if (!g) return false;
    let queries = this.free.pop();
    if (!queries) {
      queries = [];
      for (let i = 0; i <= QUERY_BITS; i++) {
        const q = gl.createQuery();
        if (!q) {
          for (const x of queries) gl.deleteQuery(x);
          this.broken = true;
          return false;
        }
        queries.push(q);
      }
    }
    // through three's state cache, and three's render target is put back after
    const state = r.state;
    const prev = r.getRenderTarget();
    state.bindFramebuffer(gl.FRAMEBUFFER, g.fbo);
    state.viewport(VIEWPORT);
    state.setScissorTest(false);
    state.setCullFace(THREE.CullFaceNone);
    // biome-ignore lint/correctness/useHookAtTopLevel: three's WebGLState.useProgram, not a React hook
    state.useProgram(g.program);
    state.bindTexture(gl.TEXTURE_2D, tex, gl.TEXTURE0);
    // the vertex array is outside three's state cache: put back the one it has bound
    const vao = gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null;
    gl.bindVertexArray(g.vao);
    for (let i = 0; i <= QUERY_BITS; i++) {
      gl.uniform1i(g.uBit, i);
      gl.beginQuery(gl.ANY_SAMPLES_PASSED, queries[i]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.endQuery(gl.ANY_SAMPLES_PASSED);
    }
    gl.bindVertexArray(vao);
    r.setRenderTarget(prev);
    this.pending.push({ queries, done, fail });
    const st = this.st;
    st.issued++;
    st.inFlightMax = Math.max(st.inFlightMax, this.pending.length);
    const dt = performance.now() - t0;
    st.issueMs += dt;
    st.issueMaxMs = Math.max(st.issueMaxMs, dt);
    return true;
  }

  /** Finish the reads whose results have arrived, oldest first (call before the frame queues any GL work). */
  poll(): void {
    if (!this.pending.length) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const t0 = performance.now();
    const finished: { p: Pending; value: number | null; ok: boolean }[] = [];
    while (this.pending.length) {
      const p = this.pending[0];
      let ready = true;
      let lost = false;
      for (const q of p.queries) {
        const a = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) as boolean | null;
        if (a === null) lost = true; // context lost
        if (!a) {
          ready = false;
          break;
        }
      }
      if (!ready && !lost) break; // the later reads finish later
      this.pending.shift();
      if (lost) {
        // the context was lost (and maybe restored): every object of ours is gone, made again on the next read
        this.gpu = null;
        this.free = [];
        finished.push({ p, value: null, ok: false });
        continue;
      }
      const bits = p.queries.map((q) => !!gl.getQueryParameter(q, gl.QUERY_RESULT));
      finished.push({ p, value: decode(bits), ok: true });
      this.free.push(p.queries);
    }
    const st = this.st;
    const dt = performance.now() - t0;
    st.pollMs += dt;
    st.pollMaxMs = Math.max(st.pollMaxMs, dt);
    let thrown = false;
    let error: unknown;
    for (const f of finished) {
      try {
        if (f.ok) {
          st.read++;
          f.p.done(f.value);
        } else {
          st.failed++;
          for (const q of f.p.queries) gl.deleteQuery(q);
          f.p.fail();
        }
      } catch (e) {
        if (!thrown) error = e;
        thrown = true;
      }
    }
    if (thrown) throw error;
  }

  /** Counters and timings since the last reset (ms rounded to 0.01). */
  stats(): QueryReadbackStats {
    const s = this.st;
    return {
      ...s,
      issueMs: r2(s.issueMs),
      issueMaxMs: r2(s.issueMaxMs),
      pollMs: r2(s.pollMs),
      pollMaxMs: r2(s.pollMaxMs),
    };
  }

  resetStats(): void {
    this.st = emptyStats();
  }

  /** Drop the reads in flight (their `fail` runs) and every GL object. */
  dispose(): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const pending = this.pending;
    this.pending = [];
    for (const list of this.free) for (const q of list) gl.deleteQuery(q);
    this.free = [];
    for (const p of pending) {
      for (const q of p.queries) gl.deleteQuery(q);
      p.fail();
    }
    const g = this.gpu;
    this.gpu = null;
    if (g) {
      gl.deleteProgram(g.program);
      gl.deleteVertexArray(g.vao);
      gl.deleteFramebuffer(g.fbo);
      gl.deleteRenderbuffer(g.rb);
    }
  }

  private setup(gl: WebGL2RenderingContext): Gpu | null {
    if (this.gpu) return this.gpu;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const vs = shader(gl.VERTEX_SHADER, VS);
    const fs = shader(gl.FRAGMENT_SHADER, FS);
    const program = gl.createProgram();
    const vao = gl.createVertexArray();
    const fbo = gl.createFramebuffer();
    const rb = gl.createRenderbuffer();
    const fail = () => {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      if (vao) gl.deleteVertexArray(vao);
      if (fbo) gl.deleteFramebuffer(fbo);
      if (rb) gl.deleteRenderbuffer(rb);
      this.broken = true;
      return null;
    };
    if (!vs || !fs || !program || !vao || !fbo || !rb) return fail();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    // built once per pipeline: the status check waits for the link, which is acceptable here
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('[queryReadback] program failed', gl.getProgramInfoLog(program));
      return fail();
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    const uBit = gl.getUniformLocation(program, 'uBit');
    const uTex = gl.getUniformLocation(program, 'tValue');
    if (!uBit || !uTex) return fail();
    const state = this.renderer.state;
    // biome-ignore lint/correctness/useHookAtTopLevel: three's WebGLState.useProgram, not a React hook
    state.useProgram(program);
    gl.uniform1i(uTex, 0);
    // a 1×1 colour target (the draws' fragments only count in the queries)
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    state.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
    this.gpu = { program, uBit, vao, fbo, rb };
    return this.gpu;
  }
}
