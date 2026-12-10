import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppLogger, messageShape } from './logger';
import { createRedactor, NameScrubber, namesIn } from './redact';
import { RotatingLog } from './rotating';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-log-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');

describe('RotatingLog (unit 124)', () => {
  it('rotates at the size cap and keeps `files` files', () => {
    const log = new RotatingLog({ dir, maxBytes: 1024, files: 2 });
    for (let i = 0; i < 100; i++) log.write(`line ${String(i).padStart(3, '0')} ${'x'.repeat(40)}`);
    log.flush();
    const [cur, old] = log.paths();
    expect(fs.statSync(cur as string).size).toBeLessThanOrEqual(1024);
    expect(fs.statSync(old as string).size).toBeLessThanOrEqual(1024);
    expect(fs.existsSync(path.join(dir, 'r6-replay-viewer.2.log'))).toBe(false);
    // the newest line is in the current file, the oldest ones are gone
    expect(read(cur as string)).toContain('line 099');
    expect(read(cur as string) + read(old as string)).not.toContain('line 000');
    expect(log.list().map((f) => f.name)).toEqual(['r6-replay-viewer.log', 'r6-replay-viewer.1.log']);
  });

  it('buffers until flush, and the tail starts on a whole line, oldest first', () => {
    const log = new RotatingLog({ dir, maxBytes: 600, files: 2, flushMs: 10_000 });
    for (let i = 0; i < 30; i++) log.write(`entry ${i} ${'y'.repeat(20)}`);
    expect(read(log.current)).toBe('');
    const tail = log.tail(200);
    expect(tail.split('\n')[0]).toMatch(/^entry \d+ y+$/);
    expect(tail.trimEnd().endsWith(`entry 29 ${'y'.repeat(20)}`)).toBe(true);
    const all = log.tail(1_000_000).trimEnd().split('\n');
    const nums = all.map((l) => Number(l.split(' ')[1]));
    expect(nums).toEqual([...nums].sort((a, b) => a - b));
  });

  it('a write error is kept, never thrown', () => {
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    const log = new RotatingLog({ dir: path.join(blocker, 'sub') });
    expect(() => log.write('x')).not.toThrow();
    expect(log.error).toBeTruthy();
  });
});

describe('redaction (unit 124)', () => {
  it('finds names in summaries, details and rounds, not in typed arrays', () => {
    const round = {
      header: { teamNames: ['Blue', 'Night Owls'] },
      players: [{ name: 'FakePlayer.One' }, { name: 'zx' }],
      tracks: [new Float32Array(4)],
    };
    const summaries = [{ recordingPlayer: { name: 'Recorder_X' }, players: [{ name: 'Second-Fake' }] }];
    expect([...namesIn(round)].sort()).toEqual(['FakePlayer.One', 'Night Owls', 'zx']);
    expect([...namesIn(summaries)].sort()).toEqual(['Recorder_X', 'Second-Fake']);
  });

  it('scrubs learned names as whole words, any case, longest first', () => {
    const s = new NameScrubber();
    expect(s.add(['Fake', 'FakeName', 'ab'])).toBe(2); // 'ab' is too short
    s.add(['SteamLogin'], '<steam>');
    expect(s.scrub('fakename killed FAKE; Fakeness stays; steamlogin logged in')).toBe(
      '<player> killed <player>; Fakeness stays; <steam> logged in',
    );
    expect(s.scrub('nothing here')).toBe('nothing here');
  });

  it('paths lose the user folder, the OS account name is replaced', () => {
    const r = createRedactor({ home: 'C:\\Users\\alice', userName: 'alice', names: new NameScrubber() });
    expect(r('C:\\Users\\alice\\AppData\\x and D:/Games-alice/Siege and C:/Users/bob/y')).toBe(
      '%USERPROFILE%\\AppData\\x and D:/Games-<user>/Siege and C:/Users/<user>/y',
    );
  });
});

describe('AppLogger (unit 124)', () => {
  it('a fake player name in an input never reaches the file', () => {
    const names = new NameScrubber();
    const file = new RotatingLog({ dir });
    const log = new AppLogger({ file, redact: createRedactor({ home: 'C:\\Users\\tester', names }) });
    names.learn({ players: [{ name: 'Totally_Fake_Player' }] });
    log.log('warn', 'renderer', 'pose failed for Totally_Fake_Player at C:\\Users\\tester\\x.rec');
    log.logArgs('error', 'main', ['[x]', { who: 'totally_fake_player' }]);
    file.flush();
    const text = read(file.current);
    expect(text).not.toMatch(/totally_fake_player/i);
    expect(text).not.toContain('tester');
    expect(text).toContain('pose failed for <player> at %USERPROFILE%\\x.rec');
    expect(log.recent().join('\n')).not.toMatch(/totally_fake_player/i);
  });

  it('rate-limits a repeated message shape and summarises what it dropped', () => {
    let t = 0;
    const file = new RotatingLog({ dir });
    const log = new AppLogger({ file, redact: (s) => s, now: () => t, burst: 3, windowMs: 1000 });
    for (let i = 0; i < 500; i++) log.log('warn', 'renderer', `frame ${i} took 0x${i.toString(16)} ms`);
    expect(log.suppressed).toBe(497);
    t = 1500;
    log.log('warn', 'renderer', 'frame 9999 took 0x1 ms');
    file.flush();
    const lines = read(file.current).trimEnd().split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain('… 497 similar lines suppressed');
    expect(log.recent(50)).toHaveLength(4); // warnings only, not the info summary
  });

  it('caps all lines per window', () => {
    const file = new RotatingLog({ dir });
    const log = new AppLogger({ file, redact: (s) => s, now: () => 0, burst: 100, globalMax: 10 });
    for (let i = 0; i < 50; i++) log.log('info', `scope${i}`, 'distinct');
    file.flush();
    expect(read(file.current).trimEnd().split('\n')).toHaveLength(10);
  });

  it('message shapes collapse numbers and hex', () => {
    expect(messageShape('a', 'uid 0x1F at 12.5 s')).toBe(messageShape('a', 'uid 0xAB at 3 s'));
    expect(messageShape('a', 'x')).not.toBe(messageShape('b', 'x'));
  });

  it('keeps stack traces short', () => {
    const file = new RotatingLog({ dir });
    const log = new AppLogger({ file, redact: (s) => s });
    log.log(
      'error',
      'main',
      ['Error: boom', ...Array.from({ length: 20 }, (_, i) => `    at f${i}`)].join('\n'),
    );
    file.flush();
    const text = read(file.current);
    expect(text).toContain('at f6');
    expect(text).not.toContain('at f9');
    expect(text).toContain('… 13 more lines');
  });
});
