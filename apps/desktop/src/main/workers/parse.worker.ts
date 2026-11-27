/**
 * Parse worker: replay parsing off the main thread. Methods (FROZEN names; units may add):
 *   ping() → 'pong'
 *   parseRound(file) → RoundData
 *   summarizeMatch(folder, source) → MatchSummary
 */
import { parseRound, summarizeMatch } from '@r6/rec-parser';
import { serveWorker } from './serve';

serveWorker({
  ping: () => 'pong',
  parseRound: ([file]) => parseRound(file as string),
  summarizeMatch: ([folder, source]) => summarizeMatch(folder as string, (source as 'game') ?? 'game'),
});
