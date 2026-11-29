/**
 * Coordinator probe (not a gate): times the compile + link of the largest lit map program of the mock map in a
 * fresh WebGL2 context (each compile tagged, so no program cache), as served and with 0 or 1 effect-light slots.
 * R6_COMPILE_PROBE=1 to run. R6_COMPILE_OUT: where frag.glsl / vert.glsl / times.json go; R6_COMPILE_SRC_DIR: also
 * time every *.frag there (edited copies of frag.glsl); R6_COMPILE_VARIANTS: JSON {name: [[from, to], …]} text
 * substitutions; R6_COMPILE_KEY: the cache key part to pick programs by (r6lit). translateTotal: the share
 * spent before the link (ANGLE translation; D3D compiles at the link).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { launchApp, waitForFeature } from './helpers';

async function hook<T = unknown>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const fn = window.__r6test?.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
      if (!fn) throw new Error('hook ' + name + ' missing');
      return (await fn(...args)) as never;
    },
    { name, args },
  ) as Promise<T>;
}

const OUT = process.env.R6_COMPILE_OUT ?? path.join(process.env.TEMP ?? '.', 'r6-e2e', 'compile');
const REPS = Number(process.env.R6_COMPILE_REPS ?? 3);

test('lit program compile time by variant', async () => {
  test.skip(process.env.R6_COMPILE_PROBE !== '1', 'set R6_COMPILE_PROBE=1');
  test.setTimeout(600_000);
  fs.mkdirSync(OUT, { recursive: true });
  const app = await launchApp({ mock: true, screen: 'player', paused: true, seek: 30, view: 'follow3p' });
  const { page } = app;
  try {
    await waitForFeature(page, 'engine');
    await waitForFeature(page, 'map', 90_000);
    await waitForFeature(page, 'lighting', 30_000);
    await page.waitForTimeout(1500);
    const progs = await hook<{ cacheKey: string; vertex?: string; fragment?: string }[]>(
      page,
      'engine.programs',
      {
        sources: process.env.R6_COMPILE_KEY ?? 'r6lit',
        max: 8,
      },
    );
    const withSrc = progs.filter((p) => p.fragment);
    expect(withSrc.length).toBeGreaterThan(0);
    withSrc.sort((a, b) => (b.fragment?.length ?? 0) - (a.fragment?.length ?? 0));
    const pick = withSrc[0];
    fs.writeFileSync(path.join(OUT, 'frag.glsl'), pick.fragment ?? '');
    fs.writeFileSync(path.join(OUT, 'vert.glsl'), pick.vertex ?? '');
    const extra = process.env.R6_COMPILE_VARIANTS ? JSON.parse(process.env.R6_COMPILE_VARIANTS) : {};
    const variants: Record<string, [string, string][]> = {
      base: [],
      fx0: [['#define R6_FX 4', '#define R6_FX 0']],
      fx1: [['#define R6_FX 4', '#define R6_FX 1']],
      ...extra,
    };
    const files: Record<string, string> = {};
    const dir = process.env.R6_COMPILE_SRC_DIR;
    if (dir)
      for (const n of fs.readdirSync(dir))
        if (n.endsWith('.frag')) files[n] = fs.readFileSync(path.join(dir, n), 'utf8');
    const times = await page.evaluate(
      ({ vs, fs: fsrc, variants, reps, files }) => {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl2') as WebGL2RenderingContext;
        const out: Record<string, number[]> = {};
        const add = (name: string, ms: number) => {
          out[name] = [...(out[name] ?? []), Math.round(ms)];
        };
        let nonce = 0;
        let tc = 0;
        const compile = (v: string, f: string) => {
          const tag = `\n// nonce ${Date.now()} ${nonce++}\n`;
          const tagged = (src: string) => src.replace(/^(#version[^\n]*\n)/, `$1${tag}`);
          const t0 = performance.now();
          const a = gl.createShader(gl.VERTEX_SHADER) as WebGLShader;
          gl.shaderSource(a, tagged(v));
          gl.compileShader(a);
          const b = gl.createShader(gl.FRAGMENT_SHADER) as WebGLShader;
          gl.shaderSource(b, tagged(f));
          gl.compileShader(b);
          gl.getShaderParameter(b, gl.COMPILE_STATUS);
          tc += performance.now() - t0;
          const p = gl.createProgram() as WebGLProgram;
          gl.attachShader(p, a);
          gl.attachShader(p, b);
          gl.linkProgram(p);
          const ok = gl.getProgramParameter(p, gl.LINK_STATUS);
          const ms = performance.now() - t0;
          if (!ok) console.error(`[probe] link failed: ${gl.getProgramInfoLog(p)} ${gl.getShaderInfoLog(b)}`);
          gl.deleteProgram(p);
          gl.deleteShader(a);
          gl.deleteShader(b);
          return ok ? ms : -1;
        };
        for (let r = 0; r < reps; r++)
          for (const [name, subs] of Object.entries(variants)) {
            let f = fsrc;
            for (const [from, to] of subs) f = f.split(from).join(to);
            add(name, compile(vs, f));
          }
        for (let r = 0; r < reps; r++)
          for (const [name, f] of Object.entries(files)) add(name, compile(vs, f));
        out.translateTotal = [Math.round(tc)];
        return out;
      },
      { vs: pick.vertex ?? '', fs: pick.fragment ?? '', variants, reps: REPS, files },
    );
    const summary = {
      cacheKey: pick.cacheKey,
      fragmentChars: pick.fragment?.length,
      programs: progs.length,
      times,
    };
    console.log(`[probe] ${JSON.stringify(summary)}`);
    fs.writeFileSync(path.join(OUT, 'times.json'), JSON.stringify(summary, null, 1));
  } finally {
    await app.close();
  }
});
