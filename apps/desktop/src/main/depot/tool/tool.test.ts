import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DepotQrPrompt } from '@r6/shared';
import { afterAll, describe, expect, it } from 'vitest';
import type { DepotLine } from '../contracts';
import {
  buildDepotArgs,
  DEPOT_TOOL_RELEASE,
  depotTool,
  ensureTool,
  parseDepotLine,
  redactUsername,
  runDepot,
  systemTar,
  toolInstallDir,
} from './index';
import { isQrRow, LineSplitter, QrAssembler } from './stream';
import { fakeTool, qrBlockBytes, syntheticQr } from './testing';

const cleanup: string[] = [];
afterAll(() => {
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (name: string): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `r6-72-${name}-`));
  cleanup.push(d);
  return d;
};

describe('parseDepotLine', () => {
  const cases: Array<[string, DepotLine]> = [
    [' 12.34% C:\\b\\datapc64.forge', { kind: 'progress', percent: 12.34, file: 'C:\\b\\datapc64.forge' }],
    ['100.00% streaminginstall.ini', { kind: 'progress', percent: 100, file: 'streaminginstall.ini' }],
    [
      ' 05,50% Support\\ReadMe\\ReadMe-en.txt',
      { kind: 'progress', percent: 5.5, file: 'Support\\ReadMe\\ReadMe-en.txt' },
    ],
    ['Processing depot 359551', { kind: 'depot', depotId: '359551' }],
    ['Downloading depot 377237 manifest', { kind: 'depot', depotId: '377237' }],
    ['Downloading depot 377237', { kind: 'depot', depotId: '377237' }],
    [
      'Manifest 4626296325385318099 (11/25/2026 22:52:33)',
      { kind: 'manifest', manifestId: '4626296325385318099', date: '11/25/2026 22:52:33' },
    ],
    [
      'Already have manifest 3411406870158493012 for depot 377237.',
      { kind: 'manifest', manifestId: '3411406870158493012' },
    ],
    [
      'Depot 377237 - Downloaded 40239 bytes (40239 bytes uncompressed)',
      { kind: 'depotDone', depotId: '377237', bytes: 40239, uncompressed: 40239 },
    ],
    [
      'Total downloaded: 12345 bytes (67890 bytes uncompressed) from 1 depots',
      { kind: 'total', bytes: 12345, uncompressed: 67890, depots: 1 },
    ],
    ['Use the Steam Mobile App to sign in with this QR code:', { kind: 'qrStart', changed: false }],
    ['The QR code has changed:', { kind: 'qrStart', changed: true }],
    [
      'Success! Next time you can login with -username <user> -remember-password instead of -qr.',
      { kind: 'loginOk', username: '<user>' },
    ],
    ['Connecting to Steam3... Done!', { kind: 'text', text: 'Connecting to Steam3... Done!' }],
    [
      'Retrying Steam3 connection (TryAnotherCM)...Lost connection to Steam. Reconnecting',
      {
        kind: 'text',
        text: 'Retrying Steam3 connection (TryAnotherCM)...Lost connection to Steam. Reconnecting',
      },
    ],
    ['Got depot key for 377237 result: OK', { kind: 'text', text: 'Got depot key for 377237 result: OK' }],
  ];
  it.each(cases)('%s', (raw, want) => {
    expect(parseDepotLine(raw)).toEqual(want);
  });

  const errors: Array<[string, Extract<DepotLine, { kind: 'error' }>['code']]> = [
    ["App 359550 (Tom Clancy's Rainbow Six Siege) is not available from this account.", 'notAvailable'],
    ['Depot 359551 is not available from this account.', 'notAvailable'],
    ['Encountered 401 for depot manifest 359551 4626296325385318099. Aborting.', 'accessDenied'],
    ['Encountered 403 for chunk 0123abcd. Aborting.', 'accessDenied'],
    ['No valid depot key for 359551, unable to download.', 'accessDenied'],
    ['Got depot key for 359551 result: AccessDenied', 'accessDenied'],
    ['Insufficient privileges to get access token for app 359550', 'accessDenied'],
    ['Encountered 404 for depot manifest 359551 1. Aborting.', 'manifest'],
    ['Unable to download manifest 1234 for depot 359551', 'manifest'],
    ['No manifest request code was returned for depot 359551 from app 359550, manifest 1', 'manifest'],
    ['Got manifest request code for depot 359551 from app 359550, manifest 1, result: 0', 'manifest'],
    [
      "Failed to authenticate with Steam: Exception of type 'SteamKit2.AsyncJobFailedException' was thrown.",
      'login',
    ],
    ['Unable to get steam3 credentials.', 'login'],
    ['Error: InitializeSteam failed', 'login'],
    ['Unable to login to Steam3: InvalidPassword', 'login'],
    ['Access token was rejected (AccessDenied).', 'login'],
    ['Account "<user>" has stored credentials. Did you forget to specify -remember-password?', 'login'],
    ['Enter account password for "<user>": ', 'login'],
    ['Please enter your 2 factor auth code from your authenticator app: ', 'login'],
    ['Could not connect to Steam after 10 tries', 'network'],
    ['Failed to find any server with chunk 0123 for depot 359551. Aborting.', 'network'],
    ['Error: -manifest requires one id for every -depot specified', 'other'],
    ["Warning: Unable to load filelist: Could not find file 'x.txt'.", 'other'],
    ['App 359550 was not completely downloaded.', 'other'],
  ];
  it.each(errors)('error: %s', (raw, code) => {
    const l = parseDepotLine(raw);
    expect(l).toEqual({ kind: 'error', code, message: raw.trim() });
  });

  it('keeps retries DepotDownloader recovers from as text', () => {
    for (const raw of [
      'Connection to Steam failed. Trying again (#1)...',
      'Connection timeout downloading depot manifest 359551 1. Retrying.',
      'Got manifest request code for depot 359551 from app 359550, manifest 1, result: 1234567890',
    ]) {
      expect(parseDepotLine(raw).kind).toBe('text');
    }
  });

  it('strips a trailing CR', () => {
    expect(parseDepotLine('Processing depot 377237\r')).toEqual({ kind: 'depot', depotId: '377237' });
  });

  it('redactUsername', () => {
    expect(redactUsername("Logging 'alice' into Steam3...", 'alice')).toBe("Logging '<user>' into Steam3...");
    expect(redactUsername('x', undefined)).toBe('x');
    expect(redactUsername('-username Alice.B -remember-password', 'alice.b')).toBe(
      '-username <user> -remember-password',
    );
    expect(redactUsername('aliceXb', 'alice.b')).toBe('aliceXb');
  });
});

