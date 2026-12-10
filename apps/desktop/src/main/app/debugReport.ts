/**
 * Unit 124: the debug report a user saves from Settings › Diagnostics: the diagnostics report, then the tail of
 * the log files, as one plain `.txt`. The tail was redacted when it was written and is redacted again here, so a
 * name learned after a line was logged (a round opened later) is scrubbed too.
 */

export function debugReportName(now: number): string {
  const d = new Date(now).toISOString().replace(/[:T]/g, '-').slice(0, 19);
  return `r6-replay-viewer-debug-${d}.txt`;
}

export function debugReportText(o: {
  report: string;
  tail: string;
  redact: (s: string) => string;
  now: number;
}): string {
  const tail = o.tail.trim() ? o.redact(o.tail).trimEnd() : '(the log is empty)';
  return [
    o.redact(o.report).trimEnd(),
    '',
    `===== Log (last ${Math.round(o.tail.length / 1024)} KB, oldest first) =====`,
    tail,
    '',
    `===== End of debug report (${new Date(o.now).toISOString()}) =====`,
    '',
  ].join('\n');
}
