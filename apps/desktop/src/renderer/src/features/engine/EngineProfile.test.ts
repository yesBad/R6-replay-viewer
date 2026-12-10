/** Unit 106: nested profile regions (`profileMark` / `profileResume`) charge each section its own time. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FrameProfiler, profileMark, profileResume } from './EngineProfile';

let now = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FrameProfiler nested regions', () => {
  it('a region nested in another region resumes it, and the outer one resumes its own section', async () => {
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const p = new FrameProfiler({ getExtension: () => null } as unknown as WebGL2RenderingContext, {
      gpu: false,
    });
    p.start();
    p.beginFrame(0);
    p.mark('sys:tactical');
    now = 1;
    profileMark('minimap'); // the minimap region (tactical/minimapRender.ts), resumed with a bare profileResume()
    now = 2;
    const t = profileMark('scan:variants'); // nested in it (the variant rescan of the minimap's scene render)
    now = 5;
    profileResume(t);
    now = 6;
    profileResume(); // the minimap ends: back to sys:tactical, not to scan:variants
    now = 10;
    const s = p.frameSections(0);
    await p.finish(0);
    expect(Object.fromEntries(s ?? [])).toEqual({ 'sys:tactical': 5, minimap: 2, 'scan:variants': 3 });
  });

  it('marks outside a profiled frame are no-ops', () => {
    expect(profileMark('cull')).toBeNull();
    expect(() => profileResume(null)).not.toThrow();
  });
});