describe('LineSplitter', () => {
  it('splits on CR, LF and CRLF, also across chunks', () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    s.push(Buffer.from('a\r\nb\rc\nd\r'));
    s.push(Buffer.from('\ne'));
    s.push(Buffer.from('f\r'));
    s.push(Buffer.from('g'));
    s.end();
    expect(lines).toEqual(['a', 'b', 'c', 'd', 'ef', 'g']);
  });

  it('decodes bytes as Latin-1 (0xDB stays one char)', () => {
    const lines: string[] = [];
    const s = new LineSplitter((l) => lines.push(l));
    s.push(Buffer.from([0x20, 0xdb, 0xdb, 0x0d, 0x0a]));
    expect(lines).toEqual([' \u00db\u00db']);
  });
});

describe('QrAssembler', () => {
  const rows = (buf: Buffer): string[] => {
    const out: string[] = [];
    const s = new LineSplitter((l) => out.push(l));
    s.push(buf);
    s.end();
    return out;
  };

  it.each([21, 29, 33])('reassembles a %i×%i code from CP437 rows', (n) => {
    const grid = syntheticQr(n, n * 7);
    const asm = new QrAssembler();
    let got: boolean[][] | null | undefined;
    for (const r of rows(qrBlockBytes(grid))) {
      const g = asm.push(r);
      if (g) {
        got = g;
        break;
      }
    }
    expect(got).toEqual(grid);
  });

  it('reads U+2588 from a UTF-8 console the same way', () => {
    const grid = syntheticQr(25, 3);
    const utf8 = Buffer.from(qrBlockBytes(grid).toString('latin1').replaceAll('\u00db', '\u2588'), 'utf8');
    const asm = new QrAssembler();
    let got: boolean[][] | null | undefined;
    for (const r of rows(utf8)) got ??= asm.push(r) ?? undefined;
    expect(got).toEqual(grid);
  });

  it('reads rows whose trailing spaces were trimmed (empty quiet-zone lines)', () => {
    const grid = syntheticQr(29, 9);
    const trimmed = Buffer.from(
      qrBlockBytes(grid)
        .toString('latin1')
        .split('\r\n')
        .map((l) => l.trimEnd())
        .join('\r\n'),
      'latin1',
    );
    const asm = new QrAssembler();
    let got: boolean[][] | null | undefined;
    for (const r of rows(trimmed)) got ??= asm.push(r) ?? undefined;
    expect(got).toEqual(grid);
  });

  it('rejects text lines', () => {
    expect(isQrRow('Connecting to Steam3...')).toBe(false);
    expect(isQrRow('')).toBe(false);
    expect(new QrAssembler().push('Success!')).toBeNull();
  });
});

