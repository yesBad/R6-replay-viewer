/**
 * Parse worker: replay parsing off the main thread. Methods (FROZEN names; units may add):
 *   ping() → 'pong'
 *   parseRound(file) → RoundData   (progress: ParseStep, see parseProgress.ts)
 *   summarizeMatch(folder, source) → MatchSummary
 */
import { summarizeMatch } from '@r6/rec-parser';
import { parseRoundWithProgress } from './parseProgress';
import { serveWorker } from './serve';

serveWorker({
  ping: () => 'pong',
  parseRound: ([file], progress) => parseRoundWithProgress(file as string, progress),
  summarizeMatch: ([folder, source]) => summarizeMatch(folder as string, (source as 'game') ?? 'game'),
});
