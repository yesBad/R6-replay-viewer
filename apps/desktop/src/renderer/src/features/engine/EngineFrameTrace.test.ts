/** Unit 46 hitch trace (EngineFrameTrace.ts) on a fake GL context: long frames, GL time, wrappers removed. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameTrace } from './EngineFrameTrace';
import { profileMark } from './EngineProfile';

function fakeGl() {
  const proto = {
    texImage2D(..._a: unknown[]) {
      now += 30;
    },
    linkProgram() {
      now += 5;
    },
    drawElements() {
      now += 0.1;
    },
    getExtension: () => null,
  };
  return Object.create(proto) as WebGL2RenderingContext & typeof proto;
}

let now = 0;

describe('FrameTrace', () => {
  afterEach(() => vi.restoreAllMocks());

  it('records long frames with sections, GL time and counters, and unwraps GL on stop', () => {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const gl = fakeGl();
    let programs = 0;
    const tr = new FrameTrace(gl, { programs: () => programs, textures: () => 0, geometries: () => 0 }, 50);
    tr.start();
    expect(Object.hasOwn(gl, 'texImage2D')).toBe(true);
    // frame 0: short
    tr.beginFrame(now);
    profileMark('scene');
    now += 10;
    gl.drawElements();
    tr.endFrame(10.1);
    // frame 1: 70 ms later, a texture upload and a link inside the tick
    now = 80;
    tr.beginFrame(now);
    profileMark('chars');
    gl.texImage2D(0, 0, 0, 0, 0, 0, 0, 0, new Uint8Array(4096));
    gl.linkProgram();
    programs = 2;
    tr.endFrame(35);
    const r = tr.stop();
    expect(Object.hasOwn(gl, 'texImage2D')).toBe(false);
    expect(r.frames).toBe(2);
    expect(r.over50).toBe(1);
    expect(r.long).toHaveLength(1);
    const f = r.long[0];
    expect(f.gap).toBe(80);
    expect(f.gl.texture).toBe(30);
    expect(f.gl.shader).toBe(5);
    expect(f.gl.draw).toBeUndefined(); // draws are not wrapped
    expect(f.programs).toBe(2);
    expect(f.uploadKB).toBe(4);
    expect(f.sections.chars).toBe(35);
    expect(r.sections.scene).toBeGreaterThan(0);
  });
});