describe('buildDepotArgs', () => {
  it('builds a remembered-login filelist download', () => {
    expect(
      buildDepotArgs({
        app: 359550,
        depot: [359551, '377237'],
        manifest: ['4626296325385318099', 3411406870158493012n],
        username: '<user>',
        rememberPassword: true,
        dir: 'C:\\b',
        filelist: 'C:\\f.txt',
        validate: true,
        maxDownloads: 8,
        loginId: 72,
      }),
    ).toEqual([
      '-app',
      '359550',
      '-depot',
      '359551',
      '377237',
      '-manifest',
      '4626296325385318099',
      '3411406870158493012',
      '-username',
      '<user>',
      '-remember-password',
      '-dir',
      'C:\\b',
      '-filelist',
      'C:\\f.txt',
      '-validate',
      '-max-downloads',
      '8',
      '-loginid',
      '72',
    ]);
  });

  it('builds a QR login and a manifest-only listing', () => {
    expect(
      buildDepotArgs({ app: 359550, depot: 377237, qr: true, rememberPassword: true, manifestOnly: true }),
    ).toEqual(['-app', '359550', '-depot', '377237', '-qr', '-remember-password', '-manifest-only']);
  });

  it('rejects what DepotDownloader rejects', () => {
    expect(() => buildDepotArgs({ app: 1, qr: true, username: 'u' })).toThrow(/-qr/);
    expect(() => buildDepotArgs({ app: 1, rememberPassword: true })).toThrow(/remember/);
    expect(() => buildDepotArgs({ app: 1, depot: [1, 2], manifest: [3] })).toThrow(/manifest/);
    expect(() => buildDepotArgs({ app: '1 -debug' })).toThrow(/decimal/);
    expect(() => buildDepotArgs({ app: 1, username: '-qr' })).toThrow(/username/);
    expect(() => buildDepotArgs({ app: 1, loginId: -1 })).toThrow(/loginid/);
  });
});

