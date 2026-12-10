import { describe, expect, it } from 'vitest';
import { createRedactor, NameScrubber } from '../log/redact';
import { debugReportName, debugReportText } from './debugReport';

const NOW = Date.UTC(2026, 11, 10, 9, 5, 7);

describe('debug report (unit 124)', () => {
  it('names the file by the time', () => {
    expect(debugReportName(NOW)).toBe('r6-replay-viewer-debug-2026-12-10-09-05-07.txt');
  });

  it('joins the report and the log tail, redacting both again', () => {
    const names = new NameScrubber();
    const redact = createRedactor({ home: 'C:\\Users\\alice', userName: 'alice', names });
    // a name learned after the line was logged
    names.add(['FakePlayer42']);
    const text = debugReportText({
      report: 'R6 Replay Viewer diagnostics\nCache: C:\\Users\\alice\\AppData\\cache',
      tail: '2026-12-10T09:00:00.000Z WARN [renderer] FakePlayer42 has no model\n',
      redact,
      now: NOW,
    });
    expect(text).not.toContain('alice');
    expect(text).not.toContain('FakePlayer42');
    expect(text).toContain('<player> has no model');
    expect(text.split('\n')).toEqual([
      'R6 Replay Viewer diagnostics',
      'Cache: %USERPROFILE%\\AppData\\cache',
      '',
      '===== Log (last 0 KB, oldest first) =====',
      '2026-12-10T09:00:00.000Z WARN [renderer] <player> has no model',
      '',
      '===== End of debug report (2026-12-10T09:05:07.000Z) =====',
      '',
    ]);
  });

  it('says when the log is empty', () => {
    const text = debugReportText({ report: 'r', tail: '  \n', redact: (s) => s, now: NOW });
    expect(text).toContain('(the log is empty)');
  });
});
