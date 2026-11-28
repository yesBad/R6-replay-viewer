// Usage: node scripts/release/selftest.mjs [--exe <path>] [--out <png>] [--timeout <s>] [--no-probe]
//                                         [--keep-user-data]
// Packaged self-test runner. Against a packaged build (default apps/desktop/release/win-unpacked):
//   1. runs `<exe> --r6-selftest=<png>` (mock round, player screen; main exits 0 once the engine, the
//      3D map and the HUD report ready) with a throw-away userData dir, then checks the PNG is a real
//      render (size, non-background coverage, colour variety, a textured 3D band in the middle);
//   2. runs scripts/release/asar-probe.mjs inside the same executable (ELECTRON_RUN_AS_NODE=1) to
//      check koffi, worker bundles, the WASM decoder and external modules load from app.asar.
// Default PNG: %TEMP%\r6-e2e\30\shot.png. Exit 0 when everything passed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pngjs from 'pngjs';

const { PNG } = pngjs;
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const unpackedDir = path.join(root, 'apps/desktop/release/win-unpacked');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

/** The app executable inside an unpacked build (not the Electron helper/uninstaller exes). */
export function findExe(dir = unpackedDir) {
  const exes = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.exe') && !/^(uninstall|elevate)/i.test(f));
  if (exes.length === 0) throw new Error(`no .exe in ${dir}; run \`bun run dist:dir\` first`);
  return path.join(dir, exes.includes('R6ReplayViewer.exe') ? 'R6ReplayViewer.exe' : exes[0]);
}

/** Runs a process, captures output, kills it after `timeoutMs`. */
function run(cmd, args, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, timedOut, stdout, stderr });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: null, timedOut: false, stdout, stderr: `${stderr}${e}` });
    });
  });
}

const BG = [0x0c, 0x0f, 0x16];

/**
 * Cheap "is this a real render" stats: coverage = share of pixels that differ from the app background,
 * colours = distinct 5-bit-per-channel colours, bandStd = luma standard deviation of the middle third
 * (the 3D viewport behind the HUD; a blank or flat-filled canvas scores ~0).
 */
export function analyzePng(buf) {
  const png = PNG.sync.read(buf);
  const { width, height, data } = png;
  let differ = 0;
  const colours = new Set();
  let n = 0;
  let sum = 0;
  let sumSq = 0;
  const y0 = Math.floor(height / 3);
  const y1 = Math.floor((height * 2) / 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (Math.abs(r - BG[0]) + Math.abs(g - BG[1]) + Math.abs(b - BG[2]) > 24) differ++;
      colours.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
      if (y >= y0 && y < y1) {
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        n++;
        sum += l;
        sumSq += l * l;
      }
    }
  }
  const mean = sum / Math.max(1, n);
  const bandStd = Math.sqrt(Math.max(0, sumSq / Math.max(1, n) - mean * mean));
  return { width, height, coverage: differ / (width * height), colours: colours.size, bandStd };
}

export function judgeShot(s) {
  const problems = [];
  if (s.width < 640 || s.height < 360) problems.push(`too small ${s.width}×${s.height}`);
  if (s.coverage < 0.25) problems.push(`mostly background (coverage ${(s.coverage * 100).toFixed(1)} %)`);
  if (s.colours < 256) problems.push(`too few colours (${s.colours})`);
  if (s.bandStd < 8) problems.push(`flat 3D viewport (luma std ${s.bandStd.toFixed(1)})`);
  return problems;
}

async function main() {
  const exe = path.resolve(arg('exe', '') || findExe());
  const out = path.resolve(arg('out', path.join(os.tmpdir(), 'r6-e2e', '30', 'shot.png')));
  const timeoutS = Number(arg('timeout', '120'));
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
    console.error(`[selftest] --timeout takes a number of seconds, got '${arg('timeout', '')}'`);
    process.exit(2);
  }
  const timeoutMs = timeoutS * 1000;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.rmSync(out, { force: true });
  const userData = fs.mkdtempSync(path.join(path.dirname(out), 'userdata-'));
  const results = [];
  const env = { ...process.env, R6_USER_DATA_DIR: userData };
  // A fixed run: the built-in mock round on the player screen. Drop launch overrides left in the shell
  // (R6_SWGL stays, so the self-test can run on GPU-less machines).
  for (const k of Object.keys(env)) {
    if (
      /^(R6_(MOCK|E2E|SCREEN|ROUND|OPEN_REPLAY|VIEW|SEEK|PAUSED)|ELECTRON_RUN_AS_NODE|ELECTRON_RENDERER_URL)$/.test(
        k,
      )
    )
      delete env[k];
  }

  console.log(`[selftest] ${exe}`);
  try {
    const t0 = Date.now();
    const r = await run(exe, [`--r6-selftest=${out}`], env, timeoutMs);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const log = `${r.stdout}${r.stderr}`.trim();
    if (log) console.log(log.replace(/^/gm, '  | '));
    results.push({
      name: 'selftest exit code',
      ok: r.code === 0,
      detail: r.timedOut ? `killed after ${timeoutMs / 1000} s` : `exit ${r.code} in ${secs} s`,
    });
    if (fs.existsSync(out)) {
      try {
        const stats = analyzePng(fs.readFileSync(out));
        const problems = judgeShot(stats);
        results.push({
          name: 'screenshot',
          ok: problems.length === 0,
          detail: `${out} ${stats.width}×${stats.height}, coverage ${(stats.coverage * 100).toFixed(1)} %, ${stats.colours} colours, 3D band luma std ${stats.bandStd.toFixed(1)}${problems.length ? ` — ${problems.join('; ')}` : ''}`,
        });
      } catch (e) {
        results.push({ name: 'screenshot', ok: false, detail: `${out} is not a readable PNG: ${e}` });
      }
    } else {
      results.push({ name: 'screenshot', ok: false, detail: `${out} was not written` });
    }
  } finally {
    if (!flag('keep-user-data')) fs.rmSync(userData, { recursive: true, force: true, maxRetries: 3 });
  }

  if (!flag('no-probe')) {
    const probe = await run(
      exe,
      [path.join(here, 'asar-probe.mjs'), `--resources=${path.join(path.dirname(exe), 'resources')}`],
      { ...env, ELECTRON_RUN_AS_NODE: '1' },
      60_000,
    );
    const line = probe.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    try {
      const parsed = JSON.parse(line);
      for (const c of parsed.checks) results.push({ name: `asar: ${c.name}`, ok: c.ok, detail: c.detail });
    } catch {
      results.push({
        name: 'asar probe',
        ok: false,
        detail: `exit ${probe.code}: ${(probe.stdout + probe.stderr).trim().slice(0, 2000)}`,
      });
    }
  }

  for (const c of results) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.detail}`);
  const ok = results.every((c) => c.ok);
  console.log(ok ? '[selftest] all checks passed' : '[selftest] FAILED');
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`[selftest] FAILED: ${e?.stack ?? e}`);
    process.exit(1);
  });
}