describe('runDepot (fake tool process)', () => {
  const node = process.execPath;

  it('parses stdout and stderr lines and reports the first error', async () => {
    const fake = fakeTool([
      { out: 'Connecting to Steam3... Done!\r\nProcessing depot 377237\r\n' },
      { out: 'Manifest 3411406870158493012 (11/25/2026 22:54:33)\r\n 50.00% stream' },
      { out: 'inginstall.ini\r\n' },
      {
        out: "App 359550 (Tom Clancy's Rainbow Six Siege) is not available from this account.\r\n",
        stream: 'stderr',
      },
      // stdout and stderr are separate pipes; give the stderr line time to arrive first.
      { sleep: 200 },
      { out: 'Error: -app not specified!\r\n' },
      { exit: 1 },
    ]);
    cleanup.push(fake.dir);
    const lines: DepotLine[] = [];
    const raws: string[] = [];
    const r = await runDepot(node, fake.args, {
      onLine: (l, raw) => {
        lines.push(l);
        raws.push(raw);
      },
    });
    expect(r.exitCode).toBe(1);
    expect(r.cancelled).toBe(false);
    expect(r.error?.code).toBe('notAvailable');
    const stdout = lines.filter((l) => l.kind !== 'error');
    expect(stdout.map((l) => l.kind)).toEqual(['text', 'depot', 'manifest', 'progress']);
    expect(stdout[3]).toEqual({ kind: 'progress', percent: 50, file: 'streaminginstall.ini' });
    expect(lines.filter((l) => l.kind === 'error')).toHaveLength(2);
    expect(raws[0]).toBe('Connecting to Steam3... Done!');
  });

  it('assembles QR prompts, closes stdin on login and kills a run that goes silent after it', async () => {
    const g1 = syntheticQr(29, 1);
    const g2 = syntheticQr(29, 2);
    const fake = fakeTool([
      { stdinProbe: true },
      { out: 'Connecting to Steam3... Done!\r\nLogging in with QR code...\r\n' },
      { out: 'Use the Steam Mobile App to sign in with this QR code:\r\n' },
      { out: qrBlockBytes(g1).subarray(0, 500) },
      { sleep: 20 },
      { out: Buffer.concat([qrBlockBytes(g1).subarray(500), Buffer.from('\r\n')]) },
      { sleep: 50 },
      {
        out: 'Failed to authenticate with Steam: timeout\r\nError: InitializeSteam failed\r\n',
        stream: 'stderr',
      },
      { out: 'The QR code has changed:\r\nUse the Steam Mobile App to sign in with this QR code:\r\n' },
      { out: qrBlockBytes(g2) },
      {
        out: '\r\nSuccess! Next time you can login with -username <user> -remember-password instead of -qr.\r\n',
      },
      { hang: true },
    ]);
    cleanup.push(fake.dir);
    const qrs: DepotQrPrompt[] = [];
    const lines: DepotLine[] = [];
    const t0 = Date.now();
    const r = await runDepot(node, [...fake.args, '-qr'], {
      onQr: (p) => qrs.push(p),
      onLine: (l) => lines.push(l),
      silentAfterLoginMs: 300,
    });
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(qrs).toHaveLength(2);
    expect(qrs[0]?.modules).toEqual(g1);
    expect(qrs[1]?.modules).toEqual(g2);
    expect(qrs[0]?.promptId).toBe(qrs[1]?.promptId);
    expect(qrs[0]?.expiresAt).toBeGreaterThan(t0);
    expect(r).toMatchObject({ username: '<user>', stalledAfterLogin: true, cancelled: false });
    // The login errors printed while waiting for the scan are superseded by the login.
    expect(r.error).toBeUndefined();
    expect(lines.filter((l) => l.kind === 'qrStart')).toEqual([
      { kind: 'qrStart', changed: false },
      { kind: 'qrStart', changed: true },
    ]);
    // QR rows are not forwarded as text.
    expect(lines.some((l) => l.kind === 'text' && l.text.includes('\u00db'))).toBe(false);
    expect(lines.some((l) => l.kind === 'text' && l.text === 'stdin closed')).toBe(true);
  });

  it('keeps a run alive once real work started after the login', async () => {
    const fake = fakeTool([
      {
        out: 'Success! Next time you can login with -username <user> -remember-password instead of -qr.\r\n',
      },
      { out: 'Processing depot 377237\r\n' },
      { sleep: 600 },
      { out: '100.00% streaminginstall.ini\r\n' },
      { exit: 0 },
    ]);
    cleanup.push(fake.dir);
    const r = await runDepot(node, [...fake.args, '-qr'], { silentAfterLoginMs: 200 });
    expect(r).toEqual({ exitCode: 0, cancelled: false, username: '<user>' });
  });

  it('kills the process tree on abort', async () => {
    const fake = fakeTool([{ out: 'Connecting to Steam3...\r\n' }, { hang: true }]);
    cleanup.push(fake.dir);
    const ac = new AbortController();
    const t0 = Date.now();
    const r = await runDepot(node, fake.args, {
      signal: ac.signal,
      onLine: () => ac.abort(),
    });
    expect(r.cancelled).toBe(true);
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  it('returns at once for an already aborted signal, and reports a missing exe', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await runDepot(node, [], { signal: ac.signal })).toEqual({ exitCode: null, cancelled: true });
    const r = await runDepot(path.join(os.tmpdir(), 'no-such-dir-72', 'DepotDownloader.exe'), []);
    expect(r.error?.code).toBe('other');
    expect(r.error?.message).toMatch(/could not start DepotDownloader/);
  });

  it('is exposed as DepotToolApi', () => {
    expect(depotTool.parseDepotLine('Processing depot 1')).toEqual({ kind: 'depot', depotId: '1' });
  });
});

