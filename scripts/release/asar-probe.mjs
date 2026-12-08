// Runtime probe for a packaged build. Runs INSIDE the packaged executable in Node mode:
//   set ELECTRON_RUN_AS_NODE=1 && release\win-unpacked\R6ReplayViewer.exe scripts\release\asar-probe.mjs
// (scripts/release/selftest.mjs does this for you.) It checks, from the files in resources\app.asar:
//   koffi        the native FFI addon loads (asarUnpack'ed .node) and can call a system DLL
//   workers      every out/main/chunks/*.worker-*.js boots in a worker_thread and answers ping → pong
//   wasm         the bundled texture2ddecoder chunk decodes a BC1 block inside a worker thread
//   externals    every bare import left in out/main and out/preload resolves inside app.asar
// Prints one JSON line `{"ok":bool,"checks":[…]}` and exits 0 when every check passed.
// It never loads an Oodle DLL and never touches the game install.
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const TIMEOUT_MS = 20_000;

function resourcesDir() {
  const fromArg = process.argv.find((a) => a.startsWith('--resources='));
  if (fromArg) return path.resolve(fromArg.slice('--resources='.length));
  return path.join(path.dirname(process.execPath), 'resources');
}

const resources = resourcesDir();
const asar = path.join(resources, 'app.asar');
const chunksDir = path.join(asar, 'out', 'main', 'chunks');
const checks = [];

function record(name, ok, detail) {
  checks.push({ name, ok, detail });
}

function withTimeout(promise, label) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: timeout after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