describe('ensureTool', () => {
  it('returns an existing override and rejects a missing one', async () => {
    const d = tmp('override');
    const exe = path.join(d, 'DepotDownloader.exe');
    fs.writeFileSync(exe, 'x');
    expect(await ensureTool({ userData: d, override: exe })).toBe(exe);
    await expect(ensureTool({ userData: d, override: path.join(d, 'missing.exe') })).rejects.toThrow(
      /configured path/,
    );
  });

  it('honours R6_DEPOT_TOOL', async () => {
    const d = tmp('env');
    const exe = path.join(d, 'DepotDownloader.exe');
    fs.writeFileSync(exe, 'x');
    const before = process.env.R6_DEPOT_TOOL;
    process.env.R6_DEPOT_TOOL = exe;
    try {
      expect(await ensureTool({ userData: d })).toBe(exe);
    } finally {
      if (before === undefined) delete process.env.R6_DEPOT_TOOL;
      else process.env.R6_DEPOT_TOOL = before;
    }
  });

  it('treats an empty override as unset', async () => {
    const d = tmp('empty-override');
    const exe = path.join(d, 'DepotDownloader.exe');
    fs.writeFileSync(exe, 'x');
    const before = process.env.R6_DEPOT_TOOL;
    process.env.R6_DEPOT_TOOL = exe;
    try {
      expect(await ensureTool({ userData: d, override: '' })).toBe(exe);
    } finally {
      if (before === undefined) delete process.env.R6_DEPOT_TOOL;
      else process.env.R6_DEPOT_TOOL = before;
    }
  });

  it('gives up on a download that stops sending data', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000000' });
      res.write(Buffer.alloc(1000));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dd.zip`;
    try {
      const userData = tmp('stall');
      const release = { version: '0.0.1', url, sha256: '0'.repeat(64), exe: 'DepotDownloader.exe' };
      await expect(ensureTool({ userData, release, ignoreEnv: true, idleTimeoutMs: 300 })).rejects.toThrow(
        /stalled/,
      );
      expect(fs.readdirSync(path.join(userData, 'tools', 'DepotDownloader'))).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('pins the coordinator-verified release', () => {
    expect(DEPOT_TOOL_RELEASE.version).toBe('3.4.0');
    expect(DEPOT_TOOL_RELEASE.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(toolInstallDir('U', DEPOT_TOOL_RELEASE)).toBe(path.join('U', 'tools', 'DepotDownloader', '3.4.0'));
  });

  // Needs Windows' bsdtar to make the zip (the same tar.exe ensureTool extracts with).
  it.runIf(process.platform === 'win32')(
    'downloads, verifies, extracts to the fixed path, reuses it and redoes a broken install',
    async () => {
      const src = tmp('zip-src');
      const payload = Buffer.from(`fake DepotDownloader ${'x'.repeat(100_000)}`);
      fs.writeFileSync(path.join(src, 'DepotDownloader.exe'), payload);
      fs.writeFileSync(path.join(src, 'LICENSE'), 'GPL-2.0');
      const zip = path.join(tmp('zip'), 'dd.zip');
      const t = spawnSync(systemTar(), ['-a', '-cf', zip, '-C', src, 'DepotDownloader.exe', 'LICENSE']);
      expect(t.status).toBe(0);
      const bytes = fs.readFileSync(zip);
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      let requests = 0;
      const server = http.createServer((_req, res) => {
        requests++;
        res.writeHead(200, { 'content-length': String(bytes.length) });
        res.end(bytes);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dd.zip`;
      try {
        const userData = tmp('userdata');
        const release = { version: '9.9.9', url, sha256, exe: 'DepotDownloader.exe' };
        const progress: number[] = [];
        const joined: number[] = [];
        const [a, b] = await Promise.all([
          ensureTool({ userData, release, ignoreEnv: true, onProgress: (f) => progress.push(f) }),
          ensureTool({ userData, release, ignoreEnv: true, onProgress: (f) => joined.push(f) }),
        ]);
        // The caller that joined the running install gets its progress too.
        expect(joined.at(-1)).toBe(1);
        const want = path.join(userData, 'tools', 'DepotDownloader', '9.9.9', 'DepotDownloader.exe');
        expect(a).toBe(want);
        expect(b).toBe(want);
        expect(fs.readFileSync(want)).toEqual(payload);
        expect(requests).toBe(1);
        expect(progress[0]).toBe(0);
        expect(progress.at(-1)).toBe(1);
        // Only the install dir is left (no temp dir, no zip).
        expect(fs.readdirSync(path.dirname(path.dirname(want)))).toEqual(['9.9.9']);

        expect(await ensureTool({ userData, release, ignoreEnv: true })).toBe(want);
        expect(requests).toBe(1);

        // A truncated exe (partial install) is redone.
        fs.writeFileSync(want, 'trunc');
        expect(await ensureTool({ userData, release, ignoreEnv: true })).toBe(want);
        expect(requests).toBe(2);
        expect(fs.readFileSync(want)).toEqual(payload);

        // A wrong checksum installs nothing and leaves nothing behind.
        const other = tmp('userdata-bad');
        await expect(
          ensureTool({ userData: other, release: { ...release, sha256: '0'.repeat(64) }, ignoreEnv: true }),
        ).rejects.toThrow(/SHA-256/);
        expect(fs.readdirSync(path.join(other, 'tools', 'DepotDownloader'))).toEqual([]);
      } finally {
        server.close();
      }
    },
  );
});