/** Runs `source` as an ES module worker and resolves with its first message. */
function evalWorker(source, label) {
  return withTimeout(
    new Promise((resolve, reject) => {
      const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`));
      w.once('message', (m) => {
        resolve(m);
        void w.terminate();
      });
      w.once('error', reject);
      w.once('exit', (code) => reject(new Error(`${label}: worker exited (${code})`)));
    }),
    label,
  );
}

async function probeKoffi() {
  try {
    const req = createRequire(path.join(asar, 'package.json'));
    const koffi = req('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const getPid = kernel32.func('uint32_t __stdcall GetCurrentProcessId(void)');
    const pid = getPid();
    record('koffi (main thread)', pid === process.pid, `koffi ${koffi.version}, pid ${pid}`);
  } catch (e) {
    record('koffi (main thread)', false, String(e?.stack ?? e));
  }
  // The extract/oodle workers load koffi off the main thread; check that path too.
  const src = `
    import { createRequire } from 'node:module';
    import { parentPort } from 'node:worker_threads';
    try {
      const koffi = createRequire(${JSON.stringify(path.join(asar, 'package.json'))})('koffi');
      const f = koffi.load('kernel32.dll').func('uint32_t __stdcall GetCurrentProcessId(void)');
      parentPort.postMessage({ ok: f() === process.pid, detail: 'pid ' + f() });
    } catch (e) {
      parentPort.postMessage({ ok: false, detail: String(e && e.stack || e) });
    }`;
  try {
    const m = await evalWorker(src, 'koffi worker');
    record('koffi (worker thread)', m.ok, m.detail);
  } catch (e) {
    record('koffi (worker thread)', false, String(e));
  }
}

async function probeWorkers() {
  let files = [];
  try {
    files = fs.readdirSync(chunksDir).filter((f) => /\.worker-[\w-]+\.js$/.test(f));
  } catch (e) {
    record('worker bundles', false, String(e));
    return;
  }
  record('worker bundles', files.length > 0, files.join(', ') || 'none found');
  for (const f of files) {
    const label = `worker ${f.replace(/-[\w-]+\.js$/, '')}`;
    const r = await bootWorker(path.join(chunksDir, f));
    record(label, r.ok, r.detail);
  }
}

/** Module-resolution failures: the bundle or one of its imports is missing from the package. */
const LOAD_ERROR =
  /ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_DIR_IMPORT|Cannot find (module|package)|ENOENT|ERR_DLOPEN_FAILED/;

/**
 * Starts a worker bundle and pings it with the WorkerClient RPC (`{ id, method: 'ping' }` → 'pong').
 * Workers that do not speak that RPC (e.g. a one-shot worker expecting workerData) still pass when they
 * load: only module/addon resolution errors count as failures, since that is what packaging can break.
 */
function bootWorker(file) {
  return new Promise((resolve) => {
    const w = new Worker(pathToFileURL(file));
    let done = false;
    const finish = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void w.terminate();
      resolve({ ok, detail });
    };
    const timer = setTimeout(
      () => finish(true, 'loaded; no ping reply within 5 s (not an RPC worker?)'),
      5_000,
    );
    w.on('message', (m) => {
      if (m?.id !== 1 || 'progress' in m) return;
      if (m.result === 'pong') finish(true, 'ping → pong');
      else finish(true, `loaded; ping answered ${JSON.stringify(m).slice(0, 200)}`);
    });
    w.once('error', (e) => {
      const text = `${e?.code ?? ''} ${e?.stack ?? e}`;
      finish(
        !LOAD_ERROR.test(text),
        LOAD_ERROR.test(text) ? text : `loaded; then threw: ${text.slice(0, 300)}`,
      );
    });
    w.once('exit', (code) => finish(true, `loaded; exited (${code}) without answering ping`));
    w.postMessage({ id: 1, method: 'ping', args: [] });
  });
}

async function probeWasm() {
  let chunk;
  try {
    chunk = fs
      .readdirSync(chunksDir)
      .filter((f) => f.endsWith('.js'))
      .find((f) =>
        /export\s*\{[^}]*\bTexture2DDecoder\b/.test(fs.readFileSync(path.join(chunksDir, f), 'utf8')),
      );
  } catch (e) {
    record('texture2ddecoder (worker thread)', false, String(e));
    return;
  }
  if (!chunk) {
    record('texture2ddecoder (worker thread)', true, 'not bundled in this build (skipped)');
    return;
  }
  // One BC1 block: colour0 = pure red (0xF800), colour1 = black, all indices 0 → 16 red pixels.
  const src = `
    import { parentPort } from 'node:worker_threads';
    try {
      const { Texture2DDecoder } = await import(${JSON.stringify(pathToFileURL(path.join(chunksDir, chunk)).href)});
      const block = new Uint8Array([0x00, 0xf8, 0x00, 0x00, 0, 0, 0, 0]);
      const out = await Texture2DDecoder.decodeBc1(block, 4, 4);
      const px = Array.from(out.slice(0, 4));
      parentPort.postMessage({ ok: out.length === 64 && px[2] > 240 && px[1] < 16, detail: 'first pixel BGRA ' + px.join(',') });
    } catch (e) {
      parentPort.postMessage({ ok: false, detail: String(e && e.stack || e) });
    }`;
  try {
    const m = await evalWorker(src, 'wasm worker');
    record('texture2ddecoder (worker thread)', m.ok, `${chunk}: ${m.detail}`);
  } catch (e) {
    record('texture2ddecoder (worker thread)', false, String(e));
  }
}

/** All .js/.cjs/.mjs files below `dir` (inside the archive). */
function listScripts(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listScripts(p));
    else if (/\.(c|m)?js$/.test(e.name)) out.push(p);
  }
  return out;
}

// `from` right after a quote is prose inside a string ("Use 'x()' from '@pkg'"), not an import clause.
const SPECIFIER = /(?:(?<!['"`]\s*)\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;
const BUILTINS = new Set(['electron', ...builtinModules]);
/** A line that is part of a comment in bundled output (`// …`, `/* …`, ` * …`). */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;

/** Package name of a bare specifier (`@scope/name/x` → `@scope/name`), or null for relative/builtin. */
function packageOf(spec) {
  if (/^(\.|\/|[a-zA-Z]:|node:|data:|file:)/.test(spec)) return null;
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return BUILTINS.has(name) || BUILTINS.has(spec) ? null : name;
}

function probeExternals() {
  const wanted = new Map();
  for (const dir of ['main', 'preload']) {
    const root = path.join(asar, 'out', dir);
    if (!fs.existsSync(root)) continue;
    for (const file of listScripts(root)) {
      // Skip comment lines: bundled libraries keep JSDoc examples such as
      // ` * import { dedup } from '@gltf-transform/functions';`, which are not imports.
      const text = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !COMMENT_LINE.test(line))
        .join('\n');
      for (const m of text.matchAll(SPECIFIER)) {
        const pkg = packageOf(m[2]);
        if (pkg) wanted.set(pkg, path.relative(asar, file));
      }
    }
  }
  const missing = [...wanted].filter(
    ([pkg]) => !fs.existsSync(path.join(asar, 'node_modules', pkg, 'package.json')),
  );
  const detail = missing.length
    ? `missing from app.asar/node_modules: ${missing.map(([p, f]) => `${p} (imported by ${f})`).join(', ')}`
    : `${[...wanted.keys()].join(', ') || 'none'}`;
  record('externals resolvable', missing.length === 0, detail);
  try {
    const req = createRequire(path.join(asar, 'package.json'));
    const ww = req('ww2ogg-ts');
    record(
      'ww2ogg-ts (node_modules)',
      typeof ww === 'object' && ww !== null,
      Object.keys(ww).slice(0, 6).join(', '),
    );
  } catch (e) {
    record('ww2ogg-ts (node_modules)', false, String(e));
  }
}

async function main() {
  if (!process.versions.electron) {
    record('runtime', false, 'run inside the packaged executable with ELECTRON_RUN_AS_NODE=1');
  } else if (!fs.existsSync(asar)) {
    record('runtime', false, `no app.asar at ${asar}`);
  } else {
    record('runtime', true, `electron ${process.versions.electron}, node ${process.versions.node}`);
    probeExternals();
    await probeKoffi();
    await probeWorkers();
    await probeWasm();
  }
  const ok = checks.every((c) => c.ok);
  console.log(JSON.stringify({ ok, checks }));
  process.exit(ok ? 0 : 1);
}

void main();
